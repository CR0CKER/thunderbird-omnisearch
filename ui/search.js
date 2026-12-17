'use strict';
// The search page. Sends queries/commands to the background script (which owns
// the index) and renders ranked results.
(function () {
  const $ = (id) => document.getElementById(id);
  const queryInput = $('q');
  const clearBtn = $('clear');
  const resultsEl = $('results');
  const statusEl = $('status');
  const progressEl = $('progress');
  const emptyEl = $('empty');
  const resultsMetaEl = $('resultsMeta');
  const chipsEl = $('chips');
  const loadingEl = $('loading');
  const sortEl = $('sort');

  // Launched as the centered standalone window (background opens
  // ui/search.html#modal) rather than the toolbar-anchored popup. Enables
  // Escape-to-close and self-resizing so the window grows from just the search
  // field to fit results. The <html> also carries class "modal" for layout.
  const isModal = location.hash === '#modal';
  let modalWinId = null;
  // The window's opening height. Must track SPOTLIGHT_H in background.js. The
  // window never shrinks below this, so the empty/loading state never triggers a
  // resize — it only grows to fit real results. We use a fixed constant rather
  // than reading window.outerHeight at init because on GNOME/Wayland the
  // compositor may not have applied the requested open height yet when this runs;
  // a 0/stale read there would collapse the floor and let the empty state resize
  // on open — the flicker. See window-positioning notes.
  const MODAL_MIN_H = 140;
  let modalMinHeight = 0;

  // Resize the window to fit its content (header + results), capped, so it grows
  // as results appear and shrinks back (no lower than the opening size) when the
  // query is cleared. Driven by a ResizeObserver on the body; updating the window
  // height doesn't change body height (natural/content-sized), so no feedback loop.
  // The height we last asked the window manager for, and whether the user has
  // since sized the window themselves. Once they have, auto-fitting stops for
  // good: their height is the answer, and the CSS flex column fills it with
  // results. If a compositor reports a height we did not ask for (Wayland has
  // form here) the worst case is that auto-fitting stops early — the window then
  // simply stays as it is, which is the behaviour being asked for anyway.
  let lastRequestedHeight = 0;
  let userSizedWindow = false;
  // Window managers do not always land on the height we asked for — GNOME adds
  // its own chrome, and the settled value can differ by tens of pixels. Resize
  // events inside this grace period after our own request are therefore treated
  // as the WM answering us, and re-baseline what we consider "our" height.
  let suppressResizeUntil = 0;

  // Rows above which the result list is certainly taller than any height we would
  // ever ask for. `maxContent` is capped at 560px and a single result row (subject
  // + meta + preview) is never under 30px, so 20 rows clears it with room to
  // spare. Deliberately conservative: being wrong here only means paying for one
  // scrollHeight read we could have skipped.
  const ROWS_CERTAINLY_OVERFLOWING = 20;

  // Height the content WANTS, independent of the height it has been given.
  // document.body.scrollHeight cannot answer this any more: in the modal the
  // body is a full-height flex column, so its scrollHeight is just the viewport.
  // Summing the blocks — with the list's full scrollHeight rather than its
  // allocated box — measures the content itself.
  //
  // `resultsEl.scrollHeight` forces a SYNCHRONOUS LAYOUT OF THE WHOLE LIST. That
  // was cheap when the list was capped at 100 rows; with paging it can hold
  // thousands, and this runs on every resize frame (the ResizeObserver) and every
  // 500ms status poll — which is what made dragging the window flicker on Linux.
  // Once the list alone exceeds the cap the exact figure cannot change the
  // outcome, because the caller clamps to `maxContent` anyway. childElementCount
  // is a cheap DOM read that triggers no layout, so we use it to skip the
  // expensive one.
  function naturalContentHeight(maxContent) {
    let total = 0;
    for (const el of document.body.children) {
      if (el !== resultsEl) {
        total += el.offsetHeight;
      } else if (resultsEl.childElementCount > ROWS_CERTAINLY_OVERFLOWING) {
        total += maxContent;
      } else {
        total += resultsEl.scrollHeight;
      }
    }
    return total;
  }

  function fitModalWindow() {
    if (!isModal || modalWinId == null) return;
    if (userSizedWindow) return; // their window, their height
    const maxContent = Math.min(560, Math.round((screen.availHeight || 900) * 0.7));
    const chrome = Math.max(0, window.outerHeight - window.innerHeight);
    // Grow to fit content (header on open, then results), floored so the window
    // never shrinks below its opening size. The loading hint is the field
    // placeholder (not a height-changing banner), so the empty/loading state
    // doesn't grow-then-shrink — that was the original flicker.
    //
    // The content area is also floored (OmniWindowFit.MIN_CONTENT_H) so the
    // sort dropdown's list, which Thunderbird keeps inside the window, has room
    // to show all its options — see lib/window-fit.js for the measurements.
    const target = OmniWindowFit.targetHeight({
      content: naturalContentHeight(maxContent),
      chrome,
      minOuter: modalMinHeight,
      maxContent,
    });
    if (Math.abs(target - window.outerHeight) <= 4) return; // ignore sub-pixel churn
    // Only change height — the window grows straight down from its anchored
    // position (set in background.js for the expanded height). We never move the
    // top, so there's no jerky repositioning as results appear.
    lastRequestedHeight = target;
    suppressResizeUntil = Date.now() + 750;
    messenger.windows.update(modalWinId, { height: target }).catch(() => {});
  }

  // Show the "not ready yet" hint, worded for what's actually happening:
  // "Indexing…" while a (re)build runs, "Loading…" while the index loads from
  // disk. In the toolbar popup this is the #loading banner; in the centered
  // window we use the field's placeholder instead so the hint never changes the
  // window's height (which would cause an open-time grow-then-shrink flicker).
  const basePlaceholder = queryInput.placeholder;
  const loadingTextEl = loadingEl.querySelector('span:last-of-type');
  function showLoadingHint(show, building) {
    const msg = building ? 'Indexing your mail…' : 'Loading your mail index…';
    if (isModal) {
      queryInput.placeholder = show ? msg : basePlaceholder;
    } else {
      loadingEl.hidden = !show;
      if (show && loadingTextEl) loadingTextEl.textContent = msg;
    }
  }

  function send(msg) {
    return messenger.runtime.sendMessage(msg);
  }

  async function getSettings() {
    try {
      const result = await messenger.storage.local.get('settings');
      return result.settings || {};
    } catch (e) {
      return {};
    }
  }

  // Result order (issue #26): relevance, newest first, oldest first. Kept in
  // its own storage.local key rather than inside `settings`, because the options
  // page read-modify-writes that whole object and would overwrite a change made
  // here while it is open. runSearch() awaits sortReady, so the first search
  // already uses the remembered order instead of flashing relevance first.
  const SORT_KEY = 'searchSort';
  const SORTS = ['relevance', 'newest', 'oldest']; // OmniEngine.SORTS, worker-side
  const sortReady = (async () => {
    try {
      const stored = (await messenger.storage.local.get(SORT_KEY))[SORT_KEY];
      if (SORTS.includes(stored)) sortEl.value = stored;
    } catch (e) {
      // Unreadable storage: stay on relevance rather than block searching.
    }
  })();

  function fmtDate(ms) {
    if (!ms) return '';
    return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  // The field is usable immediately (type-ahead): you can start typing while the
  // index loads/builds. The "Loading…" indicator stays up until the index is
  // genuinely ready — meaning it has finished loading AND any (re)build is done
  // AND the first results for a typed query are actually on screen. That last
  // part is what closes the visible gap: we never hide the indicator before
  // search output appears. See refreshStatus() for the readiness logic.
  let ready = false;
  // Safety net only: unstick the indicator if the background never answers at
  // all (it normally replies 'loading' within ~500ms, so this won't fire during
  // a slow cold load). Does not block the readiness-driven auto-search.
  function forceReady() {
    if (ready) return;
    ready = true;
    showLoadingHint(false);
  }

  function renderStatus(s) {
    // In the modal the body is a fixed-height flex column, so the ResizeObserver
    // below no longer fires when content changes — every render path that alters
    // height has to ask for a fit explicitly.
    try {
      renderStatusInner(s);
    } finally {
      fitModalWindow();
    }
  }

  function renderStatusInner(s) {
    if (s.state === 'loading') {
      // The #loading banner already says "Loading your mail index…"; keep the
      // status line clear so we don't flash a misleading "0 messages indexed".
      progressEl.hidden = true;
      statusEl.textContent = '';
      return;
    }
    if (s.state === 'building') {
      progressEl.hidden = false;
      progressEl.value = s.progress || 0;
      const pct = Math.round((s.progress || 0) * 100);
      if (s.total) {
        statusEl.textContent = `Indexing… ${s.count.toLocaleString()} / ${s.total.toLocaleString()} messages (${pct}%)`;
      } else {
        statusEl.textContent = `Indexing… ${s.count.toLocaleString()} messages so far`;
      }
    } else {
      progressEl.hidden = true;
      if (s.state === 'empty') {
        // The Rebuild control lives in Settings, not this popup, so make the word
        // itself the trigger — otherwise "click Rebuild" points at nothing here.
        statusEl.replaceChildren();
        statusEl.append('No index yet — ');
        const rebuildLink = document.createElement('button');
        rebuildLink.type = 'button';
        rebuildLink.className = 'linkbtn';
        rebuildLink.textContent = 'Rebuild';
        rebuildLink.addEventListener('click', () => void startRebuild());
        statusEl.append(rebuildLink, ' to index your mail.');
      } else {
        // Ready. This row used to read "78,900 messages indexed · updated
        // 15:00" — information you read once and then never again, occupying the
        // most visible space in the window. The index count and freshness still
        // live on the Settings page (options.js), which is also where a save
        // error is reported, so nothing diagnostic is lost here.
        //
        // Filter templates go here instead. Reusing this existing row is what
        // makes permanent discoverability affordable: the row is already part of
        // the window's opening height, so nothing resizes on open — which is why
        // the hint had to hide in the empty state before.
        // Build once, not on every poll: refreshStatus() runs twice a second,
        // and re-creating these buttons that often would rip focus away from a
        // keyboard user who had tabbed onto one. Other states set textContent,
        // which clears the row, so this rebuilds when returning from them.
        if (!statusEl.querySelector('.templates')) {
          statusEl.replaceChildren(renderFilterTemplates());
        }
        syncTemplateVisibility();
      }
    }
  }

  // Filter templates shown in the status row while the field is empty. Each is a
  // button: clicking inserts the bare operator ("date:") and focuses the field
  // so the user types the value. The example beside it is illustration, not
  // inserted text — it is rendered muted precisely so it reads as "your value
  // goes here" rather than as content.
  //
  // Examples deliberately show BOTH accepted date forms — year-first and a
  // spelled month — because value format is where this feature has misled users
  // repeatedly: knowing `date:` exists is useless if you then write 7/6/2024.
  // The range form (date:A..B) is taught by the empty-state hint instead; it is
  // too long to keep this row on one line, and the row must not wrap (see the
  // .templates comment in search.css).
  const FILTER_TEMPLATES = [
    { op: 'from', example: 'alice' },
    { op: 'to', example: 'bob' },
    { op: 'date', example: '2024-06' },
    { op: 'after', example: '2024-06' },
    { op: 'before', example: '7 july 2024' },
    { op: 'file', example: 'report.pdf' },
    { op: 'hasattachment', example: 'yes' },
  ];

  // Append "op:" to the query and put the caret after it, ready for a value.
  function insertOperator(op) {
    const current = queryInput.value.replace(/\s+$/, '');
    queryInput.value = (current ? current + ' ' : '') + op + ':';
    syncQueryUi();
    queryInput.focus();
    const end = queryInput.value.length;
    queryInput.setSelectionRange(end, end);
    // A bare "date:" resolves to no filter and no error (the parser treats a
    // trailing incomplete value as still-being-typed), so this re-runs safely.
    void runSearch();
  }

  function renderFilterTemplates() {
    const row = document.createElement('div');
    row.className = 'templates';
    for (const { op, example } of FILTER_TEMPLATES) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'template-chip';
      chip.title = `Add a ${op}: filter — for example ${op}:${example}`;
      chip.setAttribute('aria-label', `Add ${op} filter, for example ${op} ${example}`);

      const plus = document.createElement('span');
      plus.className = 't-plus';
      plus.textContent = '+';
      plus.setAttribute('aria-hidden', 'true');

      const name = document.createElement('span');
      name.className = 't-op';
      name.textContent = `${op}:`;

      const eg = document.createElement('span');
      eg.className = 't-example';
      eg.textContent = example;

      chip.append(plus, name, eg);
      chip.addEventListener('click', () => insertOperator(op));
      row.appendChild(chip);
    }
    return row;
  }

  // Templates are a cold-start affordance, not a permanent toolbar. They hide as
  // soon as the field has text, which also keeps them from sitting directly
  // above the ACTIVE filter chips — those look similar but mean the opposite
  // (click to remove, not to add), and showing both at once invites misclicks.
  function syncTemplateVisibility() {
    statusEl.classList.toggle('has-query', queryInput.value.trim().length > 0);
  }

  // One-line pointer at the filter syntax, built from DOM nodes so the examples
  // can be marked up as code without innerHTML.
  function filterHint() {
    const hint = document.createElement('span');
    hint.className = 'hint';
    hint.append('Tip: narrow a search with ');
    for (const [i, example] of ['from:alice', 'date:2024-06', 'date:2024-06..2024-07'].entries()) {
      if (i) hint.append(i === 2 ? ' or ' : ', ');
      const code = document.createElement('code');
      code.textContent = example;
      hint.appendChild(code);
    }
    hint.append('.');
    return hint;
  }

  // Describe the active date/sender filters in the user's own terms, so a
  // zero-result search reads as "nothing matched in that window" rather than
  // looking like the search is broken.
  function describeFilters(filters) {
    if (!filters) return '';
    const parts = [];
    if (filters.from) parts.push(`from ${filters.from}`);
    if (filters.to) parts.push(`to ${filters.to}`);
    const d = (ms) => new Date(ms).toLocaleDateString();
    if (filters.after != null && filters.before != null) parts.push(`between ${d(filters.after)} and ${d(filters.before)}`);
    else if (filters.after != null) parts.push(`on or after ${d(filters.after)}`);
    else if (filters.before != null) parts.push(`on or before ${d(filters.before)}`);
    if (filters.file) parts.push(`with a file named ${filters.file}`);
    if (filters.hasAttachment != null) parts.push(filters.hasAttachment ? 'with an attachment' : 'without an attachment');
    return parts.join(', ');
  }

  // Label a chip with the RESOLVED meaning of its filter rather than the text
  // that was typed — "1 Jun 2024 – 31 Jul 2024", not "date:2024-06..2024-07".
  // A range that came out a month wider than intended is then visible before it
  // quietly returns the wrong mail.
  function chipLabel(entry) {
    if (entry.op === 'from' || entry.op === 'to' || entry.op === 'file') return `${entry.op}: ${entry.value}`;
    if (entry.op === 'hasattachment') return entry.value ? 'has attachment' : 'no attachment';
    const d = (ms) => new Date(ms).toLocaleDateString();
    if (entry.after != null && entry.before != null) {
      // A single day resolves to the same date at both ends; say it once.
      const a = d(entry.after);
      const b = d(entry.before);
      return a === b ? a : `${a} – ${b}`;
    }
    if (entry.after != null) return `on or after ${d(entry.after)}`;
    return `on or before ${d(entry.before)}`;
  }

  // A geometrically centred ✕, matching the inline-SVG approach already used for
  // the settings button. currentColor so it follows the theme and hover state.
  function closeIcon() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 12 12');
    svg.setAttribute('width', '10');
    svg.setAttribute('height', '10');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M3.5 3.5 L8.5 8.5 M8.5 3.5 L3.5 8.5');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.5');
    path.setAttribute('stroke-linecap', 'round');
    svg.appendChild(path);
    return svg;
  }

  function attachmentIconHTML() {
    return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="m21.153 10.9-9.016 9.015a5.25 5.25 0 0 1-7.425-7.425l9.016-9.015a3.5 3.5 0 1 1 4.95 4.95l-8.662 8.662a1.75 1.75 0 1 1-2.475-2.475l7.601-7.602" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

  // Rebuild the query from the chips the user kept, plus the leftover free
  // text. Reconstructing beats cutting the removed operator out of the raw
  // string, which would be ambiguous whenever the same text appears twice.
  function removeFilter(applied, index, freeText) {
    const kept = applied.filter((_, i) => i !== index).map((a) => a.source);
    queryInput.value = [...kept, freeText].join(' ').trim();
    syncQueryUi();
    queryInput.focus();
    void runSearch();
  }

  function renderChips(applied, freeText) {
    chipsEl.replaceChildren();
    for (const [index, entry] of (applied || []).entries()) {
      const chip = document.createElement('span');
      chip.className = 'chip';

      const label = document.createElement('span');
      label.className = 'chip-label';
      // textContent, never innerHTML: from:/to: values come from the query but
      // are echoed back alongside mail-derived content elsewhere in this list.
      label.textContent = chipLabel(entry);
      label.title = entry.source; // what was typed, on hover

      const remove = document.createElement('button');
      remove.className = 'chip-remove';
      remove.type = 'button';
      // Drawn, not typed. The "×" character sits on the font's math axis, above
      // the centre of its em box, so it renders high inside the round hover
      // background no matter how the box itself is centred — flex centring the
      // line box does not move the glyph within it. An SVG has no such metrics.
      remove.appendChild(closeIcon());
      remove.title = `Remove ${entry.source}`;
      remove.setAttribute('aria-label', `Remove filter ${chipLabel(entry)}`);
      remove.addEventListener('click', () => removeFilter(applied, index, freeText));

      chip.append(label, remove);
      chipsEl.appendChild(chip);
    }
  }

  // Renders the FIRST page of a reply and (re)seeds the paging state. Takes the
  // whole reply rather than seven positional fields — it now carries paging
  // metadata (total/hasMore/capped) alongside the results and parse errors.
  // Wipe every part of the result view together. The count line and the paging
  // state go with the results that produced them, for exactly the reason the
  // chips do: "Showing 300 of 22,596 matches" left standing over an emptied list
  // claims results that are no longer on screen. Esc-to-clear routes through
  // here, which is what makes the count vanish with everything else.
  function clearResultsView() {
    resultsEl.replaceChildren();
    emptyEl.replaceChildren();
    resultsMetaEl.textContent = '';
    // Chips must go with the query that produced them — a chip left behind
    // would claim a filter that is no longer being applied.
    chipsEl.replaceChildren();
    resetPaging();
  }

  function renderResults(reply, query, sort) {
    const results = reply.results || [];
    const { errors, filters, applied } = reply;
    const freeText = reply.text || '';
    clearResultsView();
    renderChips(applied, freeText);

    // A rejected date operator MUST be shown. Dropping it silently would run an
    // unfiltered search that looks like it worked — exactly the failure the
    // parser's reject-rather-than-guess rule exists to prevent.
    if (errors && errors.length) {
      emptyEl.textContent = errors.join(' ');
      fitModalWindow();
      return;
    }

    const scope = describeFilters(filters);
    if (!query.trim() && !scope) {
      fitModalWindow();
      return;
    }
    if (results.length === 0) {
      emptyEl.textContent = scope ? `No matches ${scope}.` : 'No matches.';
      // The filters are invisible unless something points at them, and a search
      // that found nothing is when someone is most receptive to learning they
      // exist. Deliberately NOT shown at rest: an always-present hint would add
      // height to the centered window's opening size and make it resize on open.
      emptyEl.appendChild(filterHint());
      fitModalWindow();
      return;
    }
    appendResults(results);
    // The query these rows belong to. Paging must ask for more of THIS ranking,
    // not of whatever is in the field by the time the user scrolls — the two
    // diverge for the length of the 120ms debounce, and appending page 2 of a
    // different query onto page 1 of this one is silent nonsense.
    page.query = query;
    page.sort = sort;
    page.shown = results.length;
    page.total = reply.total || results.length;
    page.hasMore = !!reply.hasMore;
    page.capped = !!reply.capped;
    renderResultsFooter();
    fitModalWindow();
  }

  // One result row. Extracted from renderResults so a paged-in batch builds
  // identical rows without re-rendering the ones already on screen (and without
  // dropping the keyboard focus that may be sitting on one of them).
  function resultItem(r) {
    const li = document.createElement('li');
    li.className = 'result';
    li.tabIndex = 0; // focusable for keyboard navigation

    // Built entirely with DOM nodes + textContent, never innerHTML: result
    // fields (subject/from/to/preview) come from email content and are therefore
    // attacker-controlled. textContent cannot inject markup, so there is no HTML
    // escaping to get right — and the addons-linter's "unsafe innerHTML" warning
    // goes away because no markup string is ever assigned.
    const subject = document.createElement('span');
    subject.className = 'subject';
    subject.textContent = r.subject || '(no subject)';
    if (r.encrypted || !r.bodyAvailable) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      if (r.encrypted) {
        badge.title = 'Encrypted message — indexed by subject/sender only';
        badge.textContent = 'encrypted';
      } else {
        badge.title = 'Indexed by header only';
        badge.textContent = 'header-only';
      }
      subject.appendChild(badge); // .badge margin-left provides the gap
    }

    const date = document.createElement('span');
    date.className = 'date';
    date.textContent = fmtDate(r.date);

    const badges = document.createElement('span');
    badges.className = 'badges';

    if(r.attachmentNames && r.attachmentNames.length > 0) {
      let count = r.attachmentNames.length;
      const attachments = document.createElement('span');
      attachments.className = 'has-attachments';
      attachments.title = `Has ${count} attachment${count > 1 ? 's' : ''}`;
      attachments.innerHTML = attachmentIconHTML();
      badges.append(attachments);
    }

    badges.append(date);

    const row = document.createElement('div');
    row.className = 'row';
    row.append(subject, badges);

    // A deduplicated result lists every folder the email appears in (e.g. a
    // Gmail message in both Inbox and All Mail). Fall back to the single
    // folderName for older result payloads.
    const folders = (r.folders && r.folders.length ? r.folders : [r.folderName]).filter(Boolean);
    const folder = document.createElement('span');
    folder.className = 'folder';
    folder.textContent = folders.join(' · ');

    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.append(`${r.from} → ${r.to} · `, folder);

    const preview = document.createElement('div');
    preview.className = 'preview';
    preview.textContent = r.preview;

    li.append(row, meta, preview);
    li.addEventListener('click', async () => {
      // headerMessageId is the stable identity the background reopens by; the
      // numeric id is only a hint (it changes across restarts). accountId
      // disambiguates the same Message-ID appearing in two accounts.
      await send({
        type: 'open',
        id: r.id,
        headerMessageId: r.headerMessageId,
        accountId: r.accountId,
      });
      // Close the popup once the message opens, unless the user opted to keep
      // it open in settings.
      const settings = await getSettings();
      if (!settings.keepOpenAfterResult) window.close();
    });
    return li;
  }

  // Append a batch of results. Any existing sentinel is dropped first so the new
  // rows land at the end of the list; renderResultsFooter() re-creates it after.
  function appendResults(results) {
    const stale = resultsEl.querySelector('li.results-sentinel');
    if (stale) stale.remove();
    const frag = document.createDocumentFragment();
    for (const r of results) frag.appendChild(resultItem(r));
    resultsEl.appendChild(frag);
  }

  // ---- Paging -------------------------------------------------------------
  // Results arrive one page at a time. The first page renders with the query;
  // later pages are pulled in as the list is scrolled to its end, so a search
  // that matches thousands of messages costs one page of DOM up front instead of
  // thousands — while still letting the user reach any of them.
  //
  // `total` is what the old hard 100-cap hid: the count is now stated, so a
  // truncated result set is visibly truncated rather than silently so.
  const PAGE_SIZE = 100;
  const emptyPage = () => ({ query: null, sort: null, total: 0, shown: 0, hasMore: false, capped: false, loading: false, error: '' });
  let page = emptyPage();

  function resetPaging() {
    page = emptyPage();
    if (pageObserver) pageObserver.disconnect();
  }

  // The match count and the scroll trigger are TWO elements, and conflating them
  // is the bug this shape exists to prevent.
  //
  // The first version made the count line the last <li> of #results and observed
  // that same element to trigger the next page. Those roles contradict each
  // other: the sentinel must sit below the fold (touching it loads more), while
  // the count must be permanently readable. So scrolling close enough to read
  // "Showing 300 of 22,596" appended another hundred results and pushed the line
  // a screenful further down — a treadmill the user could never win, and the
  // count was reported as simply never appearing.
  //
  // Now: the count lives OUTSIDE the scroll container (#resultsMeta, a sibling of
  // #results) so it stays put and updates in place, and the sentinel is a
  // separate invisible zero-height <li> at the end of the list.
  function renderResultsFooter() {
    // Pure decision, unit-tested in test/results-summary.test.js — see the note
    // in lib/results-summary.js for the bug that put it there. Empty string
    // rather than a removed node, so .results-meta:empty collapses it.
    const text = OmniResults.footerText(page, PAGE_SIZE);
    resultsMetaEl.textContent = text == null ? '' : text;
    syncSentinel();
  }

  function syncSentinel() {
    const existing = resultsEl.querySelector('li.results-sentinel');
    if (existing) existing.remove();
    if (pageObserver) pageObserver.disconnect();
    // Nothing left to fetch, or a fetch already in flight.
    if (!page.hasMore || page.loading) return;
    const li = document.createElement('li');
    // No `result` class and no tabIndex, so keyboard traversal
    // (querySelectorAll('li.result')) walks straight past it; aria-hidden keeps
    // it out of the accessibility tree since it is a trigger, not content.
    li.className = 'results-sentinel';
    li.setAttribute('aria-hidden', 'true');
    resultsEl.appendChild(li);
    observeSentinel(li);
  }

  let pageObserver = null;
  function observeSentinel(el) {
    if (!pageObserver) {
      // rootMargin pulls the next page in just before the sentinel is actually
      // reached, so scrolling stays continuous instead of stalling at the seam.
      pageObserver = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) void loadMore();
        },
        { root: resultsEl, rootMargin: '200px' },
      );
    }
    pageObserver.observe(el);
  }

  async function loadMore() {
    if (page.loading || !page.hasMore || page.query == null) return;
    // The field has already moved on; the debounced search is about to replace
    // this list wholesale, so paging it now would only append the wrong rows.
    if (queryInput.value !== page.query || sortEl.value !== page.sort) return;
    page.loading = true;
    const seq = searchSeq; // a newer keystroke invalidates this page
    renderResultsFooter();
    let reply;
    try {
      // The sort travels with every page: if the worker's cache was dropped
      // since page 1 (new mail), it re-ranks, and without the sort this page
      // would come back in relevance order under a date-sorted list.
      reply = await send({ type: 'search', query: page.query, sort: page.sort, limit: PAGE_SIZE, offset: page.shown });
    } catch (e) {
      page.loading = false;
      page.hasMore = false; // stop retrying on every scroll event
      // Say the page failed rather than falling through to "All N matches
      // shown", which would claim the list is complete when it is not.
      page.error = `Couldn't load more results — ${(e && e.message) || e}`;
      renderResultsFooter();
      return;
    }
    page.loading = false;
    // Discard a page that arrived after the query moved on: its rows belong to
    // a ranking the list on screen is no longer showing.
    if (seq !== searchSeq) return;
    if (reply && reply.type === 'results') {
      appendResults(reply.results);
      page.shown += reply.results.length;
      page.total = reply.total || page.total;
      // A page that comes back empty means the end, whatever hasMore claims —
      // without this a truncated tail would loop the observer forever.
      page.hasMore = !!reply.hasMore && reply.results.length > 0;
      page.capped = !!reply.capped;
    } else {
      page.hasMore = false;
    }
    renderResultsFooter();
    fitModalWindow();
  }

  let searchSeq = 0;
  async function runSearch() {
    // Before the index is ready we don't search — the query just sits in the
    // field. refreshStatus() runs it the instant the index becomes ready, so a
    // word typed during load/indexing searches automatically (no competing
    // in-flight request while loading).
    if (!ready) return;
    const seq = ++searchSeq;
    await sortReady;
    if (seq !== searchSeq) return;
    const query = queryInput.value;
    const sort = sortEl.value;
    let reply;
    try {
      reply = await send({ type: 'search', query, sort, limit: PAGE_SIZE, offset: 0 });
    } catch (e) {
      statusEl.textContent = 'Search backend not responding — reload the add-on (Remove + Load again). ' + (e && e.message ? e.message : '');
      return;
    }
    if (seq !== searchSeq) return; // a newer keystroke superseded this one
    if (reply && reply.type === 'results') {
      renderResults(reply, query, sort);
    }
    else emptyEl.textContent = 'No response from the index.';
  }

  // Kick off a full index build from the empty-state "Rebuild" link. The
  // background returns immediately (the build runs async); the status poll then
  // picks up the 'building' state and shows progress, so we just nudge it.
  async function startRebuild() {
    try {
      await send({ type: 'rebuild' });
    } catch (e) {
      statusEl.textContent = 'Could not start indexing — open Settings to rebuild.';
      return;
    }
    void refreshStatus();
  }

  let gotReply = false;
  let searchedUpdatedAt = null;
  async function refreshStatus() {
    try {
      const reply = await send({ type: 'status' });
      if (!reply || reply.type !== 'status') return;
      gotReply = true;
      const s = reply.status;
      renderStatus(s);

      // 'loading' (cold load) and 'building' (rebuild) both mean the index isn't
      // usable yet — keep the indicator up (worded for which one) and don't search.
      const usable = s.state === 'ready' || s.state === 'empty';
      if (!usable) {
        showLoadingHint(true, s.state === 'building');
        return;
      }

      ready = true;
      // Auto-run the typed query the first time the index is usable, and again
      // whenever its contents change (updatedAt advances after a (re)build or new
      // mail). This shows results automatically no matter how long the load took,
      // without relying on a timer or on having observed the 'building' phase.
      const u = s.updatedAt || 0;
      if (queryInput.value.trim() && u !== searchedUpdatedAt) {
        searchedUpdatedAt = u;
        await runSearch(); // keep the indicator up until results are on screen
      }
      showLoadingHint(false);
    } catch (e) {
      statusEl.textContent = 'Background not responding — reload the add-on (Remove + Load again).';
    }
  }

  // Called by every path that changes the query text, so the chrome that depends
  // on it stays in step: the clear button, and the filter templates (which hide
  // once there is text). Folded into one function rather than remembered
  // separately at each call site.
  function syncQueryUi() {
    clearBtn.hidden = queryInput.value.length === 0;
    syncTemplateVisibility();
  }

  let debounce;
  queryInput.addEventListener('input', () => {
    syncQueryUi();
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => void runSearch(), 120);
  });

  // A new order re-runs the search from the top (offset 0): renderResults
  // replaces the list, count and paging state together, so no page of the old
  // order survives under the new one.
  //
  // The choice is saved as the default for every later session, and focus goes
  // back to the search field: picking an order is a side trip, typing is the
  // main task, and only the field should look active.
  sortEl.addEventListener('change', () => {
    messenger.storage.local.set({ [SORT_KEY]: sortEl.value }).catch((e) => {
      console.error('[OmniSearch] could not save the sort order:', e);
    });
    queryInput.focus();
    void runSearch();
  });

  clearBtn.addEventListener('click', () => {
    queryInput.value = '';
    syncQueryUi();
    clearResultsView();
    queryInput.focus();
  });

  // Esc clears the field when it has text; when empty, the anchored popup closes
  // natively, but the Spotlight window must close itself.
  queryInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (queryInput.value) {
        e.stopPropagation();
        e.preventDefault();
        clearBtn.click();
      } else if (isModal) {
        e.preventDefault();
        window.close();
      }
      return;
    }
    // Tab (or Down) from the search field jumps to the first result.
    if ((e.key === 'Tab' && !e.shiftKey) || e.key === 'ArrowDown') {
      const items = resultsEl.querySelectorAll('li.result');
      if (items.length) {
        e.preventDefault();
        items[0].focus();
      }
    }
  });

  // Within the results: Tab/Down move down, Shift+Tab/Up move up (Up at the top
  // returns to the search field), Enter opens the focused result.
  resultsEl.addEventListener('keydown', (e) => {
    const items = [...resultsEl.querySelectorAll('li.result')];
    const current = items.indexOf(document.activeElement);
    if (current === -1) return;

    if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
      e.preventDefault();
      if (current < items.length - 1) items[current + 1].focus();
    } else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) {
      e.preventDefault();
      if (current > 0) items[current - 1].focus();
      else queryInput.focus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      items[current].click();
    }
  });

  // Index controls (Rebuild / Verify & repair) now live in the settings page.
  // Close the search window once Settings opens so it doesn't linger over the
  // options tab. (The toolbar popup would close on blur anyway; the centered
  // window must close itself.) Await the open first so closing doesn't abort it.
  $('settings').addEventListener('click', async () => {
    try {
      await messenger.runtime.openOptionsPage();
    } finally {
      window.close();
    }
  });

  if (isModal) {
    document.documentElement.classList.add('modal');
    // Floor the window at its opening size so the empty/loading state never
    // resizes (only real results grow it) — kills the open-time flicker.
    modalMinHeight = MODAL_MIN_H;
    // Deliberately NOT seeded with MODAL_MIN_H. Doing so broke auto-growth
    // outright: GNOME reports an opening height that includes its own chrome, so
    // the first resize event looked like a user drag, the guard latched, and the
    // window then stayed at its tiny opening size forever. The guard arms only
    // once we have actually requested a height of our own.
    // Learn our own window id, then size to fit and keep fitting as content
    // (results) changes.
    messenger.windows
      .getCurrent()
      .then((w) => {
        modalWinId = w.id;
        fitModalWindow();
      })
      .catch(() => {});
    let raf = 0;
    // A height we did not request means the user dragged the window. The resize
    // event fires synchronously, while the observer below defers to a frame, so
    // this flag is always set before fitModalWindow could fight the drag.
    window.addEventListener('resize', () => {
      // Within the grace period this is the WM responding to us, not the user.
      // Adopt whatever height it settled on as the new baseline, so a compositor
      // that adds chrome cannot later look like a drag.
      if (Date.now() < suppressResizeUntil) {
        lastRequestedHeight = window.outerHeight;
        return;
      }
      if (userSizedWindow || !lastRequestedHeight) return;
      if (Math.abs(window.outerHeight - lastRequestedHeight) > 24) userSizedWindow = true;
    });

    new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(fitModalWindow);
    }).observe(document.body);
    // Dismiss with Escape or by opening a result. (We deliberately do NOT close
    // on window blur: GNOME/Wayland fires a blur when you start dragging the
    // window, which made it vanish mid-move.)
  }

  // Show the (non-blocking) loading hint until the first status reply. The field
  // stays enabled and focused the whole time so the user can type immediately.
  showLoadingHint(true);
  queryInput.focus();
  // Safety net: only force-clear the hint if the background never answers at
  // all. If it's replying (e.g. "building" during a long rebuild) we leave the
  // indicator up until the index is genuinely ready.
  setTimeout(() => {
    if (!gotReply) forceReady();
  }, 8000);
  setInterval(() => void refreshStatus(), 500);
  void refreshStatus();
})();
