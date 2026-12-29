// =============================================================
// state.js
// What the modules share: the app's settings, the loaded font, the canvas,
// and the constants used in more than one place. No logic.
// =============================================================

// Circle mode debug: overlay the grid lines, cell centres and each
// glyph's bitmap frame; log the FreeType init time to the console.
export const DEBUG_GRID = false;

// Opacity of the thin guides drawn over the pattern in the text colour:
// the physics brush ring and the Diamond grid.
export const GUIDE_ALPHA = 0.35;

// Single sources of truth for the app's defaults. Initial state, the DOM
// controls (seeded in app.js) and "Reset settings" all derive from these, so
// a default is changed in exactly one place and can't drift out of sync.
export const TEXT_DEFAULTS = { fontSize: 150, lineHeightPct: 120 };

export const COLOR_DEFAULTS = { bg: '#F5F5F5', text: '#000C14' };

// Canvas text padding, read live from the --canvas-padding CSS variable
// so the #text-input padding and the canvas layout margin share one
// source of truth and can never desync. Called at the top of each
// function that lays out or positions text, so it always reflects the
// current computed value (e.g. after a responsive change).
export function getCanvasPadding() {
  const v = getComputedStyle(document.documentElement)
    .getPropertyValue('--canvas-padding');
  return parseFloat(v) || 48; // fallback if unset
}

// The settings shared by every fill mode. Each mode keeps its own shape
// settings in its `params` (see modes/index.js).
export const state = {
  fontSize: TEXT_DEFAULTS.fontSize,
  lineHeightPct: TEXT_DEFAULTS.lineHeightPct, // % of font size
  align: 'left',     // 'left' | 'center' | 'right' — per-line alignment
  mode: 'line',      // fill mode: a key of MODES (modes/index.js)
  bgColor: COLOR_DEFAULTS.bg,     // canvas background (cross-step)
  textColor: COLOR_DEFAULTS.text, // pattern fill      (cross-step)
  axes: {},          // { axisTag: value } for variable fonts
  expanded: false,
};

// The loaded font and the canvas. They're replaced while the app runs, and an
// imported variable can't be reassigned, so they live in one object.
export const shared = {
  font: null,         // base fontkit Font
  fontInstance: null, // variation-applied instance (or base font)
  fontBytes: null,    // the font file's bytes (FreeType face source)
  p5: null,           // the p5 sketch (canvas size, offscreen layers)
};
