'use strict';
// The centered search window's target height, as a pure function.
//
// Lives in lib/ (loaded by ui/search.html) so the arithmetic can be tested: the
// inputs are plain numbers measured in the page, and the one thing that went
// wrong here was arithmetic, not DOM.
(function () {
  // Minimum CONTENT-area height (innerHeight), whatever the platform's chrome.
  // Thunderbird keeps a <select>'s list inside its window, so the sort
  // dropdown in the header needs room below it: three rows measured 23.5 CSS px
  // apart plus padding take ~80 px under a dropdown whose bottom edge is ~50 px
  // down, so ~132 px; 140 leaves a margin. Below that the list showed two
  // options and a scrollbar.
  //
  // A floor on the OUTER height cannot do this: on GNOME/Wayland outerHeight
  // includes ~89 px of title bar plus the invisible shadow margin of a
  // client-decorated window (measured: outer 188, inner 99), and that figure is
  // different on every platform.
  const MIN_CONTENT_H = 140;

  // content:    height the page content wants (naturalContentHeight)
  // chrome:     outerHeight - innerHeight
  // minOuter:   floor for the whole window (MODAL_MIN_H). Predates the content
  //             floor, which now subsumes it (MIN_CONTENT_H + 2 > 140); kept
  //             so this extraction changes nothing else.
  // maxContent: cap for the content area
  function targetHeight({ content, chrome, minOuter, maxContent }) {
    const c = Math.min(Math.max(content, MIN_CONTENT_H), maxContent);
    return Math.max(minOuter, c + chrome + 2);
  }

  globalThis.OmniWindowFit = { targetHeight, MIN_CONTENT_H };
})();
