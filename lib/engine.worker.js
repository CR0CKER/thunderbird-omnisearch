'use strict';
// Search-engine worker. Owns the MiniSearch index, all (de)serialization, and
// IndexedDB persistence — so the multi-second JSON.parse/stringify + index
// rebuild run OFF the UI thread and Thunderbird never freezes. The main thread
// (background.js) only does messenger.* work and talks to us via postMessage.
//
// importScripts resolves relative to this file (lib/), so the existing modules
// are reused unchanged: they attach OmniEngine / OmniStore / MiniSearch to the
// worker's globalThis, and both indexedDB and MiniSearch are available here.
importScripts('minisearch.js', 'query.js', 'dockey.js', 'engine.js', 'store.js');

let engine = new OmniEngine();
let headerOnly = 0;
let updatedAt;
// Last persistence error, surfaced to the UI (status). null when the last save
// succeeded. The index is built in RAM but won't survive a restart if this set.
let saveError = null;

// Cached ranking for the query currently being paged.
//
// A page-2 request MUST be served from the same ranked array that produced page
// 1. Re-ranking would re-run recencyFactor against a newer `now`, and the boost
// is a continuous function of age — enough drift to swap two adjacent results
// across the page boundary, which shows the user a duplicated message and hides
// another entirely. Caching the array makes a paged scroll a stable view of one
// ranking instead of a series of independent searches.
//
// One entry is enough: the popup only ever pages the query in its field. Every
// command that mutates the index drops it, so a page never comes from a ranking
// built against mail that has since changed.
//
// `list` is the RELEVANCE ranking; `views` holds the date-sorted orders derived
// from it by OmniEngine.order() (issue #26), built on first use per sort. Every
// request names its sort, so a page served after the cache was dropped (new
// mail arriving mid-scroll) comes back in the order of the pages above it.
let rankCache = null; // { query, list, meta, views: { [sort]: list } }
function invalidateRankCache() {
  rankCache = null;
}

// Best-effort: ask for persistent storage (can raise the free-disk-derived
// IndexedDB quota that may otherwise reject a large index).
(async () => {
  try {
    if (navigator.storage && navigator.storage.persist) {
      const granted = await navigator.storage.persist();
      console.log('[OmniSearch] storage.persist():', granted);
    }
  } catch (e) {
    /* not available — ignore */
  }
})();

async function logStorageEstimate(tag) {
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const { usage, quota } = await navigator.storage.estimate();
      const mb = (n) => (n == null ? '?' : Math.round(n / 1e6) + 'MB');
      console.log(`[OmniSearch] storage ${tag}: usage ${mb(usage)} / quota ${mb(quota)}`);
    }
  } catch (e) {
    /* ignore */
  }
}

// ---- Debounced persistence (mirrors the old background.js timing) ----
let persistTimer;
async function persistNow() {
  updatedAt = Date.now();
  const t0 = Date.now();
  await logStorageEstimate('before save');
  try {
    await OmniStore.saveIndex(engine.toData(), { count: engine.size, headerOnly, updatedAt });
    saveError = null;
    console.log(`[OmniSearch] persisted ${engine.size} docs (${engine.termCount} terms) in ${Date.now() - t0}ms`);
  } catch (err) {
    // Surface instead of swallowing — this is the thing that makes the index
    // re-build every session instead of loading from disk.
    saveError = `${(err && err.name) || 'Error'}: ${(err && err.message) || err}`;
    console.error(`[OmniSearch] persist FAILED after ${Date.now() - t0}ms:`, err && err.name, err && err.message, `(${engine.size} docs, ${engine.termCount} terms)`);
    await logStorageEstimate('after failed save');
  }
}
function persistSoon() {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => void persistNow(), 1500);
}

async function dispatch(cmd, msg) {
  switch (cmd) {
    case 'load': {
      // Instrumented so we can see where cold-load time goes (IndexedDB read vs
      // rebuilding the MiniSearch index) on large mailboxes.
      const tRead = Date.now();
      const data = await OmniStore.loadIndex();
      const tParsed = Date.now();
      if (data) {
        // A legacy on-disk snapshot (JSON string, or a v1 mini.toJSON() shape with
        // no native indexTree) had to go through the slow MiniSearch.loadJS rebuild.
        // Once it's in RAM as native Maps, rewrite it as v2 so the NEXT cold load
        // skips that rebuild — without waiting for an incremental update to fire.
        const legacy = typeof data === 'string' || !(data.mini && data.mini.indexTree);
        engine = OmniEngine.deserialize(data);
        invalidateRankCache();
        const meta = await OmniStore.loadMeta();
        headerOnly = (meta && meta.headerOnly) || 0;
        updatedAt = meta && meta.updatedAt;
        console.log(
          `[OmniSearch] load: read ${tParsed - tRead}ms, deserialize ${Date.now() - tParsed}ms, ${engine.size} docs`,
        );
        if (legacy && engine.size > 0) {
          console.log('[OmniSearch] migrating index to native format — next load will be fast…');
          void persistNow();
        }
        if (engine.migratedFromLegacyKey) {
          // Re-keyed onto stable identity. Persist now so the next load skips
          // the migration, and tell the main thread — only it can run the deep
          // sweep that repairs what the old keying let go missing.
          console.log('[OmniSearch] index re-keyed to stable ids —', engine.size, 'docs after collapsing label copies');
          if (!legacy) void persistNow();
        }
      }
      return { count: engine.size, headerOnly, updatedAt, saveError, rekeyed: !!engine.migratedFromLegacyKey };
    }
    case 'search': {
      // Takes { query, limit, offset, sort }. Returns { results, total, offset,
      // hasMore, capped, errors, filters, applied, text } — passed through whole so parse errors reach the UI.
      //
      // offset 0 always re-ranks: a fresh search must see the current index.
      // Only a genuine page-forward reuses the cache, and only for the same
      // query text.
      const query = msg.query || '';
      const offset = msg.offset || 0;
      if (offset === 0 || !rankCache || rankCache.query !== query) {
        const r = engine.rank(query);
        rankCache = { query, list: r.ranked, meta: r, views: Object.create(null) };
      }
      // order() returns the relevance list itself for 'relevance' and anything
      // unrecognised, so only real date sorts take a cache slot.
      const sort = OmniEngine.SORTS.includes(msg.sort) ? msg.sort : 'relevance';
      if (!rankCache.views[sort]) rankCache.views[sort] = OmniEngine.order(rankCache.list, sort);
      return OmniEngine.page(rankCache.views[sort], msg.limit || OmniEngine.DEFAULT_LIMIT, offset, rankCache.meta);
    }
    case 'reset':
      engine = new OmniEngine();
      headerOnly = 0;
      invalidateRankCache();
      return { count: 0 };
    case 'clear':
      // Purge the index from RAM *and* disk (IndexedDB). Unlike 'reset' (which
      // only empties the in-RAM engine for a rebuild), this also deletes the
      // persisted snapshot so the just-cleared state survives a restart — the
      // user-facing "Clear index" action, and the real backing for SECURITY.md's
      // claim that Settings can purge the index (incl. any opted-in decrypted
      // encrypted-mail bodies).
      engine = new OmniEngine();
      headerOnly = 0;
      updatedAt = undefined;
      invalidateRankCache();
      await OmniStore.clearIndex();
      saveError = null;
      return { count: 0, headerOnly, updatedAt, saveError };
    case 'addAll':
      // Bulk build path: no auto-persist; background calls 'flush' at the end.
      // addAllAsync yields between chunks so queued 'search' messages still get
      // answered while a rebuild is running.
      await engine.addAllAsync(msg.docs || []);
      invalidateRankCache();
      return { count: engine.size };
    case 'upsert':
      engine.upsert(msg.doc);
      invalidateRankCache();
      persistSoon();
      return { count: engine.size };
    case 'remove':
      for (const key of msg.ids || []) engine.remove(key);
      invalidateRankCache();
      persistSoon();
      return { count: engine.size };
    case 'knownIds':
      return { ids: engine.knownIds() };
    case 'hasKey':
      // One cheap round-trip the catch-up makes per candidate message, before
      // deciding whether to pay for reading and extracting the body.
      return { has: engine.hasKey(msg.key) };
    case 'pendingAttachmentChecks':
      // Docs still carrying the v:3->v:4 null placeholder — what "Verify &
      // repair" needs to know what to re-check (see lib/events.js).
      return { items: engine.pendingAttachmentChecks() };
    case 'setAttachmentInfo':
      engine.setAttachmentInfo(msg.key, msg.hasAttachment, msg.attachmentNames);
      invalidateRankCache();
      persistSoon();
      return { count: engine.size };
    case 'maxDate':
      return { date: engine.maxDate(msg.accountId) };
    case 'removeFromFolder':
      // A message leaving one folder keeps the doc alive while it still lives in
      // another (Gmail/IMAP labels) — see lib/engine.js removeFromFolder.
      engine.removeFromFolder(msg.key, msg.folderName);
      invalidateRankCache();
      persistSoon();
      return { count: engine.size };
    case 'flush':
      if (typeof msg.headerOnly === 'number') headerOnly = msg.headerOnly;
      await persistNow();
      return { count: engine.size, headerOnly, saveError };
    default:
      return {};
  }
}

onmessage = async (e) => {
  const { reqId, cmd } = e.data;
  try {
    const result = await dispatch(cmd, e.data);
    postMessage({ reqId, ok: true, result });
  } catch (err) {
    postMessage({ reqId, ok: false, error: String((err && err.message) || err) });
  }
};
