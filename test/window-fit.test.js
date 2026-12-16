'use strict';
// Tests for lib/window-fit.js — the centered search window's height.
//
// Run with the system node (no dependencies, no install):
//     node --test 'test/*.test.js'
//
// Why these tests exist: the sort dropdown's list showed two of three options
// plus a scrollbar, because Thunderbird keeps a <select>'s list inside the
// window and the empty window's content area was only ~99 CSS px. The first fix
// raised the OUTER-height floor from 140 to 180 and changed nothing: measured on
// GNOME/Wayland (2026-12-16) outerHeight 188 = innerHeight 99 + 89 px of
// "chrome", most of it the invisible shadow margin around a client-decorated
// window. The content-fit target (content 97 + chrome 89 + 2 = 188) was already
// above 180, so an outer floor never engaged. The floor that matters is on the
// CONTENT area, and it must hold whatever the platform's chrome is.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadWindowFit() {
  const sandbox = { console };
  vm.createContext(sandbox);
  const full = path.join(__dirname, '..', 'lib', 'window-fit.js');
  vm.runInContext(fs.readFileSync(full, 'utf8'), sandbox, { filename: full });
  return sandbox.OmniWindowFit;
}

const { targetHeight, MIN_CONTENT_H } = loadWindowFit();

// The values read off the diagnostic build on GNOME/Wayland at 166.67%.
const GNOME = { content: 97, chrome: 89, minOuter: 140, maxContent: 560 };
const MAC = { content: 97, chrome: 28, minOuter: 140, maxContent: 560 };

test('the empty window leaves room below the header for the sort list (GNOME chrome)', () => {
  // Three rows measured 23.5 CSS px apart plus padding need ~80 px below a
  // dropdown whose bottom edge sits ~50 px down: at least ~132 px of content.
  assert.ok(MIN_CONTENT_H >= 132, `MIN_CONTENT_H=${MIN_CONTENT_H}`);
  const inner = targetHeight(GNOME) - GNOME.chrome;
  assert.ok(inner >= MIN_CONTENT_H, `content area ${inner}px`);
});

test('the content floor holds whatever the chrome is (macOS-sized chrome)', () => {
  const inner = targetHeight(MAC) - MAC.chrome;
  assert.ok(inner >= MIN_CONTENT_H, `content area ${inner}px`);
});

test('content taller than the floor still sizes the window to the content', () => {
  const t = targetHeight({ ...GNOME, content: 400 });
  assert.equal(t, 400 + GNOME.chrome + 2);
});

test('content is capped, so a long result list never outgrows the cap', () => {
  const t = targetHeight({ ...GNOME, content: 5000 });
  assert.equal(t, GNOME.maxContent + GNOME.chrome + 2);
});

test('a zero chrome reading (stale outerHeight on Wayland) still keeps the content floor', () => {
  const t = targetHeight({ content: 0, chrome: 0, minOuter: 140, maxContent: 560 });
  assert.ok(t >= MIN_CONTENT_H);
});
