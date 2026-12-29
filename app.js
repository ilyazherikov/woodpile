import {
  initPhysics,
  updatePhysics,
  applyMouseForce,
  getBodies,
  destroyPhysics,
  setBodyProperty,
  captureState,
  restoreState,
} from './physics.js';
import { loadCutter, diamondPieces } from './diamond.js';

// fontkit (ESM, browser-ready): parses fonts, shapes text, and —
// crucially — produces variation-applied glyph outlines. Vendored as a
// self-contained bundle (see vendor/LICENSES.md), so no CDN is involved.
import * as fontkitNS from './vendor/fontkit.mjs';
const fontkit = fontkitNS.default || fontkitNS;

// ---------------- Constants ----------------
const CURVE_STEPS = 8; // bezier flattening resolution
// Circle mode debug: overlay the grid lines, cell centres and each
// glyph's bitmap frame; log the FreeType init time to the console.
const DEBUG_GRID = false;
// Opacity of the thin guides drawn over the pattern in the text colour:
// the physics brush ring and the Diamond grid.
const GUIDE_ALPHA = 0.35;
const DIAMOND_GRID_LINE_WIDTH = 0.5; // px
// Diamond mode: how far (px) every clip parallelogram is expanded outward,
// so antialiasing leaves no hairline gaps between neighbouring pieces.
const DIAMOND_SEAM_OVERLAP = 0.4;

// Single sources of truth for the app's defaults. Initial state, the DOM
// controls (seeded below) and "Reset settings" all derive from these, so
// a default is changed in exactly one place and can't drift out of sync.
const TEXT_DEFAULTS = { fontSize: 150, lineHeightPct: 120 };
const COLOR_DEFAULTS = { bg: '#F5F5F5', text: '#000C14' };

// Canvas text padding, read live from the --canvas-padding CSS variable
// so the #text-input padding and the canvas layout margin share one
// source of truth and can never desync. Called at the top of each
// function that lays out or positions text, so it always reflects the
// current computed value (e.g. after a responsive change).
function getCanvasPadding() {
  const v = getComputedStyle(document.documentElement)
    .getPropertyValue('--canvas-padding');
  return parseFloat(v) || 48; // fallback if unset
}

// ---------------- App state ----------------
const state = {
  fontSize: TEXT_DEFAULTS.fontSize,
  lineHeightPct: TEXT_DEFAULTS.lineHeightPct, // % of font size
  // Shape params (null here) are seeded from their sliders' defaultValue.
  thickness: null,   // line thickness px
  gap: null,         // line gap px
  angle: null,       // pattern rotation in degrees (0 = horizontal)
  align: 'left',     // 'left' | 'center' | 'right' — per-line alignment
  mode: 'line',      // fill mode: 'line' | 'circle' | 'diamond'
  diameter: null,    // circle diameter px
  circleGap: null,   // circle gap px
  diamondDistance: null, // px between neighbouring parallel grid lines (perpendicular)
  diamondAngle: null,    // rhombus top/bottom corner angle in degrees
  diamondShiftX: null,   // cell content shift along ex, % of the cell
  diamondShiftY: null,   // cell content shift along ey, % of the cell
  diamondShowGrid: null, // grid overlay visible
  bgColor: COLOR_DEFAULTS.bg,     // canvas background (cross-step)
  textColor: COLOR_DEFAULTS.text, // pattern fill      (cross-step)
  axes: {},          // { axisTag: value } for variable fonts
  expanded: false,
};

// Loaded font + derived render data.
let font = null;            // base fontkit Font
let fontInstance = null;    // variation-applied instance (or base font)
let fontBytes = null;       // the font file's bytes (FreeType face source)
let fontFaceUrl = null;     // blob URL backing the @font-face
let currentLines = [];      // [{x,y,w,h,angle}] glyph-clipped strokes
let currentDots = [];       // [{x,y,r}] circle-mode dots (cell centres)
let hintedGlyphBoxes = [];  // circle mode: glyph bitmap frames (DEBUG_GRID only)
let diamondTextPath = null; // diamond mode: Path2D of all glyph outlines (null = no ink)
let diamondTextBox = null;  // diamond mode: { left, top, right, bottom } around that path
let diamondGlyphs = [];     // diamond mode: [{ id, path, x, y }] the glyphs in that path
let diamondCutter = 'idle'; // cutting libraries: 'idle' | 'loading' | 'ready' | 'failed'
let diamondCutFailed = false; // the last cut failed (until something changes)
let diamondCutting = false; // "Go to physics" is cutting the text into pieces
let circleBuiltKey = null;  // circle mode: cache key of the last build
let circleBuiltInst = null; //   ...and the fontInstance it was built with

// Slider id -> { value, decimals } for the physics controls. The single
// source of truth for physics defaults: physicsConfig below, "Go to
// physics" and the "Reset settings" handler all read from here.
// Entries with `byMode` have per-fill-mode { min, max, value } instead of
// one value; "Go to physics" applies the current mode's range + value.
// Line mode numbers must stay as they are (Line behaviour at defaults).
const PHYSICS_DEFAULTS = {
  frictionAir: { value: 0.4, decimals: 2 },
  restitution: { value: 0.3, decimals: 1 },
  friction: { value: 0.1, decimals: 1 },
  mouseForceScale: {
    decimals: 1,
    byMode: {
      line:   { min: 0.1, max: 2.0, value: 0.2 },
      circle: { min: 0.5, max: 2.0, value: 1.0 },
      diamond: { min: 0.1, max: 2.0, value: 1.0 },
    },
  },
  // Cursor push radius, px (read live by applyMouseForce).
  brushSize: {
    decimals: 0,
    byMode: {
      line:   { min: 10, max: 150, value: 90 },
      circle: { min: 10, max: 150, value: 40 },
      diamond: { min: 10, max: 150, value: 90 },
    },
  },
  spin: { value: 0.8, decimals: 2 },
};

// Default value of a physics control for a fill mode.
function physicsDefault(key, mode) {
  const def = PHYSICS_DEFAULTS[key];
  return def.byMode ? def.byMode[mode].value : def.value;
}

// Live physics tuning, derived from the defaults above (same flat
// { key: number } shape the engine expects). physics.js keeps this exact
// object by reference and reads it live, so it is mutated in place by
// setBodyProperty / the mouseForceScale and brushSize sliders — never
// reassigned.
const physicsConfig = Object.fromEntries(
  Object.keys(PHYSICS_DEFAULTS).map((key) => [key, physicsDefault(key, state.mode)])
);

// =========================================================
// Geometry helpers
// =========================================================

// Sample a point on a cubic / quadratic bezier at parameter t.
function cubicPt(x0, y0, x1, y1, x2, y2, x3, y3, t) {
  const mt = 1 - t;
  const a = mt * mt * mt, b = 3 * mt * mt * t, c = 3 * mt * t * t, d = t * t * t;
  return { x: a * x0 + b * x1 + c * x2 + d * x3, y: a * y0 + b * y1 + c * y2 + d * y3 };
}
function quadPt(x0, y0, x1, y1, x2, y2, t) {
  const mt = 1 - t;
  const a = mt * mt, b = 2 * mt * t, c = t * t;
  return { x: a * x0 + b * x1 + c * x2, y: a * y0 + b * y1 + c * y2 };
}

// Flatten a fontkit glyph Path into closed polygons (appended to
// `out`), mapping every point through `tf` (font units -> canvas px,
// including the baseline y-flip). Curves are sampled into segments.
// Interpolating in canvas space is valid because `tf` is affine.
function pushGlyphPolygons(path, tf, out) {
  let cur = null;
  let cx = 0, cy = 0; // current point, already in canvas space
  for (const c of path.commands) {
    const a = c.args;
    if (c.command === 'moveTo') {
      if (cur && cur.length) out.push(cur);
      const p = tf(a[0], a[1]);
      cur = [p]; cx = p.x; cy = p.y;
    } else if (c.command === 'lineTo') {
      const p = tf(a[0], a[1]);
      cur.push(p); cx = p.x; cy = p.y;
    } else if (c.command === 'quadraticCurveTo') {
      const cp = tf(a[0], a[1]);
      const p = tf(a[2], a[3]);
      for (let i = 1; i <= CURVE_STEPS; i++) {
        cur.push(quadPt(cx, cy, cp.x, cp.y, p.x, p.y, i / CURVE_STEPS));
      }
      cx = p.x; cy = p.y;
    } else if (c.command === 'bezierCurveTo') {
      const c1 = tf(a[0], a[1]);
      const c2 = tf(a[2], a[3]);
      const p = tf(a[4], a[5]);
      for (let i = 1; i <= CURVE_STEPS; i++) {
        cur.push(cubicPt(cx, cy, c1.x, c1.y, c2.x, c2.y, p.x, p.y, i / CURVE_STEPS));
      }
      cx = p.x; cy = p.y;
    } else if (c.command === 'closePath') {
      if (cur && cur.length) out.push(cur);
      cur = null;
    }
  }
  if (cur && cur.length) out.push(cur);
}

// Append a fontkit glyph Path to a Path2D, mapping every point through
// `tf` like pushGlyphPolygons, but keeping the native curves (exact,
// because `tf` is affine). Grows `box` around every point; curve control
// points included, so the box contains the ink but may be a bit larger.
function addGlyphToPath2D(path, tf, out, box) {
  for (const { command, args } of path.commands) {
    const pts = [];
    for (let i = 0; i < args.length; i += 2) {
      const p = tf(args[i], args[i + 1]);
      pts.push(p.x, p.y);
      box.left = Math.min(box.left, p.x); box.right = Math.max(box.right, p.x);
      box.top = Math.min(box.top, p.y); box.bottom = Math.max(box.bottom, p.y);
    }
    out[command](...pts); // fontkit's command names are the Path2D methods
  }
}

// Diamond grid: two families of parallel lines, mirrored about the
// vertical axis, forming rhombi. Pure function of its arguments.
//   distance: PERPENDICULAR distance between neighbouring parallel lines
//   angleDeg: the rhombus's top and bottom corner angle
// Returns { ex, ey, origin } in canvas coordinates (y down): ex / ey are
// the cell's edge vectors (up-right / down-right) and origin is the grid
// node at the LEFT corner of cell (0, 0), whose centre is the canvas
// centre. Nodes are origin + i * ex + j * ey; the centre of cell (i, j)
// is origin + (i + 0.5) * ex + (j + 0.5) * ey.
function diamondGrid(width, height, distance, angleDeg) {
  const a = (angleDeg * Math.PI) / 180;
  const h = a / 2;
  const side = distance / Math.sin(a);
  const ex = { x: side * Math.sin(h), y: -side * Math.cos(h) };
  const ey = { x: side * Math.sin(h), y: side * Math.cos(h) };
  const origin = {
    x: width / 2 - (ex.x + ey.x) / 2,
    y: height / 2 - (ex.y + ey.y) / 2,
  };
  return { ex, ey, origin };
}

// Extent of a canvas-space box in grid coordinates (i along ex, j along
// ey), for a diamondGrid() result.
function diamondRange({ ex, ey, origin }, { left, top, right, bottom }) {
  const det = ex.x * ey.y - ex.y * ey.x;
  const is = [], js = [];
  for (const [x, y] of [[left, top], [right, top], [left, bottom], [right, bottom]]) {
    const dx = x - origin.x, dy = y - origin.y;
    is.push((dx * ey.y - dy * ey.x) / det);
    js.push((ex.x * dy - ex.y * dx) / det);
  }
  return {
    iMin: Math.min(...is), iMax: Math.max(...is),
    jMin: Math.min(...js), jMax: Math.max(...js),
  };
}

// Cells [i, j] touching a canvas-space box: inside its grid range, and
// the cell's own bounding box overlaps it (together an exact test).
function diamondCellsInBox(grid, box) {
  const { ex, ey, origin } = grid;
  const { iMin, iMax, jMin, jMax } = diamondRange(grid, box);
  const cells = [];
  for (let i = Math.floor(iMin); i <= iMax; i++) {
    for (let j = Math.floor(jMin); j <= jMax; j++) {
      // Left corner; the cell spans ex + ey to the right, ex up, ey down.
      const x = origin.x + i * ex.x + j * ey.x;
      const y = origin.y + i * ex.y + j * ey.y;
      if (x > box.right || x + ex.x + ey.x < box.left) continue;
      if (y + ex.y > box.bottom || y + ey.y < box.top) continue;
      cells.push([i, j]);
    }
  }
  return cells;
}

// Cell shift: every cell's content moves by sx * ex + sy * ey (sx, sy in
// 0..1) and wraps around inside the cell, which splits the cell into up
// to 4 zones. Pure; the zones are the same for all cells. Returns
// [{ u0, u1, v0, v1, su, sv, dx, dy }]: the zone's range in cell
// coordinates and the offset its content is moved by, in cell coordinates
// (su, sv) and in canvas px (dx, dy). Zero-size zones are
// left out, so 0% / 100% on both axes gives one full zone with no offset.
function diamondZones(sx, sy, { ex, ey }) {
  const split = (s) => [
    { from: s, to: 1, shift: s },
    { from: 0, to: s, shift: s - 1 },
  ].filter((z) => z.to > z.from);
  const zones = [];
  for (const u of split(sx)) {
    for (const v of split(sy)) {
      zones.push({
        u0: u.from, u1: u.to, v0: v.from, v1: v.to,
        su: u.shift, sv: v.shift,
        dx: u.shift * ex.x + v.shift * ey.x,
        dy: u.shift * ex.y + v.shift * ey.y,
      });
    }
  }
  return zones;
}

// Clip an infinite line to a set of polygons and return the spans
// that fall INSIDE the filled region, using the non-zero winding
// rule (so glyph counters / holes are correctly excluded).
//
// The line passes through (ox, oy) with unit direction (dx, dy);
// (nx, ny) is the unit normal. Returns an array of [u0, u1] pairs,
// where u is the signed distance along (dx, dy) from (ox, oy).
function clipLineToPolygons(ox, oy, dx, dy, nx, ny, polys) {
  const cr = [];
  for (const poly of polys) {
    const m = poly.length;
    for (let i = 0; i < m; i++) {
      const A = poly[i];
      const B = poly[(i + 1) % m];
      const va = (A.x - ox) * nx + (A.y - oy) * ny;
      const vb = (B.x - ox) * nx + (B.y - oy) * ny;
      // Half-open crossing test avoids double-counting shared vertices.
      let dir = 0;
      if (va <= 0 && vb > 0) dir = 1;
      else if (va > 0 && vb <= 0) dir = -1;
      else continue;
      const t = va / (va - vb);
      const ix = A.x + t * (B.x - A.x);
      const iy = A.y + t * (B.y - A.y);
      const u = (ix - ox) * dx + (iy - oy) * dy;
      cr.push({ u, dir });
    }
  }
  if (cr.length < 2) return [];
  cr.sort((p, q) => p.u - q.u);

  const spans = [];
  let wind = 0;
  for (let i = 0; i < cr.length - 1; i++) {
    wind += cr[i].dir;
    if (wind !== 0) spans.push([cr[i].u, cr[i + 1].u]);
  }
  // Merge touching spans so a single stroke stays one rectangle.
  const merged = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s[0] - last[1] < 1e-6) last[1] = s[1];
    else merged.push([s[0], s[1]]);
  }
  return merged;
}

// =========================================================
// Text layout
// =========================================================

// Rendered width of `str` in canvas px at `size`, from the font's own
// glyph metrics. Used for the per-line alignment offset (center/right),
// so the offset matches the glyphs fontkit actually draws.
function widthPx(str, size) {
  if (!str) return 0;
  const upm = fontInstance.unitsPerEm || font.unitsPerEm;
  return (fontInstance.layout(str).advanceWidth * size) / upm;
}

// ---- Line breaking: the browser is the single source of truth ----
//
// The caret lives in the transparent #text-input textarea, which the
// BROWSER wraps using the Unicode line-breaking rules: besides spaces
// they allow breaks after '-', around '/', '\' and other punctuation,
// and Chrome, Firefox and Safari apply them slightly differently. Any
// wrapper re-implemented in JS (the old one broke only at spaces) breaks
// lines at different places than the textarea, the remaining text shifts,
// and the caret drifts away from the drawn glyphs.
//
// So instead of wrapping on its own, the canvas asks the browser where it
// would break the text: a hidden mirror element is styled to wrap exactly
// like the textarea, the text is put in it, and the visual lines are read
// back from the layout. Canvas and caret then always agree on the lines,
// in every browser, by construction.

// Properties copied from the textarea's COMPUTED style, so future CSS
// changes and the browser's own textarea defaults are picked up
// automatically. font-size and font-variation-settings are deliberately
// NOT copied — see layoutLinesAtSize().
const MIRROR_COPIED_PROPS = [
  'font-family', 'font-weight', 'font-style', 'font-stretch',
  'font-kerning', 'font-feature-settings', 'font-variant',
  'letter-spacing', 'word-spacing', 'text-transform', 'text-rendering',
  'white-space', 'word-break', 'overflow-wrap', 'line-break', 'hyphens',
  'tab-size',
];
// Fixed mirror line height, as a multiple of the font size. It never
// affects where lines break; it only keeps line tops well apart.
const MIRROR_LINE_HEIGHT = 1.5;

// One mirror element + Text node, created on first use and reused.
let lineMirror = null;
let lineMirrorText = null;
function getLineMirror() {
  if (!lineMirror) {
    lineMirror = document.createElement('div');
    lineMirror.setAttribute('aria-hidden', 'true');
    lineMirror.style.cssText =
      'position: absolute; left: -99999px; top: 0; visibility: hidden;' +
      ' pointer-events: none; padding: 0; border: 0; margin: 0;' +
      ' box-sizing: content-box; height: auto;';
    lineMirrorText = document.createTextNode('');
    lineMirror.appendChild(lineMirrorText);
    document.body.appendChild(lineMirror);
  }
  return lineMirror;
}

// Split `text` into visual lines at an EXPLICIT font size, exactly where
// the textarea would break it (see above). Returns one string per visual
// line; explicit '\n' starts a new paragraph (an empty one -> ''), and the
// spaces hanging at a soft break are dropped so the canvas alignment
// offsets match the textarea. Line height does NOT affect wrapping — only
// the vertical block height, which callers compute separately.
//
// The font size comes from the `size` argument and the variation from
// `state.axes` at call time (not from the textarea), because the fit
// checks probe sizes / axis values the textarea doesn't have yet.
function layoutLinesAtSize(text, size) {
  const margin = getCanvasPadding();
  const availW = p5Instance.width - 2 * margin;

  const mirror = getLineMirror();
  const cs = getComputedStyle(textInput);
  for (const prop of MIRROR_COPIED_PROPS) {
    mirror.style.setProperty(prop, cs.getPropertyValue(prop));
  }
  mirror.style.width = availW + 'px';
  mirror.style.fontSize = size + 'px';
  mirror.style.lineHeight = String(MIRROR_LINE_HEIGHT);
  // Same format as applyVariationCSS().
  mirror.style.fontVariationSettings = Object.entries(state.axes)
    .map(([t, v]) => `"${t}" ${v}`).join(', ');

  const range = document.createRange();
  const halfLine = (size * MIRROR_LINE_HEIGHT) / 2;
  const out = [];

  for (const para of text.split('\n')) {
    if (para.length === 0) { out.push(''); continue; }
    lineMirrorText.data = para;

    // UTF-16 start offset of every code point (plus the end), so a
    // surrogate pair (emoji etc.) is always measured — and split — whole.
    const starts = [];
    for (let i = 0; i < para.length; ) {
      starts.push(i);
      const c = para.charCodeAt(i);
      i += (c >= 0xd800 && c <= 0xdbff && i + 1 < para.length) ? 2 : 1;
    }
    const n = starts.length;
    starts.push(para.length);

    // Top of the line box holding code point k.
    const topAt = (k) => {
      range.setStart(lineMirrorText, starts[k]);
      range.setEnd(lineMirrorText, starts[k + 1]);
      const rects = range.getClientRects();
      return rects.length ? rects[0].top : range.getBoundingClientRect().top;
    };

    // Line tops are non-decreasing with the index, so the end of each
    // line is binary-searched: O(lines x log n) rect lookups.
    let k = 0;
    while (k < n) {
      const top0 = topAt(k);
      let lo = k, hi = n - 1;          // invariant: lo is on this line
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (Math.abs(topAt(mid) - top0) < halfLine) lo = mid;
        else hi = mid - 1;
      }
      let line = para.slice(starts[k], starts[lo + 1]);
      // Spaces at a soft break hang at the end of the line in pre-wrap;
      // drop them (never on the paragraph's last line, never leading).
      if (lo + 1 < n) line = line.replace(/ +$/, '');
      out.push(line);
      k = lo + 1;
    }
  }
  lineMirrorText.data = '';
  return out;
}

// Current-state wrapper: wraps at the current font size and reports the
// line height + total block height for the current lineHeightPct.
function layoutLines(text) {
  const lines = layoutLinesAtSize(text, state.fontSize);
  const lineHeight = state.fontSize * (state.lineHeightPct / 100);
  return { lines, lineHeight, height: lines.length * lineHeight };
}

// Does `textInput.value` fit vertically at the given size AND line
// height? Wrapping depends on size only; line height scales the block
// height. Same maxH (canvas height - 2*margin) as the typing overflow
// rule, so both sliders stay consistent with typing behavior.
function textFits(size, lhPct) {
  const margin = getCanvasPadding();
  const lines = layoutLinesAtSize(textInput.value, size);
  const blockH = lines.length * size * (lhPct / 100);
  return blockH <= (p5Instance.height - 2 * margin);
}

// True if `text` fits vertically at the current font size + line
// height. Wrapping depends on size only; line height scales the block
// height. Same threshold (canvas height - 2*margin) as the slider clamps.
function fitsVertically(text) {
  const margin = getCanvasPadding();
  const lines = layoutLinesAtSize(text, state.fontSize);
  const blockH = lines.length * state.fontSize * (state.lineHeightPct / 100);
  return blockH <= (p5Instance.height - 2 * margin);
}

// Does the whole text fit the canvas at `size`, in height AND width?
// Lines wrap to the canvas width, so only a line holding a single
// character (nothing left to break) can still be too wide.
function textFitsCanvas(size) {
  if (!textFits(size, state.lineHeightPct)) return false;
  const availW = p5Instance.width - 2 * getCanvasPadding();
  return layoutLinesAtSize(textInput.value, size)
    .every((line) => [...line].length > 1 || widthPx(line, size) <= availW);
}

// The canvas may have become smaller: keep the text whole and, if it no
// longer fits, lower the font size to the largest one that does. Never
// grows the size and never edits the text. May go below the slider's
// usual minimum (see syncFontSizeMin). Doesn't rebuild the pattern.
function shrinkFontToFit() {
  if (!fontInstance || !textInput.value) return;
  // No room inside the padding at all: no size fits, so change nothing.
  const margin = getCanvasPadding();
  if (Math.min(p5Instance.width, p5Instance.height) <= 2 * margin) return;
  if (textFitsCanvas(state.fontSize)) return;

  let lo = 1, hi = state.fontSize - 1, best = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (textFitsCanvas(mid)) { best = mid; lo = mid + 1; }
    else { hi = mid - 1; }
  }
  if (best === null) return;
  state.fontSize = best;
  syncFontSizeMin();
  syncFontSizeUI();
}

// Longest prefix of `text` that fits vertically, or '' if not even one
// character does.
//
// Block height is non-decreasing in prefix length (adding characters can
// only extend the last line or wrap a new one), so the fits/overflows
// boundary is monotonic and can be BINARY-SEARCHED rather than scanned.
// That matters because every probe is a full re-layout, and each layout
// shapes every word with fontkit: a linear scan cost O(n) layouts over an
// O(n) string, so pasting a few thousand characters froze the tab for
// seconds. This costs O(log n) layouts for the same answer — the previous
// word-then-character walk also converged on the longest fitting prefix,
// just the slow way.
function truncateToFit(text) {
  if (fitsVertically(text)) return text;

  let lo = 0;                 // fits — or the '' fallback if nothing does
  let hi = text.length - 1;   // the full string is known NOT to fit
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fitsVertically(text.slice(0, mid))) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

// =========================================================
// Pattern construction
// =========================================================

// Rebuild the pattern from the current text, font, size, axes and
// pattern sliders: Line mode -> glyph-clipped line rectangles in
// currentLines (drawn each frame); Circle mode -> currentDots from
// FreeType glyph bitmaps (pre-rendered into dotsLayer); Diamond mode ->
// the solid text outline in diamondTextPath (cut into pieces by Go to
// physics). Go to physics turns each of them into bodies.
function rebuildPattern() {
  // Circle mode: make sure FreeType and the face are (being) prepared,
  // so the cache key below sees whether the face is ready.
  if (state.mode === 'circle') ensureFreeType();
  updateCircleError();
  clearDiamondCutError();
  // Circle mode is cached: skip the whole rebuild (glyph bitmaps -> dots)
  // when none of its inputs changed since the last one.
  const key = state.mode === 'circle' && fontInstance ? circleCacheKey() : null;
  if (key !== null && key === circleBuiltKey && fontInstance === circleBuiltInst) return;

  currentLines = [];
  currentDots = [];
  hintedGlyphBoxes = [];
  diamondTextPath = null;
  diamondTextBox = null;
  diamondGlyphs = [];
  circleBuiltKey = null;
  circleBuiltInst = null;
  if (!fontInstance) { renderDotsLayer(); return; }
  if (key !== null) {
    // Mark as built up front so every exit below (including "no ink")
    // is cached too; the dots layer is repainted on all of them.
    circleBuiltKey = key;
    circleBuiltInst = fontInstance;
    try { buildPattern(); } finally { renderDotsLayer(); }
    return;
  }
  buildPattern();
  if (state.mode === 'diamond') syncExpandBtn(); // enabled only when there is ink
}

// Everything the circle pattern depends on, except the font instance
// (compared by identity: it's replaced on font load and axis changes).
// Colours are deliberately NOT part of it: renderDotsLayer paints with
// the current colour. The ppem and whether the FreeType face is ready
// are: a build made while FreeType was still loading (empty) must not be
// reused once it's ready.
function circleCacheKey() {
  return JSON.stringify([
    textInput.value, state.fontSize, state.lineHeightPct, state.align,
    state.diameter, state.circleGap, p5Instance.width, p5Instance.height,
    circlePpem(), !!ftFace,
  ]);
}

// Circle mode: one dot = one pixel of a glyph bitmap at this ppem.
function circlePpem() {
  return Math.max(1, Math.round(state.fontSize / (state.diameter + state.circleGap)));
}

// The actual build behind rebuildPattern (state already cleared).
function buildPattern() {

  // Line mode: glyph outlines -> polygons -> clipped stripes.
  // Circle mode works on the global grid (origin at canvas 0,0; step =
  // diameter + gap): each baseline snaps to a grid row, and each glyph is
  // FreeType's autohinted 1-bit bitmap at ppem = round(fontSize / step),
  // one set pixel = one dot (addLineHintedCells).
  // Diamond mode: glyph outlines -> one Path2D with native curves.
  // Line breaking and alignment are the same in every mode, so the
  // textarea caret matches.
  const circle = state.mode === 'circle';
  const diamond = state.mode === 'diamond';
  if (circle && !ftFace) return; // FreeType loading (or failed): empty canvas
  const step = state.diameter + state.circleGap;

  const margin = getCanvasPadding();
  const { lines, lineHeight } = layoutLines(textInput.value);
  const upm = fontInstance.unitsPerEm || font.unitsPerEm;
  const scale = state.fontSize / upm;
  const firstBaseline = margin + fontInstance.ascent * scale;

  // Each line's X origin is offset by its rendered width vs the available
  // width so the block aligns left / center / right. widthPx() is the
  // same measurement the wrap logic uses, so the end of a right-aligned
  // line lands exactly on the right margin.
  const availW = p5Instance.width - 2 * margin;
  const polys = []; // line mode: every (variation-applied) glyph contour
  const cells = new Set(); // circle mode: occupied cells "col,row" (union of glyph bitmaps)
  const ppem = circlePpem();
  // What to do with each glyph outline (line and diamond mode).
  const addGlyph = diamond
    ? (path, tf, id) => {
        diamondTextPath ??= new Path2D();
        diamondTextBox ??= { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
        addGlyphToPath2D(path, tf, diamondTextPath, diamondTextBox);
        diamondGlyphs.push({ id, path, ...tf(0, 0) });
      }
    : (path, tf) => pushGlyphPolygons(path, tf, polys);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    const baselineY = firstBaseline + i * lineHeight;
    const lineW = widthPx(lines[i], state.fontSize);
    let originX = margin; // left (default)
    if (state.align === 'center') originX = margin + (availW - lineW) / 2;
    else if (state.align === 'right') originX = margin + (availW - lineW);
    if (originX < margin) originX = margin; // never offset left of the margin
    if (circle) {
      addLineHintedCells(lines[i], originX, Math.round(baselineY / step), scale, step, ppem, cells);
    } else {
      addLineOutlines(lines[i], originX, baselineY, scale, addGlyph);
    }
  }
  if (circle) { dotsFromCells(cells, step); return; }
  if (!polys.length) return; // always the case in Diamond mode
  currentLines = linesFromPolygons(polys);
}

// Circle mode: each glyph is FreeType's autohinted 1-bit
// bitmap at `ppem` (one pixel = one grid cell), placed the way bitmap
// screens space text, re-synced at every word:
//  - word start (first glyph of the line, or after whitespace): origin
//    column = fontkit's exact pen x snapped to the nearest grid line;
//  - inside a word: origin column = previous origin column + previous
//    glyph's hinted advance (whole cells) + the pair's fontkit kerning
//    (GPOS/kern, in cells, rounded), corrected with FreeType's
//    lsb/rsb deltas (prev.rsbDelta - cur.lsbDelta > 32 -> -1 cell,
//    < -31 -> +1 cell).
// So spacing inside a word follows the hinted metrics, and the
// accumulated rounding error goes into the spaces. Whitespace draws
// nothing. Line layout, alignment and baselines are untouched: the line
// still starts at fontkit's pen position, and the baseline is grid row
// `baselineRow`. Set bit (c, r) -> cell (originCol + left + c,
// baselineRow - top + r); cells collect in `cells` (a Set, so
// overlapping bitmaps union).
function addLineHintedCells(text, originX, baselineRow, scale, step, ppem, cells) {
  const run = fontInstance.layout(text);
  const toCells = (fu) => Math.round((fu * scale) / step); // font units -> whole cells
  let penX = 0;
  let prev = null; // { col, bm, kern } of the previous glyph inside the current word
  for (let i = 0; i < run.glyphs.length; i++) {
    const glyph = run.glyphs[i];
    const pos = run.positions[i];
    const exactX = originX + penX * scale; // fontkit pen, canvas px
    penX += pos.xAdvance;
    const bm = getHintedGlyph(glyph.id, ppem);
    if (isWhitespaceGlyph(glyph) || !bm) { prev = null; continue; } // next glyph re-syncs

    let col;
    if (!prev) {
      col = Math.round(exactX / step);
    } else {
      col = prev.col + prev.bm.advance + toCells(prev.kern);
      const d = prev.bm.rsbDelta - bm.lsbDelta;
      if (d > 32) col -= 1;
      else if (d < -31) col += 1;
    }
    // Kerning of the (this, next) pair: the GPOS/kern part of fontkit's
    // advance (positioned advance minus the glyph's own advance).
    prev = { col, bm, kern: pos.xAdvance - glyph.advanceWidth };

    if (!bm.width || !bm.rows) continue;
    // x/yOffset (mark positioning, font units) rounded to whole cells.
    const col0 = col + toCells(pos.xOffset) + bm.left;
    const row0 = baselineRow - toCells(pos.yOffset) - bm.top;
    let any = false;
    for (let r = 0; r < bm.rows; r++) {
      const rowBytes = r * bm.pitch;
      for (let c = 0; c < bm.width; c++) {
        // Packed 1-bit rows, MSB first: a bit test is the point here.
        // noinspection JSBitwiseOperatorUsage
        if (bm.bits[rowBytes + (c >> 3)] & (0x80 >> (c & 7))) { cells.add(`${col0 + c},${row0 + r}`); any = true; }
      }
    }
    if (any && DEBUG_GRID) {
      hintedGlyphBoxes.push({ left: col0 * step, top: row0 * step, right: (col0 + bm.width) * step, bottom: (row0 + bm.rows) * step });
    }
  }
}

// True for glyphs that stand for whitespace only (space, tab, NBSP, …):
// they end a word in addLineHintedCells.
function isWhitespaceGlyph(glyph) {
  const cps = glyph.codePoints;
  return !!(cps && cps.length && cps.every((cp) => /\s/u.test(String.fromCodePoint(cp))));
}

// Occupied cells -> currentDots (cell centres), skipping cells whose
// centre is off the canvas.
function dotsFromCells(cells, step) {
  const w = p5Instance.width, h = p5Instance.height;
  const r = state.diameter / 2;
  for (const key of cells) {
    const comma = key.indexOf(',');
    const x = (Number(key.slice(0, comma)) + 0.5) * step;
    const y = (Number(key.slice(comma + 1)) + 0.5) * step;
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    currentDots.push({ x, y, r });
  }
}

// An empty offscreen p5.Graphics matching the main canvas's size and
// pixelDensity: `layer` itself, resized if needed, or a new one if null.
function clearedLayer(layer) {
  const p = p5Instance, w = p.width, h = p.height, pd = p.pixelDensity();
  if (!layer) {
    layer = p.createGraphics(w, h);
    layer.pixelDensity(pd);
    layer.elt.style.display = 'none'; // offscreen only (never shown)
  } else if (layer.width !== w || layer.height !== h || layer.pixelDensity() !== pd) {
    layer.pixelDensity(pd);
    layer.resizeCanvas(w, h);
  }
  layer.clear();
  return layer;
}

// ---- Circle-mode dots layer ----
// currentDots pre-rendered into an offscreen p5.Graphics (same size and
// pixelDensity as the main canvas), so a frame is one drawImage instead of
// thousands of p.circle calls. Repainted only after a rebuild or a text
// colour change.
let dotsLayer = null;
function renderDotsLayer() {
  if (!p5Instance) return;
  const g = dotsLayer = clearedLayer(dotsLayer);
  if (!currentDots.length) return;
  g.noStroke();
  g.fill(state.textColor);
  for (const d of currentDots) g.circle(d.x, d.y, d.r * 2);
}

// Debug overlay (DEBUG_GRID): frames per second (smoothed) and the
// number of physics bodies, in the canvas's top-right corner.
let perfLast = 0, perfFps = 0;
function drawPerfOverlay(p, bodyCount) {
  const now = performance.now();
  if (perfLast) {
    const fps = 1000 / Math.max(1, now - perfLast);
    perfFps = perfFps ? perfFps * 0.9 + fps * 0.1 : fps;
  }
  perfLast = now;
  const ctx = p.drawingContext;
  const text = `${perfFps.toFixed(0)} fps · ${bodyCount} bodies`;
  ctx.save();
  ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
  const w = ctx.measureText(text).width + 12;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
  ctx.fillRect(p.width - w - 8, 8, w, 20);
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, p.width - w - 2, 18);
  ctx.restore();
}

// Debug overlay (DEBUG_GRID): the grid lines through the nodes
// (k * step), a dot at every cell centre ((k + 0.5) * step) and a faint
// frame around each glyph's bitmap. Drawn with the native context in
// CSS px.
function drawCircleDebug(p) {
  const ctx = p.drawingContext;
  const w = p.width, h = p.height;
  const step = state.diameter + state.circleGap;
  ctx.save();
  ctx.beginPath();
  for (let x = 0; x <= w; x += step) { ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, h); }
  for (let y = 0; y <= h; y += step) { ctx.moveTo(0, y + 0.5); ctx.lineTo(w, y + 0.5); }
  ctx.strokeStyle = 'rgba(20, 139, 253, 0.25)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = 'rgba(230, 40, 40, 0.7)';
  for (let y = step / 2; y < h; y += step) {
    for (let x = step / 2; x < w; x += step) ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
  }
  // Each glyph's bitmap frame (all four edges on grid lines).
  ctx.strokeStyle = 'rgba(0, 160, 80, 0.25)';
  for (const b of hintedGlyphBoxes) {
    ctx.strokeRect(b.left, b.top, b.right - b.left, b.bottom - b.top);
  }
  ctx.restore();
}

// ---- Diamond-mode text layer ----
// The text with every grid cell's content shifted, pre-rendered offscreen
// like the dots layer. Checked once per frame and repainted only when one
// of its inputs changed, so several slider events within one frame cost
// one repaint.
let diamondLayer = null;
let diamondLayerPath = null; // the diamondTextPath it was painted from
let diamondLayerKey = '';    // ...and every other input
function drawDiamondText(p) {
  if (!diamondTextPath) return;
  const key = [diamondGeometryKey(), state.textColor, p.pixelDensity()].join('|');
  if (diamondLayerPath !== diamondTextPath || diamondLayerKey !== key) {
    diamondLayer = clearedLayer(diamondLayer);
    paintDiamondText(diamondLayer.drawingContext, p.width, p.height);
    diamondLayerPath = diamondTextPath;
    diamondLayerKey = key;
  }
  p.drawingContext.drawImage(diamondLayer.elt, 0, 0, p.width, p.height);
}

// Everything the shifted cells depend on besides the text itself.
function diamondGeometryKey() {
  return [
    state.diamondDistance, state.diamondAngle, state.diamondShiftX, state.diamondShiftY,
    p5Instance.width, p5Instance.height,
  ].join('|');
}

// One pass per zone: clip to that zone in all cells at once, then fill the
// whole text once, moved by the zone's offset.
function paintDiamondText(ctx, w, h) {
  const grid = diamondGrid(w, h, state.diamondDistance, state.diamondAngle);
  const { ex, ey, origin } = grid;
  const zones = diamondZones(state.diamondShiftX / 100, state.diamondShiftY / 100, grid);
  ctx.save();
  ctx.fillStyle = state.textColor;
  if (zones.length === 1) { // unshifted: the plain text
    ctx.fill(diamondTextPath, 'nonzero');
    ctx.restore();
    return;
  }
  const cells = diamondCellsInBox(grid, diamondTextBox);
  // The overlap in cell coordinates: opposite sides are `distance` apart.
  const e = DIAMOND_SEAM_OVERLAP / state.diamondDistance;
  for (const { u0, u1, v0, v1, dx, dy } of zones) {
    // Same corner order (winding) for every cell, so under the nonzero
    // rule overlapping parallelograms stay filled.
    const corners = [[u0 - e, v0 - e], [u1 + e, v0 - e], [u1 + e, v1 + e], [u0 - e, v1 + e]]
      .map(([u, v]) => [origin.x + u * ex.x + v * ey.x, origin.y + u * ex.y + v * ey.y]);
    const clip = new Path2D();
    for (const [i, j] of cells) {
      const cx = i * ex.x + j * ey.x, cy = i * ex.y + j * ey.y;
      clip.moveTo(corners[0][0] + cx, corners[0][1] + cy);
      for (let k = 1; k < 4; k++) clip.lineTo(corners[k][0] + cx, corners[k][1] + cy);
      clip.closePath();
    }
    ctx.save();
    ctx.clip(clip, 'nonzero');
    ctx.translate(dx, dy);
    ctx.fill(diamondTextPath, 'nonzero');
    ctx.restore();
  }
  ctx.restore();
}

// Diamond mode: the grid over the whole canvas, in the brush ring's colour and
// opacity but thinner.
// A visual guide only. Computed from the live canvas size and sliders on
// every frame, so it needs no rebuild.
function drawDiamondGrid(p) {
  const w = p.width, h = p.height;
  const grid = diamondGrid(w, h, state.diamondDistance, state.diamondAngle);
  const { ex, ey, origin } = grid;
  const { iMin, iMax, jMin, jMax } = diamondRange(grid, { left: 0, top: 0, right: w, bottom: h });

  const ctx = p.drawingContext;
  const node = (i, j) => [origin.x + i * ex.x + j * ey.x, origin.y + i * ex.y + j * ey.y];
  ctx.save();
  ctx.beginPath();
  for (let i = Math.ceil(iMin); i <= iMax; i++) { ctx.moveTo(...node(i, jMin)); ctx.lineTo(...node(i, jMax)); }
  for (let j = Math.ceil(jMin); j <= jMax; j++) { ctx.moveTo(...node(iMin, j)); ctx.lineTo(...node(iMax, j)); }
  ctx.globalAlpha = GUIDE_ALPHA;
  ctx.strokeStyle = state.textColor;
  ctx.lineWidth = DIAMOND_GRID_LINE_WIDTH;
  ctx.stroke();
  ctx.restore();
}

// Shape one line with fontkit and call addGlyph(path, tf, id) for every glyph
// that has an outline. Glyph paths are in font units, y-up; `tf` maps
// them to canvas px (scale by `scale`, flip y about the baseline).
function addLineOutlines(text, originX, baselineY, scale, addGlyph) {
  const run = fontInstance.layout(text);
  let penX = 0;
  for (let i = 0; i < run.glyphs.length; i++) {
    const glyph = run.glyphs[i];
    const pos = run.positions[i];
    const gx = penX + pos.xOffset;
    const gy = pos.yOffset;
    const tf = (x, y) => ({
      x: originX + (gx + x) * scale,
      y: baselineY - (gy + y) * scale,
    });
    if (glyph.path && glyph.path.commands.length) {
      addGlyph(glyph.path, tf, glyph.id);
    }
    penX += pos.xAdvance;
  }
}

// Intersect the parallel-line pattern with the glyph polygons and
// return one rectangle per visible span: [{x,y,w,h,angle}] where
// x/y is the segment CENTER, w = length, h = thickness, angle in
// radians. Lines run along d = (cos a, sin a) and are stacked along
// the normal n = (-sin a, cos a), spaced (thickness + gap) apart,
// anchored to a fixed grid through the origin so the stripes stay
// stable while editing.
function linesFromPolygons(polys) {
  const rects = [];
  const t = state.thickness;
  const step = t + state.gap;
  const a = (state.angle * Math.PI) / 180;

  const dx = Math.cos(a), dy = Math.sin(a);
  const nx = -Math.sin(a), ny = Math.cos(a);

  // Range of perpendicular offsets that cover the glyph bbox.
  let sMin = Infinity, sMax = -Infinity;
  for (const poly of polys) {
    for (const v of poly) {
      const s = v.x * nx + v.y * ny;
      if (s < sMin) sMin = s;
      if (s > sMax) sMax = s;
    }
  }

  const kStart = Math.ceil(sMin / step);
  const kEnd = Math.floor(sMax / step);
  for (let k = kStart; k <= kEnd; k++) {
    const s = k * step;
    const ox = s * nx;
    const oy = s * ny;
    const spans = clipLineToPolygons(ox, oy, dx, dy, nx, ny, polys);
    for (const [u0, u1] of spans) {
      const len = u1 - u0;
      if (len <= 0) continue;
      const um = (u0 + u1) / 2;
      rects.push({
        x: ox + um * dx,
        y: oy + um * dy,
        w: len,
        h: t,
        angle: a,
      });
    }
  }
  return rects;
}

// Drives the physics step + mouse interaction. Set true the moment
// Expand finishes wiring the bodies; the engine is stepped once per
// rendered frame from draw() (no runner/timer).
let physicsActive = false;

// Undo/redo history for cursor interactions. One action = one drag
// (mousePressed -> mouseReleased). pendingSnapshot holds the state
// captured at press, committed to undoStack on release.
const undoStack = [];
const redoStack = [];
const HISTORY_LIMIT = 50;
let pendingSnapshot = null;

// =========================================================
// p5 sketch (instance mode so it cohabits with ES modules).
// =========================================================
const sketch = (p) => {
  let host;
  let pointerOverCanvas = false; // brush ring visibility

  p.setup = () => {
    host = document.getElementById('canvas-host');
    const c = p.createCanvas(host.clientWidth, host.clientHeight);
    c.parent(host);
    // Track hover for the brush ring (p.mouseX keeps its last value
    // after the pointer leaves, so it can't tell us this by itself).
    c.elt.addEventListener('pointerenter', () => { pointerOverCanvas = true; });
    c.elt.addEventListener('pointerleave', () => { pointerOverCanvas = false; });
    p.rectMode(p.CENTER);
    p.noStroke();
  };

  p.windowResized = () => {
    p.resizeCanvas(host.clientWidth, host.clientHeight);
    // Available width/height changed: re-fit and rebuild. In Step 2 the
    // text isn't on screen; returnToStep1() re-fits it instead.
    if (font && !state.expanded) {
      shrinkFontToFit();
      rebuildPattern();
    }
  };

  p.draw = () => {
    // Step the simulation once per frame, before drawing.
    if (physicsActive) updatePhysics();

    p.background(state.bgColor);

    if (!font) {
      // No font yet: the empty-state caption/button/hint live in the
      // HTML overlay, so the canvas just shows its plain background.
      return;
    }

    let bodyCount = 0;
    if (state.mode === 'circle') {
      if (physicsActive) {
        // Live circle bodies: one path, one fill (thousands of bodies;
        // a p.circle call each would be far slower).
        const arr = getBodies();
        bodyCount = arr.length;
        const ctx = p.drawingContext;
        ctx.beginPath();
        for (const b of arr) {
          ctx.moveTo(b.x + b.r, b.y);
          ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
        }
        ctx.fillStyle = state.textColor;
        ctx.fill();
      } else {
        // Static dots are pre-rendered (renderDotsLayer); one blit per frame.
        if (dotsLayer) p.drawingContext.drawImage(dotsLayer.elt, 0, 0, p.width, p.height);
        if (DEBUG_GRID) drawCircleDebug(p); // overlay on top of the dots
      }
    } else if (state.mode === 'diamond') {
      if (physicsActive) {
        // One cached Path2D per piece, relative to its body's position.
        const arr = getBodies();
        bodyCount = arr.length;
        const ctx = p.drawingContext;
        ctx.save();
        ctx.fillStyle = state.textColor;
        for (const b of arr) {
          ctx.save();
          ctx.translate(b.x, b.y);
          ctx.rotate(b.angle);
          ctx.fill(b.visual.path, 'nonzero');
          ctx.restore();
        }
        ctx.restore();
      } else {
        drawDiamondText(p);
        if (state.diamondShowGrid) drawDiamondGrid(p); // guide, on top of the text
      }
    } else {
      p.fill(state.textColor);
      p.noStroke();
      const arr = physicsActive ? getBodies() : currentLines;
      if (physicsActive) bodyCount = arr.length;
      for (const r of arr) {
        p.push();
        p.translate(r.x, r.y);
        p.rotate(r.angle);
        p.rect(0, 0, r.w, r.h);
        p.pop();
      }
    }
    if (physicsActive && pointerOverCanvas) drawBrushRing(p);
    if (DEBUG_GRID) drawPerfOverlay(p, bodyCount);
  };

  // Brush ring: thin outline of the push radius centred on the cursor,
  // drawn on top of the bodies (Step 2 only; the system cursor stays).
  function drawBrushRing(p) {
    const ctx = p.drawingContext;
    ctx.save();
    ctx.globalAlpha = GUIDE_ALPHA;
    ctx.strokeStyle = state.textColor;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(p.mouseX, p.mouseY, physicsConfig.brushSize, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  // p5 listens on the window, so mouse events also fire for clicks on
  // the sidebar. Only presses that start ON the canvas count as a drag
  // action — otherwise every sidebar click would push a no-op snapshot
  // onto the undo stack and evict real history.
  const mouseOnCanvas = () =>
    p.mouseX >= 0 && p.mouseY >= 0 &&
    p.mouseX <= p.width && p.mouseY <= p.height;

  // Cursor interaction: force is applied while the mouse button is
  // held and the cursor moves. p5 fires mouseDragged (not mouseMoved)
  // during a held-button drag, with accurate per-event velocity.
  // Gated on pendingSnapshot so force is only applied during a drag
  // that started on the canvas (and is therefore undoable).
  p.mouseDragged = () => {
    if (!physicsActive || !pendingSnapshot) return;
    const vx = p.mouseX - p.pmouseX;
    const vy = p.mouseY - p.pmouseY;
    applyMouseForce(p.mouseX, p.mouseY, vx, vy);
  };

  // Undo/redo drag boundaries: snapshot BEFORE the push at press,
  // commit it to the undo stack at release.
  p.mousePressed = () => {
    if (!physicsActive || !mouseOnCanvas()) return;
    pendingSnapshot = captureState();
  };
  p.mouseReleased = () => {
    if (!physicsActive || !pendingSnapshot) return;
    undoStack.push(pendingSnapshot);
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
    redoStack.length = 0; // a new action invalidates the redo branch
    pendingSnapshot = null;
  };
};

const p5Instance = new p5(sketch);

// =========================================================
// Undo (Cmd/Ctrl+Z) / Redo (Cmd/Ctrl+Shift+Z) for drag actions.
// Matches the physical key via e.code ('KeyZ'), not e.key, so it works
// on non-Latin layouts (e.key is 'я' on Russian) and never throws on
// synthetic keydowns (e.g. autofill) that carry no e.key.
// =========================================================
window.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (!mod || e.code !== 'KeyZ') return;
  if (!physicsActive) return;
  if (e.target?.id === 'font-search') return; // keep the field's own text undo

  if (e.shiftKey) {
    // Redo
    if (redoStack.length === 0) return;
    e.preventDefault();
    const next = redoStack.pop();
    // Save current state so this redo can be undone again.
    undoStack.push(captureState());
    if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
    restoreState(next);
  } else {
    // Undo
    if (undoStack.length === 0) return;
    e.preventDefault();
    const prev = undoStack.pop();
    // Save current state so it can be redone.
    redoStack.push(captureState());
    if (redoStack.length > HISTORY_LIMIT) redoStack.shift();
    restoreState(prev);
  }
});

// Cmd+Shift+.  / Cmd+Shift+,  nudge the font size by ±1px (Figma/Adobe).
// Drives the slider exactly like a manual drag — set its value and
// dispatch 'input' — so the existing handler's overflow clamp, number-
// field sync and slider-fill repaint all apply, with nothing duplicated.
window.addEventListener('keydown', (e) => {
  if (!(e.metaKey && e.shiftKey)) return;
  // The Cmd+Shift combo already disambiguates from plain typing, so the
  // shortcut works while the cursor is in the canvas text field (like
  // Figma/Illustrator). Only skip a hex colour field, where a stray
  // Cmd+Shift shouldn't nudge the slider mid-edit.
  if (document.activeElement?.classList?.contains('hex-input')) return;
  if (fontSizeInput.disabled) return;

  let delta = 0;
  if (e.code === 'Period') delta = 1;
  else if (e.code === 'Comma') delta = -1;
  if (delta === 0) return;

  e.preventDefault(); // stop the browser's own shortcut, if any
  const min = parseInt(fontSizeInput.min, 10);
  const max = parseInt(fontSizeInput.max, 10);
  const next = Math.min(max, Math.max(min, state.fontSize + delta));
  if (next === state.fontSize) return;

  fontSizeInput.value = next;
  fontSizeInput.dispatchEvent(new Event('input', { bubbles: true }));
});

// =========================================================
// Control panel wiring
// =========================================================
const uploadBtn = document.getElementById('upload-btn');
const uploadControl = document.getElementById('upload-control');
const uploadOverlay = document.getElementById('empty-state');
const fontInput = document.getElementById('font-input');
const fontError = document.getElementById('font-error');
const circleError = document.getElementById('circle-error');
const diamondError = document.getElementById('diamond-error');
const diamondErrorDetail = document.getElementById('diamond-error-detail');
const circleErrorDetail = document.getElementById('circle-error-detail');
const axesContainer = document.getElementById('axes-container');
const textInput = document.getElementById('text-input');

const fontSizeInput = document.getElementById('fontSize');
const FONT_SIZE_MIN = Number(fontSizeInput.min); // see syncFontSizeMin()
const lineHeightInput = document.getElementById('lineHeight');
const thicknessInput = document.getElementById('thickness');
const gapInput = document.getElementById('gap');
const angleInput = document.getElementById('angle');
const fontSizeVal = document.getElementById('fontSize-val');
const lineHeightVal = document.getElementById('lineHeight-val');
const thicknessVal = document.getElementById('thickness-val');
const gapVal = document.getElementById('gap-val');
const angleVal = document.getElementById('angle-val');
const circleDiameterInput = document.getElementById('circleDiameter');
const circleGapInput = document.getElementById('circleGap');
const circleDiameterVal = document.getElementById('circleDiameter-val');
const circleGapVal = document.getElementById('circleGap-val');
const diamondDistanceInput = document.getElementById('diamondDistance');
const diamondAngleInput = document.getElementById('diamondAngle');
const diamondDistanceVal = document.getElementById('diamondDistance-val');
const diamondAngleVal = document.getElementById('diamondAngle-val');
const diamondShiftXInput = document.getElementById('diamondShiftX');
const diamondShiftYInput = document.getElementById('diamondShiftY');
const diamondShiftXVal = document.getElementById('diamondShiftX-val');
const diamondShiftYVal = document.getElementById('diamondShiftY-val');
const diamondShowGridInput = document.getElementById('diamondShowGrid');
const modeButtons = document.querySelectorAll('#mode-selector .seg-item');

// Shape params start at the sliders' HTML defaults (single source).
state.thickness = Number(thicknessInput.defaultValue);
state.gap = Number(gapInput.defaultValue);
state.angle = Number(angleInput.defaultValue);
state.diameter = Number(circleDiameterInput.defaultValue);
state.circleGap = Number(circleGapInput.defaultValue);
state.diamondDistance = Number(diamondDistanceInput.defaultValue);
state.diamondAngle = Number(diamondAngleInput.defaultValue);
state.diamondShiftX = Number(diamondShiftXInput.defaultValue);
state.diamondShiftY = Number(diamondShiftYInput.defaultValue);
state.diamondShowGrid = diamondShowGridInput.defaultChecked;

// Seed the size / line-height controls and the caret's CSS metrics from
// TEXT_DEFAULTS, so those numbers live in exactly one place instead of
// being repeated in the markup and the stylesheet. Runs before the
// initial paintRangeFill sweep below, which reads each slider's value.
fontSizeInput.value = String(TEXT_DEFAULTS.fontSize);
fontSizeVal.value = String(TEXT_DEFAULTS.fontSize);
lineHeightInput.value = String(TEXT_DEFAULTS.lineHeightPct);
lineHeightVal.value = String(TEXT_DEFAULTS.lineHeightPct);
textInput.style.fontSize = TEXT_DEFAULTS.fontSize + 'px';
textInput.style.lineHeight = String(TEXT_DEFAULTS.lineHeightPct / 100);

const expandBtn = document.getElementById('expand-btn');
const resetSettingsBtn = document.getElementById('reset-settings-btn');
const exportBtn = document.getElementById('export-btn');
const resetPhysicsBtn = document.getElementById('reset-physics-btn');
const physicsInputs = Object.keys(PHYSICS_DEFAULTS).map((key) =>
  document.getElementById(key)
);

// Accordion step-cards.
const step1Card = document.getElementById('step1');
const step2Card = document.getElementById('step2');
const backToTextBtn = document.getElementById('back-to-text-btn');

// Show exactly one step expanded; the other collapses to its bar.
//   1 -> Step 1 (Set up the font) active, Step 2 inert muted bar.
//   2 -> Step 1 collapsed with the blue "go back" strip, Step 2 active.
function showStep(n) {
  step1Card.classList.toggle('collapsed', n !== 1);
  step2Card.classList.toggle('collapsed', n !== 2);
}

// ---- Tier enable/disable ----------------------------------
// Tier 1 includes the dynamically-created axis sliders.
function tier1Controls() {
  return [
    fontSizeInput, lineHeightInput, thicknessInput, gapInput, angleInput,
    circleDiameterInput, circleGapInput,
    diamondDistanceInput, diamondAngleInput,
    diamondShiftXInput, diamondShiftYInput, diamondShowGridInput,
    resetSettingsBtn, expandBtn,
    ...axesContainer.querySelectorAll('.axis-input'),
    ...document.querySelectorAll('#align-selector .seg-item'),
    ...modeSwitchButtons(),
  ];
}
// The fill-mode switcher is Tier 1, but also stays enabled in Step 2:
// switching there rolls back to Step 1 (see the mode-selector handler).
function modeSwitchButtons() {
  return document.querySelectorAll('#mode-selector .seg-item');
}
function setTier1Enabled(en) {
  tier1Controls().forEach((c) => (c.disabled = !en));
  syncExpandBtn();
  syncNumberDisabled();
}
const PHYSICS_MODES = ['line', 'circle', 'diamond'];
// Go to physics follows Tier 1. In Diamond mode it also needs ink and the
// cutting libraries, and is off while the text is being cut.
function syncExpandBtn() {
  if (!PHYSICS_MODES.includes(state.mode)) expandBtn.disabled = true;
  else if (state.mode === 'diamond') {
    expandBtn.disabled = !font || state.expanded || !diamondTextPath ||
      diamondCutter !== 'ready' || diamondCutting;
  }
}
// Diamond-mode error notice: the libraries didn't load (stays until a
// reload), or the last cut failed.
function updateDiamondError() {
  const loadFailed = diamondCutter === 'failed';
  diamondError.hidden = !loadFailed && !diamondCutFailed;
  if (!diamondError.hidden) {
    diamondErrorDetail.textContent = loadFailed
      ? 'The cutting tools didn’t load. Reload the page to try again. Line and Circle modes still work.'
      : 'This text couldn’t be cut into pieces. Try another font or different grid settings.';
  }
}
// Called by every rebuild (text, font, mode, new attempt) and by the
// Diamond controls, which don't rebuild.
function clearDiamondCutError() {
  if (!diamondCutFailed) return;
  diamondCutFailed = false;
  updateDiamondError();
}
// Load the cutting libraries the first time Diamond mode is used.
function ensureDiamondCutter() {
  if (diamondCutter !== 'idle') return;
  diamondCutter = 'loading';
  loadCutter().then(() => {
    diamondCutter = 'ready';
  }, (err) => {
    console.error('[Diamond] loading the cutting libraries failed', err);
    diamondCutter = 'failed';
    updateDiamondError();
  }).then(syncExpandBtn);
}
function setTier2Enabled(en) {
  physicsInputs.forEach((i) => (i.disabled = !en));
  resetPhysicsBtn.disabled = !en;
  exportBtn.disabled = !en;
  syncNumberDisabled();
}
// Colour controls aren't tier-specific: enabled as soon as a font loads
// and kept enabled across both steps (only the empty state disables them).
function colorControls() {
  return [
    document.getElementById('bg-hex'),
    document.getElementById('text-hex'),
    document.getElementById('bg-swatch'),
    document.getElementById('text-swatch'),
  ];
}
function setColorControlsEnabled(en) {
  colorControls().forEach((c) => { if (c) c.disabled = !en; });
}

// ---- Range slider fill --------------------------------------
// WebKit has no ::progress pseudo, so paint the filled portion with a
// gradient. (Firefox uses ::-moz-range-progress; the gradient is
// harmless there.) Call after any value change, user or programmatic.
function paintRangeFill(el) {
  const min = parseFloat(el.min) || 0;
  const max = parseFloat(el.max) || 100;
  const pct = ((parseFloat(el.value) - min) / (max - min)) * 100;
  el.style.background =
    `linear-gradient(to right, var(--slider-filled) 0%, var(--slider-filled) ${pct}%,` +
    ` var(--slider-track) ${pct}%, var(--slider-track) 100%)`;
}

// Every static range slider paints itself on input; axis sliders wire
// this up as they're created. Initial paint happens on load below.
document.querySelectorAll('input[type="range"]').forEach((el) => {
  el.addEventListener('input', (e) => paintRangeFill(e.target));
  paintRangeFill(el);
});

// ---- Editable number field paired with each slider ----------
// Each slider has a companion <input type="number"> showing/editing its
// value. The SLIDER stays the single source of truth for bounds: min,
// max and step are read from the slider element, so editing those in the
// HTML updates both. Committing the number (blur / Enter) clamps + snaps,
// writes the slider, and dispatches the slider's own 'input' event so ALL
// existing logic runs (rebuild, overflow clamps, fill repaint, physics).
// The slider handler then formats the final (possibly further-clamped)
// value back into the number field.
const numberPairs = [];
function wireNumberInput(numEl, sliderEl) {
  numberPairs.push({ num: numEl, slider: sliderEl });
  const commit = () => {
    const min = parseFloat(sliderEl.min);
    const max = parseFloat(sliderEl.max);
    const step = parseFloat(sliderEl.step) || 1;
    const raw = parseFloat(numEl.value);
    // Reject non-numeric input: revert to the slider's current value.
    if (Number.isNaN(raw)) { numEl.value = sliderEl.value; return; }
    let v = Math.min(max, Math.max(min, raw));           // clamp
    v = min + Math.round((v - min) / step) * step;       // snap to step
    const decimals = (String(step).split('.')[1] || '').length;
    v = Number(v.toFixed(decimals));                     // kill FP fuzz
    sliderEl.value = String(v);
    paintRangeFill(sliderEl);
    // The slider's input handler writes the final value back into numEl.
    sliderEl.dispatchEvent(new Event('input', { bubbles: true }));
  };
  numEl.addEventListener('blur', commit);
  numEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); numEl.blur(); return; }

    // Arrow keys bump the value; Shift makes it a 10x jump (Figma/Adobe).
    // We handle it ourselves (not the native ±step) so it routes through
    // commit() — same clamp/snap/sync/rebuild path as typing then blur.
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const step = parseFloat(sliderEl.step) || 1;
      const dir = e.key === 'ArrowUp' ? 1 : -1;
      const delta = (e.shiftKey ? step * 10 : step) * dir;

      e.preventDefault();
      const current = parseFloat(numEl.value);
      const base = Number.isNaN(current) ? parseFloat(sliderEl.value) : current;
      numEl.value = String(base + delta);
      commit();
    }
  });
}

// Keep each number field's disabled state in lockstep with its slider.
function syncNumberDisabled() {
  numberPairs.forEach(({ num, slider }) => { num.disabled = slider.disabled; });
}

// Wire the static (non-axis) number fields. Axis fields are wired as
// they're built in buildAxisSliders().
wireNumberInput(fontSizeVal, fontSizeInput);
wireNumberInput(lineHeightVal, lineHeightInput);
wireNumberInput(thicknessVal, thicknessInput);
wireNumberInput(gapVal, gapInput);
wireNumberInput(angleVal, angleInput);
wireNumberInput(circleDiameterVal, circleDiameterInput);
wireNumberInput(circleGapVal, circleGapInput);
wireNumberInput(diamondDistanceVal, diamondDistanceInput);
wireNumberInput(diamondAngleVal, diamondAngleInput);
wireNumberInput(diamondShiftXVal, diamondShiftXInput);
wireNumberInput(diamondShiftYVal, diamondShiftYInput);
Object.keys(PHYSICS_DEFAULTS).forEach((key) => {
  wireNumberInput(document.getElementById(`${key}-val`), document.getElementById(key));
});

// =========================================================
// Font upload (Tier 0)
// =========================================================
uploadBtn.addEventListener('click', () => fontInput.click());

// Shared font-loading path for both the file picker and drag-and-drop.
// Resolves true once the font is applied, false if it was rejected (the
// previously loaded font, if any, is left untouched). `label` overrides
// the name shown in the picker (used for Google Fonts picks).
async function loadFontFile(file, { label } = {}) {
  if (!file) return false;
  const name = file.name.toLowerCase();
  if (!name.endsWith('.otf') && !name.endsWith('.ttf')) {
    showFontError();
    return false;
  }
  // Parse first, commit after: if the new file is corrupt, the
  // previously loaded font (if any) stays fully intact — state, UI,
  // @font-face and axis sliders are only touched on success.
  let parsed, bytes;
  try {
    const buf = await file.arrayBuffer();
    bytes = new Uint8Array(buf);
    parsed = fontkit.create(bytes);
    // A font collection (.ttc) resolves to its first face.
    if (typeof parsed.layout !== 'function' && parsed.fonts) {
      parsed = parsed.fonts[0];
    }
    // Probe the paths the commit phase (and every later rebuild)
    // relies on: shaping, metrics, and variation axes. A font that
    // parses but has broken tables throws HERE, while the previously
    // loaded font is still fully intact.
    parsed.layout('x');
    if (parsed.variationAxes && Object.keys(parsed.variationAxes).length) {
      const defaults = {};
      for (const [tag, ax] of Object.entries(parsed.variationAxes)) {
        defaults[tag] = ax.default;
      }
      parsed.getVariation(defaults).layout('x');
    }
  } catch (err) {
    showFontError();
    return false;
  }
  // Unusable metrics (every layout divides by unitsPerEm).
  if (!(parsed.unitsPerEm > 0)) { showFontError(); return false; }

  // If physics is running (we're on Step 2), roll the app back to Step 1
  // before applying the new font — same teardown as "Go back to text
  // settings" — so a font swap never leaves the app mid-physics. Done
  // only after a clean parse, so a corrupt file leaves everything intact.
  returnToStep1();

  // The probe above makes a mid-commit throw very unlikely, but if one
  // still happens, surface the error instead of dying silently with the
  // UI half-updated.
  try {
    font = parsed;
    fontBytes = bytes;
    freetypeFontChanged(); // drop the old FreeType face (+ new one in Circle mode)
    fontError.hidden = true;

    injectFontFace(file);
    // The browser loads the @font-face lazily. Wait until the NEW face is
    // actually loaded, so the first layout (textarea and the line-break
    // mirror) wraps with the real font, not the fallback. Reading
    // offsetHeight first flushes styles so document.fonts already sees
    // the replaced rule. On failure just carry on: the layout falls back
    // gracefully and the next rebuild picks the font up.
    try {
      void document.documentElement.offsetHeight;
      await document.fonts.load(`${state.fontSize}px "UploadedFont"`);
    } catch (err) { /* see above */ }

    // First load: move the picker off the canvas overlay into the left
    // panel (below the logo) and hide the overlay. Idempotent on reload.
    uploadControl.insertBefore(fontPicker, fontInput);
    uploadOverlay.style.display = 'none';
    setFontLabel(label || fontDisplayName(parsed) || file.name);
    if (!label) registerLocalFont(file, parsed, committedLabel);

    buildAxisSliders(parsed);
    updateFontInstance();

    setTier1Enabled(true);
    setColorControlsEnabled(true);
    textInput.hidden = false;
    textInput.style.fontFamily = "'UploadedFont', sans-serif";
    textInput.style.fontSize = state.fontSize + 'px';
    textInput.style.textAlign = state.align; // caret follows the alignment
    applyVariationCSS();
    textInput.focus();
    rebuildPattern();
    return true;
  } catch (err) {
    showFontError();
    return false;
  }
}

fontInput.addEventListener('change', async (e) => {
  cancelPendingPick();
  await loadFontFile(e.target.files[0]);
  // Allow re-uploading the same file later.
  fontInput.value = '';
});

// =========================================================
// Font picker: Google Fonts search + upload
// =========================================================
// The family list is fetched live from the Google Fonts Developer API:
// every family with its category, scripts (subsets), whether it is
// variable, and a direct file URL, in popularity order. Picking a result
// downloads that TTF from fonts.gstatic.com and feeds it through
// loadFontFile() — the same path a manual upload takes — so parsing,
// validation and the axis sliders behave identically for both.
// There is deliberately no offline fallback: when Google can't be
// reached the picker says so and offers "Try again".
const fontPicker = document.getElementById('font-picker');
const fontSearch = document.getElementById('font-search');
const fontDropdown = document.getElementById('font-dropdown');
const fontResults = document.getElementById('font-results');
const fontFilters = document.getElementById('font-filters');
const fontNotice = document.getElementById('font-notice');
const fontNoticeTitle = document.getElementById('font-notice-title');
const fontNoticeDetail = document.getElementById('font-notice-detail');

const FONTS_API_URL = 'https://www.googleapis.com/webfonts/v1/webfonts';
// Browser key for the Web Fonts Developer API. Anyone who opens the page
// can read it, so restrict it in Google Cloud (HTTP referrers + this one
// API only).
const FONTS_API_KEY = 'AIzaSyCeRx3OXm03drGHVpV-0hW-PVqpxLPryz0';
// How long to wait for Google to start answering (the body can take longer).
const REQUEST_TIMEOUT_MS = 20000;
const FONT_PREVIEW_CSS = 'https://fonts.googleapis.com/css2';
// Preview faces are renamed with this prefix so a preview of, say, Inter
// (a few glyphs only) can never override the UI's own Inter.
const FONT_PREVIEW_PREFIX = 'wp-preview ';
const MAX_FONT_RESULTS = 60;
const MAX_SCRIPT_LABELS = 4;

let fontIndex = null;        // { rows } once the API answered
let fontIndexPromise = null;
let committedLabel = '';     // what the field shows when it isn't being edited
let searchQuery = '';
let shownRows = [];          // rows currently rendered as options
let activeIdx = -1;
let isOpen = false;
let justFocused = false;
let pickToken = 0;           // invalidates an in-flight Google download
let failedRow = null;        // the pick the "Try again" button repeats

const normalizeName = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const cssString = (s) => s.replace(/["\\]/g, '\\$&');

// ---- Talking to Google ----------------------------------------------
class GoogleFontsError extends Error {
  constructor(kind, status) {
    super(kind);
    this.kind = kind;        // 'offline' | 'network' | 'http'
    this.status = status;
  }
}
async function fetchGoogle(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { signal: ctrl.signal });
  } catch {
    throw new GoogleFontsError(navigator.onLine === false ? 'offline' : 'network');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new GoogleFontsError('http', res.status);
  return res;
}
// A heading plus a one-line explanation, shared by both error spots.
function describeFontError(err) {
  const upload = 'You can still upload your own font file.';
  if (err?.kind === 'offline') {
    return { title: 'You’re offline', detail: `Reconnect to use Google Fonts. ${upload}` };
  }
  if (err?.kind === 'http') {
    return { title: 'Google Fonts returned an error', detail: `It answered with status ${err.status}. Try again in a moment. ${upload}` };
  }
  return { title: 'Can’t reach Google Fonts', detail: `Check your connection. ${upload}` };
}

// Subsets that name a script. "menu" is only the font-picker preview
// subset, and "*-ext" are extra glyph ranges of a script already listed,
// so a font counts as Cyrillic only when it has the plain cyrillic set.
function scriptsFor(subsets = []) {
  let slugs = [...new Set(subsets)].filter((s) => s !== 'menu' && !s.endsWith('-ext'));
  if (!slugs.length) slugs = [...new Set(subsets.filter((s) => s.endsWith('-ext')).map((s) => s.slice(0, -4)))];
  const rank = (s) => (s === 'latin' ? 0 : s === 'cyrillic' ? 1 : 2);
  slugs.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return slugs.map((slug) => ({
    slug,
    label: slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
  }));
}

function loadFontIndex() {
  if (!fontIndexPromise) {
    const params = new URLSearchParams({
      key: FONTS_API_KEY,
      sort: 'popularity',
      capability: 'VF',            // variable fonts come as one variable file
      fields: 'items(family,category,subsets,axes,files)',
    });
    fontIndexPromise = fetchGoogle(`${FONTS_API_URL}?${params}`)
      .then((res) => res.json())
      .then(({ items }) => {
        const rows = [];
        for (const f of items || []) {
          const files = f.files || {};
          const url = files.regular || Object.values(files)[0];
          if (!url) continue;
          const key = normalizeName(f.family);
          const scripts = scriptsFor(f.subsets);
          rows.push({
            name: f.family,
            key,
            compact: key.replace(/ /g, ''),
            url: url.replace(/^http:/, 'https:'),
            variable: Array.isArray(f.axes) && f.axes.length > 0,
            category: f.category || '',
            scripts,
            scriptSet: new Set(scripts.map((s) => s.slug)),
          });
        }
        if (!rows.length) throw new GoogleFontsError('network');
        return { rows };
      })
      .catch((err) => { fontIndexPromise = null; throw err; });
  }
  return fontIndexPromise;
}

// A query names a script when it is that script's name ("arabic") or,
// from 3 letters on, the start of it ("ara", "chinese" matches all
// three Chinese subsets). Two letters would pull in every Latin font as
// soon as someone types "la".
function matchesScript(row, q) {
  return row.scripts.some(({ slug }) => {
    const name = normalizeName(slug);
    return name === q || (q.length >= 3 && name.startsWith(q));
  });
}

// Rank: exact, prefix, word-prefix, all-words-anywhere, ignoring spaces,
// then fonts that only match by a supported script's name.
// Array.sort is stable, so ties keep Google's popularity order.
function searchFonts(query, rows) {
  const q = normalizeName(query);
  const tokens = q.split(' ');
  const qc = tokens.join('');
  const hits = [];
  for (const row of rows) {
    let score;
    if (row.key === q) score = 0;
    else if (row.compact.startsWith(qc)) score = 1;
    else if (tokens.every((t) => row.key.includes(t))) {
      score = row.key.split(' ').some((w) => w.startsWith(tokens[0])) ? 2 : 3;
    } else if (row.compact.includes(qc)) score = 4;
    else if (matchesScript(row, q)) score = 5;
    else continue;
    hits.push({ row, score });
  }
  // Script-only matches stay in popularity order; shorter names first
  // only makes sense when the name itself matched.
  hits.sort((a, b) => a.score - b.score
    || (a.score < 5 ? a.row.name.length - b.row.name.length : 0));
  return hits.map((h) => h.row);
}

// ---- Fonts uploaded this session ("Local") ----------------------------
// Every file uploaded or dropped is remembered in memory (newest first)
// so it can be picked again without re-uploading. Nothing is persisted:
// a page reload clears the list.
const localFonts = [];
// A script counts as covered when the font has its basic letters.
const SCRIPT_PROBES = [
  ['latin', [0x41, 0x61]], ['cyrillic', [0x410, 0x430]], ['greek', [0x391, 0x3B1]],
  ['armenian', [0x531, 0x561]], ['georgian', [0x10D0]], ['hebrew', [0x5D0]],
  ['arabic', [0x627]], ['devanagari', [0x905]], ['thai', [0xE01]],
  ['vietnamese', [0x1EA0, 0x1A1]], ['japanese', [0x3042]], ['korean', [0xAC00]],
];
function detectScripts(parsed) {
  const has = (cp) => { try { return parsed.hasGlyphForCodePoint(cp); } catch (err) { return false; } };
  const found = SCRIPT_PROBES.filter(([, cps]) => cps.every(has)).map(([slug]) => slug);
  if (has(0x4E00) && !found.includes('japanese') && !found.includes('korean')) found.push('chinese');
  return found;
}
function registerLocalFont(file, parsed, name) {
  const id = `${file.name}|${file.size}|${file.lastModified}`;
  if (localFonts.some((r) => r.id === id)) return;
  const key = normalizeName(name);
  const scripts = scriptsFor(detectScripts(parsed));
  localFonts.unshift({
    id, file, name, key,
    compact: key.replace(/ /g, ''),
    variable: !!(parsed.variationAxes && Object.keys(parsed.variationAxes).length),
    category: '',                      // unknown for a file: category chips don't hide it
    scripts,
    scriptSet: new Set(scripts.map((s) => s.slug)),
  });
}

// ---- Filters (remembered between visits) --------------------------------
const FILTER_STORAGE_KEY = 'woodpile.fontFilters';
const SCRIPT_FILTERS = ['latin', 'cyrillic'];
const CATEGORY_FILTERS = ['sans-serif', 'serif', 'monospace', 'display', 'handwriting'];
const FILTER_LABELS = {
  latin: 'Latin', cyrillic: 'Cyrillic',
  'sans-serif': 'Sans', serif: 'Serif', monospace: 'Mono',
  display: 'Display', handwriting: 'Handwriting',
};
// Scripts combine with AND (a font must cover every chosen script);
// categories combine with OR (any chosen category).
const fontFilter = { scripts: new Set(), categories: new Set(), variable: false };

function loadFilterState() {
  try {
    const saved = JSON.parse(localStorage.getItem(FILTER_STORAGE_KEY) || 'null');
    if (!saved || typeof saved !== 'object') return;
    for (const s of saved.scripts || []) if (SCRIPT_FILTERS.includes(s)) fontFilter.scripts.add(s);
    for (const c of saved.categories || []) if (CATEGORY_FILTERS.includes(c)) fontFilter.categories.add(c);
    fontFilter.variable = saved.variable === true;
  } catch (err) { /* storage blocked or corrupt: start unfiltered */ }
}
function saveFilterState() {
  try {
    localStorage.setItem(FILTER_STORAGE_KEY, JSON.stringify({
      scripts: [...fontFilter.scripts],
      categories: [...fontFilter.categories],
      variable: fontFilter.variable,
    }));
  } catch (err) { /* storage blocked: the filters just won't persist */ }
}
const filtersActive = () =>
  fontFilter.scripts.size > 0 || fontFilter.categories.size > 0 || fontFilter.variable;
function clearFilters() {
  fontFilter.scripts.clear();
  fontFilter.categories.clear();
  fontFilter.variable = false;
  saveFilterState();
  syncFilterChips();
}
function syncFilterChips() {
  fontFilters.querySelectorAll('.font-chip').forEach((chip) => {
    const { group, value } = chip.dataset;
    const on = group === 'variable' ? fontFilter.variable : fontFilter[group].has(value);
    chip.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  orderChips();
}
const fontFilterRow = document.getElementById('font-filter-row');
// Selected chips go first (then the original order), so with the row
// collapsed the active filters are always the ones you can see.
function orderChips() {
  const on = (c) => c.getAttribute('aria-pressed') === 'true';
  [...fontFilterRow.querySelectorAll('.font-chip')]
    .sort((x, y) => on(y) - on(x) || Number(x.dataset.order) - Number(y.dataset.order))
    .forEach((c) => fontFilterRow.append(c));
}
fontFilterRow.querySelectorAll('.font-chip').forEach((c, i) => { c.dataset.order = i; });
const fontFiltersToggle = document.getElementById('font-filters-toggle');
// Collapsed row height in px, read from the CSS variable (single source).
const CHIP_ROW_COLLAPSED = parseFloat(
  getComputedStyle(fontFilterRow).getPropertyValue('--font-chip-height')
);
function setFiltersExpanded(open) {
  fontFilters.classList.toggle('is-expanded', open);
  fontFilterRow.style.maxHeight = `${open ? fontFilterRow.scrollHeight : CHIP_ROW_COLLAPSED}px`;
  const label = open ? 'Show fewer filters' : 'Show all filters';
  fontFiltersToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  fontFiltersToggle.setAttribute('aria-label', label);
  fontFiltersToggle.title = label;
}
fontFiltersToggle.addEventListener('click', () => {
  setFiltersExpanded(!fontFilters.classList.contains('is-expanded'));
});
// Scrolling the list means you're browsing, so fold the filters away.
// (A re-render resets scrollTop to 0, which must not count.)
fontResults.addEventListener('scroll', () => {
  if (fontResults.scrollTop > 0 && fontFilters.classList.contains('is-expanded')) {
    setFiltersExpanded(false);
  }
}, { passive: true });

function passesFilters(row) {
  for (const s of fontFilter.scripts) if (!row.scriptSet.has(s)) return false;
  if (fontFilter.categories.size && row.category && !fontFilter.categories.has(row.category)) return false;
  return !fontFilter.variable || row.variable;
}
function describeFilters() {
  const parts = [];
  if (fontFilter.scripts.size) parts.push([...fontFilter.scripts].map((s) => FILTER_LABELS[s]).join(' + '));
  if (fontFilter.categories.size) parts.push([...fontFilter.categories].map((c) => FILTER_LABELS[c]).join(' or '));
  if (fontFilter.variable) parts.push('Variable');
  return parts.join(', ');
}

// ---- Previews: each option renders in its own typeface -----------
// Google's css2 endpoint with &text= serves a tiny subset containing just
// the family name's glyphs, so a screenful of previews costs a few KB.
const previewRequested = new Set();
let previewStyle = null;
function loadPreview(name) {
  if (previewRequested.has(name)) return;
  previewRequested.add(name);
  const family = encodeURIComponent(name).replace(/%20/g, '+');
  const url = `${FONT_PREVIEW_CSS}?family=${family}&text=${encodeURIComponent(name)}&display=swap`;
  fetch(url)
    .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`HTTP ${res.status}`))))
    .then((css) => {
      if (!previewStyle) {
        previewStyle = document.createElement('style');
        previewStyle.id = 'font-previews';
        document.head.appendChild(previewStyle);
      }
      previewStyle.appendChild(document.createTextNode(
        css.replace(/font-family:\s*'([^']*)'/g, `font-family: '${FONT_PREVIEW_PREFIX}$1'`)
      ));
    })
    .catch(() => { /* no preview: the row just keeps the UI font */ });
}
// Only fetch previews for rows that actually scroll into view.
const previewObserver = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    loadPreview(en.target.dataset.name);
    previewObserver.unobserve(en.target);
  }
}, { root: fontResults, rootMargin: '80px' });

// ---- Dropdown rendering -------------------------------------------
function openResults() {
  isOpen = true;
  fontDropdown.hidden = false;
  fontSearch.setAttribute('aria-expanded', 'true');
}
function closeResults() {
  isOpen = false;
  fontDropdown.hidden = true;
  fontSearch.setAttribute('aria-expanded', 'false');
  fontSearch.removeAttribute('aria-activedescendant');
  activeIdx = -1;
}
// A non-option row. `action` adds a button under the text:
// { id: 'retry-list' | 'clear-filters', label }.
function makeNote(className, text, action) {
  const li = document.createElement('li');
  li.className = className;
  li.setAttribute('role', 'presentation');
  li.textContent = text;
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'action secondary font-note-action';
    btn.dataset.action = action.id;
    btn.textContent = action.label;
    li.append(btn);
  }
  return li;
}
// The same heading / subcaption / button block, inside the dropdown.
function makeErrorNote({ title, detail }, action) {
  const li = document.createElement('li');
  li.className = 'font-empty font-error';
  li.setAttribute('role', 'presentation');
  const t = document.createElement('div');
  t.className = 'font-error-title';
  t.textContent = title;
  const d = document.createElement('div');
  d.className = 'font-error-detail';
  d.textContent = detail;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'action secondary font-note-action';
  btn.dataset.action = action.id;
  btn.textContent = action.label;
  li.append(t, d, btn);
  return li;
}
function setActive(idx, scroll = true) {
  const prev = fontResults.querySelector('[aria-selected="true"]');
  if (prev) prev.removeAttribute('aria-selected');
  activeIdx = idx;
  const el = idx >= 0 ? document.getElementById(`font-opt-${idx}`) : null;
  if (el) {
    el.setAttribute('aria-selected', 'true');
    fontSearch.setAttribute('aria-activedescendant', el.id);
    if (scroll) el.scrollIntoView({ block: 'nearest' });
  } else {
    fontSearch.removeAttribute('aria-activedescendant');
  }
}

function buildOption(row, i) {
  const li = document.createElement('li');
  li.className = 'font-option';
  li.id = `font-opt-${i}`;
  li.setAttribute('role', 'option');
  li.dataset.index = i;

  const main = document.createElement('span');
  main.className = 'font-option-main';
  const name = document.createElement('span');
  name.className = 'font-option-name';
  name.textContent = row.name;
  if (!row.file) {
    // Google rows preview in their own typeface; uploaded ones keep the UI font.
    li.dataset.name = row.name;
    name.style.fontFamily = `"${FONT_PREVIEW_PREFIX}${cssString(row.name)}", 'Inter', sans-serif`;
  }
  main.append(name);

  const tags = [];
  if (row.variable) tags.push({ text: 'Variable' });
  else if (row.file) tags.push({ text: 'Static' });
  if (tags.length) {
    const wrap = document.createElement('span');
    wrap.className = 'font-option-tags';
    for (const t of tags) {
      const tag = document.createElement('span');
      tag.className = 'font-option-tag';
      tag.textContent = t.text;
      wrap.append(tag);
    }
    main.append(wrap);
  }
  li.append(main);

  if (row.scripts.length) {
    const labels = row.scripts.map((s) => s.label);
    const meta = document.createElement('span');
    meta.className = 'font-option-meta';
    meta.textContent = labels.slice(0, MAX_SCRIPT_LABELS).join(' · ') +
      (labels.length > MAX_SCRIPT_LABELS ? ` +${labels.length - MAX_SCRIPT_LABELS}` : '');
    meta.title = labels.join(', ');
    li.append(meta);
  }
  return li;
}
// Uploaded fonts sit under their own heading, ahead of the Google list.
function renderUploaded(items, rows) {
  if (!rows.length) return;
  items.push(makeNote('font-group-label', 'Uploaded'));
  renderOptionRows(items, rows);
}
function renderOptionRows(items, rows) {
  for (const row of rows) {
    items.push(buildOption(row, shownRows.length));
    shownRows.push(row);
  }
}
function finishRender(items) {
  fontResults.replaceChildren(...items);
  fontResults.scrollTop = 0;
  fontResults.querySelectorAll('.font-option[data-name]').forEach((li) => previewObserver.observe(li));
  setActive(shownRows.length ? 0 : -1, false);
}

async function updateResults() {
  openResults();
  const typed = () => normalizeName(searchQuery) !== '';
  // Uploaded fonts always come first, and keep working while the Google
  // list is loading or unreachable.
  const currentLocals = () =>
    (typed() ? searchFonts(searchQuery, localFonts) : localFonts).filter(passesFilters);

  if (!fontIndex) {
    shownRows = [];
    const pending = [];
    renderUploaded(pending, currentLocals());
    pending.push(makeNote('font-empty', 'Loading fonts…'));
    finishRender(pending);
    try {
      fontIndex = await loadFontIndex();
    } catch (err) {
      if (!isOpen) return;
      shownRows = [];
      const failed = [];
      renderUploaded(failed, currentLocals());
      failed.push(makeErrorNote(describeFontError(err), { id: 'retry-list', label: 'Try again' }));
      finishRender(failed);
      return;
    }
    if (!isOpen) return; // the field lost focus while the list was loading
  }

  const isTyped = typed();
  const locals = currentLocals();
  const googleMatches = (isTyped ? searchFonts(searchQuery, fontIndex.rows) : fontIndex.rows)
    .filter(passesFilters);

  shownRows = [];
  const items = [];
  renderUploaded(items, locals);
  if (googleMatches.length) {
    const heading = !isTyped
      ? (filtersActive() ? `${googleMatches.length} fonts · ${describeFilters()}` : 'Popular')
      : (locals.length ? 'Google Fonts' : '');
    if (heading) items.push(makeNote('font-group-label', heading));
  }
  if (!locals.length && !googleMatches.length) {
    const q = searchQuery.trim();
    if (filtersActive()) {
      items.push(makeNote('font-empty',
        `${q ? `No fonts match “${q}”` : 'No fonts'} with ${describeFilters()}`,
        { id: 'clear-filters', label: 'Clear filters' }));
    } else {
      items.push(makeNote('font-empty', `No fonts match “${q}”`));
    }
  }
  renderOptionRows(items, googleMatches.slice(0, MAX_FONT_RESULTS));
  if (googleMatches.length > MAX_FONT_RESULTS) {
    items.push(makeNote('font-empty',
      `Showing ${MAX_FONT_RESULTS} of ${googleMatches.length}. Keep typing to narrow it down.`));
  }
  finishRender(items);
}

// ---- Choosing a font -----------------------------------------------
function setFontLabel(name) {
  committedLabel = name;
  fontSearch.value = name;
  fontSearch.title = name;
}
// The spinner sits in the field while a download runs.
function setPickLoading(on) {
  fontPicker.classList.toggle('is-loading', on);
  fontSearch.setAttribute('aria-busy', on ? 'true' : 'false');
}
function cancelPendingPick() {
  pickToken++;
  setPickLoading(false);
}
function showNotice(message, row) {
  failedRow = row || null;
  fontNoticeTitle.textContent = message.title;
  fontNoticeDetail.textContent = message.detail;
  fontNotice.hidden = false;
  fontPicker.classList.add('has-error');
}
function hideNotice() {
  failedRow = null;
  fontNotice.hidden = true;
  fontPicker.classList.remove('has-error');
}
async function downloadFont(row) {
  const res = await fetchGoogle(row.url);
  try {
    return await res.blob();
  } catch (err) {
    throw new GoogleFontsError(navigator.onLine === false ? 'offline' : 'network');
  }
}
async function pickLocalFont(row) {
  closeResults();
  hideNotice();
  cancelPendingPick();
  fontError.hidden = true;
  const ok = await loadFontFile(row.file, { label: row.name });
  if (!ok) fontSearch.value = committedLabel;
}
const pickRow = (row) => (row.file ? pickLocalFont(row) : pickGoogleFont(row));
async function pickGoogleFont(row) {
  closeResults();
  hideNotice();
  const token = ++pickToken;
  fontError.hidden = true;
  fontSearch.value = row.name;             // show the choice right away
  setPickLoading(true);
  try {
    const blob = await downloadFont(row);
    if (token !== pickToken) return;       // superseded by a newer pick / upload
    const file = new File([blob], `${row.name}.ttf`, { type: 'font/ttf' });
    const ok = await loadFontFile(file, { label: row.name });
    if (token === pickToken && !ok) fontSearch.value = committedLabel;
  } catch (err) {
    if (token === pickToken) {
      showNotice(describeFontError(err), row);
      fontSearch.value = committedLabel;
    }
  } finally {
    if (token === pickToken) setPickLoading(false);
  }
}

// ---- Field + list events ---------------------------------------------
// Warm the font list as soon as the pointer gets near the field.
fontPicker.addEventListener('pointerenter', () => {
  loadFontIndex().then((idx) => { fontIndex = idx; }).catch(() => {});
}, { once: true });

fontSearch.addEventListener('focus', () => {
  searchQuery = '';
  justFocused = true;
  hideNotice();
  fontSearch.select();       // typing replaces the current font's name
  updateResults();
});
// A mouse click would otherwise drop the selection again on mouseup.
fontSearch.addEventListener('mouseup', (e) => {
  if (justFocused) { e.preventDefault(); justFocused = false; }
});
fontSearch.addEventListener('input', () => {
  searchQuery = fontSearch.value;
  updateResults();
});
fontSearch.addEventListener('blur', () => {
  justFocused = false;
  closeResults();
  if (!fontPicker.classList.contains('is-loading')) fontSearch.value = committedLabel;
});
fontSearch.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!isOpen) { updateResults(); return; }
    const n = shownRows.length;
    // From no highlight, Down starts at the first option and Up at the last.
    const from = activeIdx < 0 && e.key === 'ArrowUp' ? 0 : activeIdx;
    if (n) setActive((from + (e.key === 'ArrowDown' ? 1 : -1) + n) % n);
  } else if (e.key === 'Enter') {
    if (isOpen && activeIdx >= 0) {
      e.preventDefault();
      pickRow(shownRows[activeIdx]);
    }
  } else if (e.key === 'Escape') {
    if (isOpen) { e.preventDefault(); fontSearch.blur(); }
  }
});

// Keep the field focused while the list or chips are clicked, so blur
// doesn't close the dropdown before the click lands.
fontDropdown.addEventListener('mousedown', (e) => e.preventDefault());
fontResults.addEventListener('click', (e) => {
  const action = e.target.closest('.font-note-action');
  if (action) {
    if (action.dataset.action === 'clear-filters') clearFilters();
    updateResults();         // for 'retry-list' this refetches the list
    return;
  }
  const li = e.target.closest('.font-option');
  if (li) pickRow(shownRows[Number(li.dataset.index)]);
});
fontResults.addEventListener('mousemove', (e) => {
  const li = e.target.closest('.font-option');
  if (li && Number(li.dataset.index) !== activeIdx) setActive(Number(li.dataset.index), false);
});
// The highlight follows the cursor, so it goes when the cursor leaves the list.
fontResults.addEventListener('mouseleave', () => {
  if (activeIdx >= 0) setActive(-1, false);
});
fontFilters.addEventListener('click', (e) => {
  const chip = e.target.closest('.font-chip');
  if (!chip) return;
  const { group, value } = chip.dataset;
  if (group === 'variable') fontFilter.variable = !fontFilter.variable;
  else if (fontFilter[group].has(value)) fontFilter[group].delete(value);
  else fontFilter[group].add(value);
  saveFilterState();
  syncFilterChips();
  updateResults();
});
document.getElementById('font-retry').addEventListener('click', () => {
  const row = failedRow;
  if (row) pickGoogleFont(row);
});

loadFilterState();
syncFilterChips();

// Drag-and-drop onto the canvas, active only in the placeholder state
// (before any font is loaded). preventDefault always runs first — a
// stray drop must never navigate the page away and lose the user's
// work. The window-level guards cover drops outside the canvas (e.g.
// on the control panel).
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

const canvasHost = document.getElementById('canvas-host');
canvasHost.addEventListener('dragover', (e) => {
  e.preventDefault();
  if (font) return;
  canvasHost.classList.add('drag-active');
});
canvasHost.addEventListener('dragleave', () => {
  canvasHost.classList.remove('drag-active');
});
canvasHost.addEventListener('drop', (e) => {
  e.preventDefault();
  canvasHost.classList.remove('drag-active');
  if (font) return;
  cancelPendingPick();
  loadFontFile(e.dataTransfer.files[0]);
});

function showFontError(msg = 'Unsupported format. Please use OTF or TTF.') {
  fontError.textContent = msg;
  fontError.hidden = false;
}

function fontDisplayName(f) {
  return f.fullName || f.familyName || f.postscriptName || null;
}

function injectFontFace(file) {
  if (fontFaceUrl) URL.revokeObjectURL(fontFaceUrl);
  fontFaceUrl = URL.createObjectURL(file);
  let st = document.getElementById('uploaded-font-face');
  if (!st) {
    st = document.createElement('style');
    st.id = 'uploaded-font-face';
    document.head.appendChild(st);
  }
  st.textContent =
    `@font-face { font-family: 'UploadedFont'; src: url('${fontFaceUrl}'); }`;
}

// =========================================================
// Variable-font axis sliders
// =========================================================

// Slider step for an axis: fine steps for narrow ranges. Shared by the
// slider markup and clampAxis() so the clamp probes the same grid.
function axisStep(ax) {
  return (ax.max - ax.min) < 10 ? 0.1 : 1;
}

// Would the text still fit vertically with axis `tag` at `value`?
// Probes by temporarily applying the value to state + fontInstance
// (textFits measures with the current instance), and always restores
// both before returning.
function axisFits(tag, value) {
  const prev = state.axes[tag];
  state.axes[tag] = value;
  try {
    updateFontInstance();
    return textFits(state.fontSize, state.lineHeightPct);
  } finally {
    state.axes[tag] = prev;
    updateFontInstance();
  }
}

// Same rule as the size / line-height clamps: moving an axis must never
// push text off the canvas. Returns `requested` if it fits; otherwise
// the fitting value on the slider's step grid closest to `requested`,
// binary-searched from the current value (known to fit) towards it.
// `best` only moves on a fitting probe, so the result always fits even
// for a non-monotonic axis. Moves that fit (e.g. narrower) pass as-is.
function clampAxis(tag, requested) {
  const current = state.axes[tag];
  if (requested === current || axisFits(tag, requested)) return requested;

  const ax = font.variationAxes[tag];
  const step = axisStep(ax);
  const decimals = step < 1 ? 1 : 0;
  const eps = 1e-9;
  const dir = requested > current ? 1 : -1;
  // Grid points strictly between current and requested, as indices j
  // of min + j*step, walked from the current side.
  const posCur = (current - ax.min) / step;
  const posReq = (requested - ax.min) / step;
  const jStart = dir > 0 ? Math.floor(posCur + eps) + 1 : Math.ceil(posCur - eps) - 1;
  const jEnd = dir > 0 ? Math.ceil(posReq - eps) - 1 : Math.floor(posReq + eps) + 1;
  const count = (jEnd - jStart) * dir + 1;
  const valueAt = (i) => Number((ax.min + (jStart + dir * i) * step).toFixed(decimals));

  let lo = 0, hi = count - 1, best = current;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const v = valueAt(mid);
    if (axisFits(tag, v)) { best = v; lo = mid + 1; }
    else { hi = mid - 1; }
  }
  return best;
}

function buildAxisSliders(f) {
  axesContainer.innerHTML = '';
  state.axes = {};
  // Drop stale axis number-field pairs from a previous font so
  // syncNumberDisabled() doesn't accumulate detached nodes.
  for (let i = numberPairs.length - 1; i >= 0; i--) {
    if (numberPairs[i].slider.classList.contains('axis-input')) {
      numberPairs.splice(i, 1);
    }
  }

  const axes = f.variationAxes;
  if (!axes || !Object.keys(axes).length) return;

  for (const [tag, ax] of Object.entries(axes)) {
    const label = ax.name || tag;
    const min = ax.min;
    const max = ax.max;
    const def = ax.default;
    const step = axisStep(ax);
    state.axes[tag] = def;

    const div = document.createElement('div');
    div.className = 'control';

    // Build the field row with DOM APIs only: the axis name and tag come
    // from the uploaded font file (untrusted), so they must never be
    // parsed as HTML.
    const row = document.createElement('div');
    row.className = 'field-row';
    const labelWrap = document.createElement('div');
    labelWrap.className = 'label-wrap';
    const lab = document.createElement('label');
    lab.textContent = label;
    lab.setAttribute('for', `axis-${tag}`);
    labelWrap.appendChild(lab); // axes are unitless: no unit span
    const numEl = document.createElement('input');
    numEl.type = 'number';
    numEl.className = 'num-input';
    numEl.id = `axis-${tag}-val`;
    numEl.min = min; numEl.max = max; numEl.step = step; numEl.value = def;
    numEl.setAttribute('aria-label', `${label} value`);
    row.appendChild(labelWrap);
    row.appendChild(numEl);

    const input = document.createElement('input');
    input.type = 'range';
    input.min = min; input.max = max; input.step = step; input.value = def;
    input.className = 'axis-input';
    input.id = `axis-${tag}`;
    input.dataset.tag = tag;

    div.appendChild(row);
    div.appendChild(input);
    axesContainer.appendChild(div);
    paintRangeFill(input); // initial accent fill for the new slider

    input.addEventListener('input', () => {
      // Clamp first so a widening move stops at the last value that
      // still fits; the slider and number field snap back visibly.
      const v = clampAxis(tag, Number(input.value));
      state.axes[tag] = v;
      input.value = v;
      numEl.value = v;
      paintRangeFill(input);
      updateFontInstance();
      applyVariationCSS();
      rebuildPattern();
    });

    wireNumberInput(numEl, input); // editable axis value field
  }
}

// Recompute the variation-applied font instance from state.axes.
// Static fonts (no axes) just use the base font.
function updateFontInstance() {
  if (!font) { fontInstance = null; return; }
  const hasAxes = font.variationAxes && Object.keys(font.variationAxes).length;
  fontInstance = hasAxes ? font.getVariation(state.axes) : font;
  applyFreeTypeAxes(); // keep the FreeType face on the same instance
}

// =========================================================
// FreeType (hinted 1-bit glyph bitmaps for Circle mode)
// =========================================================
// Vendored @zkl2333/freetype-wasm@2.14.3 (FreeType 2.14.3; see
// vendor/LICENSES.md). Loaded lazily — the module (~360 KB gzip WASM) is
// only fetched the first time Circle mode is used, never in Line mode.
// One module instance per session; one face per loaded font, built from
// the font file's bytes. Line breaking, alignment and word positions stay
// with fontkit; FreeType supplies each glyph's bitmap (autohinted, mono)
// and its hinted advance / side-bearing deltas for spacing inside a word
// (getHintedGlyph, addLineHintedCells).
let ftPromise = null;        // Promise<FreeType>: module init, started once
let ft = null;               // FreeType instance once initialised
let FT = null;               // FreeType constants (load flags, render modes)
let ftSetVar = null;         // cwrap'd FT_Set_Var_Design_Coordinates
let ftFace = null;           // face for ftFaceBytes
let ftFaceBytes = null;      // the fontBytes ftFace was built from
let ftAxesKey = '';          // axis values currently applied to ftFace
let ftPpem = 0;              // pixel size currently set on ftFace
const ftGlyphCache = new Map(); // `${glyphId}|${ppem}|${axesKey}` -> bitmap
let ftInitFailed = false;    // init failed: Circle mode shows an error, no dots

function loadFreeType() {
  if (!ftPromise) {
    ftPromise = (async () => {
      const t0 = performance.now();
      const mod = await import('./vendor/freetype/index.mjs');
      const inst = await mod.default(); // fetches freetype.wasm next to the module
      FT = mod.FT;
      ftSetVar = inst.module.cwrap('FT_Set_Var_Design_Coordinates', 'number', ['number', 'number', 'number']);
      ft = inst;
      if (DEBUG_GRID) console.log(`[FreeType] init ${(performance.now() - t0).toFixed(1)} ms (FreeType ${inst.version().join('.')})`);
      return inst;
    })();
    // A failed init leaves Circle mode empty with an error notice
    // (updateCircleError); Line mode doesn't use FreeType at all.
    ftPromise.catch((err) => {
      ftInitFailed = true;
      console.error('[FreeType] init failed', err);
    });
  }
  return ftPromise;
}

// Circle-mode error notice: FreeType failed to init, or couldn't open
// the current font. The notice is a circle-only control, so applyModeUI
// hides it in Line mode.
function updateCircleError() {
  const faceFailed = !!(ft && fontBytes && ftFaceBytes === fontBytes && !ftFace);
  const failed = ftInitFailed || faceFailed;
  circleError.hidden = !failed;
  if (failed) {
    circleErrorDetail.textContent = ftInitFailed
      ? 'The dot renderer didn’t start. Reload the page to try again. Line mode still works.'
      : 'The dot renderer can’t open this font. Try another font, or use Line mode.';
  }
}

// Circle mode needs a face. If the module is ready the face is built
// synchronously (the caller's rebuild uses it); otherwise the module is
// loaded once and the pattern is rebuilt when it's ready (or, if init
// fails, rebuilt so the error notice shows). Safe to call repeatedly.
function ensureFreeType() {
  // After a failed init, don't retry (the rejection handler's rebuild
  // would call this again and loop).
  if (ftInitFailed || state.mode !== 'circle' || !fontBytes) return;
  if (ft) { syncFreeTypeFace(); return; }
  loadFreeType().then(() => {
    // The font or mode may have changed while the module loaded.
    if (state.mode !== 'circle' || !fontBytes) return;
    syncFreeTypeFace();
    rebuildPattern();
  }, () => { if (state.mode === 'circle') rebuildPattern(); });
}

// Build the face for fontBytes if it isn't the current one.
function syncFreeTypeFace() {
  if (!ft || ftFaceBytes === fontBytes) return;
  disposeFreeTypeFace();
  try {
    ftFace = ft.newFace(fontBytes);
    ftFaceBytes = fontBytes;
  } catch (err) {
    console.error('[FreeType] face creation failed', err);
    ftFace = null;
    ftFaceBytes = fontBytes; // don't retry the same bytes on every call
    return;
  }
  applyFreeTypeAxes();
}

function disposeFreeTypeFace() {
  if (ftFace) ftFace.destroy();
  ftFace = null;
  ftFaceBytes = null;
  ftAxesKey = '';
  ftPpem = 0;
  ftGlyphCache.clear();
}

// Called once per committed font: free the old face now; build the new
// one right away only if we're already in Circle mode.
function freetypeFontChanged() {
  disposeFreeTypeFace();
  ensureFreeType();
}

// Apply state.axes to the face (FT_Set_Var_Design_Coordinates, axes in
// fvar order = fontkit's variationAxes key order; 16.16 fixed point).
function applyFreeTypeAxes() {
  if (!ftFace || ftFaceBytes !== fontBytes || !font) return;
  const axes = font.variationAxes ? Object.entries(font.variationAxes) : [];
  if (!axes.length) return;
  const values = axes.map(([tag, ax]) => state.axes[tag] ?? ax.default);
  const key = values.join(',');
  if (key === ftAxesKey) return;
  const m = ft.module;
  const p = m._malloc(4 * values.length);
  values.forEach((v, i) => m.setValue(p + 4 * i, Math.round(v * 65536), 'i32'));
  const err = ftSetVar(ftFace.ptr, values.length, p);
  m._free(p);
  if (err) console.error('[FreeType] FT_Set_Var_Design_Coordinates error', err);
  ftAxesKey = key;
  ftPpem = 0; // re-set the size so the instance's CVT/prep apply
  ftGlyphCache.clear();
}

// Hinted 1-bit bitmap of one glyph (fontkit glyph id) at `ppem`, rendered
// with FreeType's autohinter: LOAD_TARGET_MONO | LOAD_FORCE_AUTOHINT,
// RENDER_MODE_MONO. Returns null until FreeType + face are ready.
//   bits:  packed rows, MSB first, `pitch` bytes per row (top row first);
//          pixel (x, y) is set iff bits[y * pitch + (x >> 3)] & (0x80 >> (x & 7))
//   width, rows: bitmap size in pixels (FreeType gives empty glyphs,
//          e.g. space, a blank 1x1 bitmap)
//   left:  bitmap_left — x of column 0 relative to the glyph origin
//   top:   bitmap_top  — rows above the baseline of row 0 (y up)
//   advance: hinted advance width in whole pixels (round(advance.x / 64))
//   lsbDelta, rsbDelta: the autohinter's side-bearing shifts (26.6), for
//          FreeType's usual inter-glyph correction (see addLineHintedCells)
function getHintedGlyph(glyphId, ppem) {
  if (!ftFace) return null;
  ppem = Math.max(1, Math.round(ppem));
  const key = `${glyphId}|${ppem}|${ftAxesKey}`;
  const hit = ftGlyphCache.get(key);
  if (hit) return hit;
  if (ppem !== ftPpem) { ftFace.setPixelSize(ppem); ftPpem = ppem; }
  let res;
  try {
    const g = ftFace.loadGlyph({
      index: glyphId,
      flags: FT.LOAD_TARGET_MONO | FT.LOAD_FORCE_AUTOHINT,
      renderMode: FT.RENDER_MODE_MONO,
    });
    // lsb_delta / rsb_delta aren't exposed by the wrapper: read them from
    // the glyph slot. Offsets 144 / 148 in the wasm32 FT_GlyphSlotRec
    // (FreeType 2.14.3; verified against sizeof 160 from offsets.mjs).
    // Re-check both offsets whenever vendor/freetype is updated: the
    // sizeof guard below doesn't catch fields moving within the struct.
    let lsbDelta = 0, rsbDelta = 0;
    if (ft.offsets.FT_GlyphSlotRec.sizeof === 160) {
      const m = ft.module;
      const slot = m.getValue(ftFace.ptr + ft.offsets.FT_FaceRec.glyph, 'i32');
      lsbDelta = m.getValue(slot + 144, 'i32');
      rsbDelta = m.getValue(slot + 148, 'i32');
    }
    // Mono bitmaps from FreeType's renderer flow downward (pitch > 0).
    res = {
      bits: g.buffer, pitch: Math.abs(g.pitch), width: g.width, rows: g.rows,
      left: g.bitmapLeft, top: g.bitmapTop,
      advance: Math.round(g.advance.x / 64), lsbDelta, rsbDelta,
    };
  } catch (err) {
    console.warn('[FreeType] glyph', glyphId, err);
    res = null;
  }
  ftGlyphCache.set(key, res);
  return res;
}

// Mirror the axis values onto the textarea overlay via CSS so the
// caret tracks the variation; the canvas glyphs are reshaped for
// real by fontkit's getVariation().
function applyVariationCSS() {
  const parts = Object.entries(state.axes).map(([t, v]) => `"${t}" ${v}`);
  textInput.style.fontVariationSettings = parts.join(', ');
}

// Reset every variable-font axis slider (and its number field) towards
// the font's default, then rebuild the variation instance + caret CSS.
// Each default goes through clampAxis(), one axis at a time (each clamp
// sees the axes already reset), so a reset never pushes text off the
// canvas: an axis whose default doesn't fit stops at the closest value
// that does — the same way Reset treats font size and line height.
// No-op for static fonts.
function resetAxesToDefaults() {
  if (!font || !font.variationAxes) return;
  for (const [tag, ax] of Object.entries(font.variationAxes)) {
    const v = clampAxis(tag, ax.default);
    state.axes[tag] = v;
    const slider = document.getElementById(`axis-${tag}`);
    const numEl = document.getElementById(`axis-${tag}-val`);
    if (slider) { slider.value = v; paintRangeFill(slider); }
    if (numEl) numEl.value = v;
  }
  updateFontInstance();
  applyVariationCSS();
}

// Line-mode shape params (thickness, gap, angle) + their sliders/number
// fields -> the sliders' HTML defaults (no rebuild).
function resetLineShape() {
  thicknessInput.value = thicknessVal.value = thicknessInput.defaultValue;
  gapInput.value = gapVal.value = gapInput.defaultValue;
  angleInput.value = angleVal.value = angleInput.defaultValue;
  state.thickness = Number(thicknessInput.defaultValue);
  state.gap = Number(gapInput.defaultValue);
  state.angle = Number(angleInput.defaultValue);
  [thicknessInput, gapInput, angleInput].forEach(paintRangeFill);
}

// Set circle params + their sliders/number fields (no rebuild).
function setCircleShape(diameter, gap) {
  state.diameter = diameter;
  state.circleGap = gap;
  circleDiameterInput.value = circleDiameterVal.value = String(diameter);
  circleGapInput.value = circleGapVal.value = String(gap);
  [circleDiameterInput, circleGapInput].forEach(paintRangeFill);
}

// Circle-mode shape params -> the sliders' HTML defaults.
function resetCircleShape() {
  setCircleShape(
    Number(circleDiameterInput.defaultValue),
    Number(circleGapInput.defaultValue)
  );
}

// Diamond-mode shape params + their sliders/number fields and the grid
// switch -> their HTML defaults (no rebuild).
function resetDiamondShape() {
  diamondDistanceInput.value = diamondDistanceVal.value = diamondDistanceInput.defaultValue;
  diamondAngleInput.value = diamondAngleVal.value = diamondAngleInput.defaultValue;
  state.diamondDistance = Number(diamondDistanceInput.defaultValue);
  state.diamondAngle = Number(diamondAngleInput.defaultValue);
  diamondShiftXInput.value = diamondShiftXVal.value = diamondShiftXInput.defaultValue;
  diamondShiftYInput.value = diamondShiftYVal.value = diamondShiftYInput.defaultValue;
  state.diamondShiftX = Number(diamondShiftXInput.defaultValue);
  state.diamondShiftY = Number(diamondShiftYInput.defaultValue);
  state.diamondShowGrid = diamondShowGridInput.checked = diamondShowGridInput.defaultChecked;
  [diamondDistanceInput, diamondAngleInput, diamondShiftXInput, diamondShiftYInput].forEach(paintRangeFill);
}

// Reflect state.mode in the switcher and show only that mode's controls
// (a control's data-mode may list several modes, space-separated).
function applyModeUI() {
  modeButtons.forEach((b) => b.classList.toggle('selected', b.dataset.mode === state.mode));
  document.querySelectorAll('.control[data-mode]').forEach((el) => {
    el.style.display = el.dataset.mode.split(' ').includes(state.mode) ? '' : 'none';
  });
}

function resetTier1Params() {
  resetLineShape();
  resetCircleShape();
  resetDiamondShape();
  state.align = 'left';
  document.querySelectorAll('#align-selector .seg-item')
    .forEach((b) => b.classList.toggle('selected', b.dataset.align === 'left'));
  textInput.style.textAlign = 'left';

  // Font size and line height are reset THROUGH their sliders' own
  // 'input' handlers, never by assigning state directly: only the
  // handlers run the growth clamp, so a reset can't push text off the
  // canvas the way a raw assignment would. Each handler also syncs its
  // number field, the caret's CSS metrics, the fill paint and the
  // pattern. Apply whichever value SHRINKS first — shrinking always
  // succeeds and frees vertical space, so a following grow is clamped
  // against the roomier layout instead of the old one.
  [
    { input: fontSizeInput,
      target: TEXT_DEFAULTS.fontSize,
      delta: TEXT_DEFAULTS.fontSize - state.fontSize },
    { input: lineHeightInput,
      target: TEXT_DEFAULTS.lineHeightPct,
      delta: TEXT_DEFAULTS.lineHeightPct - state.lineHeightPct },
  ]
    .sort((a, b) => a.delta - b.delta)
    .forEach(({ input, target }) => {
      input.value = String(target);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

  // Colours reset to their defaults too. Update state + the fields +
  // swatches, then dispatch 'input' so Coloris refreshes its thumbnail
  // after the programmatic value change.
  state.bgColor = COLOR_DEFAULTS.bg;
  state.textColor = COLOR_DEFAULTS.text;
  updateSelectionColor();
  bgHex.value = COLOR_DEFAULTS.bg;
  textHex.value = COLOR_DEFAULTS.text;
  bgSwatch.style.background = state.bgColor;
  textSwatch.style.background = state.textColor;
  bgHex.dispatchEvent(new Event('input', { bubbles: true }));
  textHex.dispatchEvent(new Event('input', { bubbles: true }));
  rebuildPattern(); // repaint the canvas with the reset colours
}

// =========================================================
// Tier 1 sliders
// =========================================================
// state.fontSize -> slider, number field and the caret's CSS size.
function syncFontSizeUI() {
  fontSizeInput.value = state.fontSize;
  fontSizeVal.value = state.fontSize;
  textInput.style.fontSize = state.fontSize + 'px';
  paintRangeFill(fontSizeInput);
}

// The slider's minimum is the one in the HTML, except while a small
// window has forced a smaller size: then it drops to that size, so the
// slider and number field can show it.
function syncFontSizeMin() {
  const min = Math.min(FONT_SIZE_MIN, state.fontSize);
  fontSizeInput.min = fontSizeVal.min = String(min);
}

fontSizeInput.addEventListener('input', (e) => {
  // Growing must never delete text: clamp to the largest size that
  // still fits. Shrinking is always allowed.
  const requested = parseInt(fontSizeInput.value, 10);
  const current = state.fontSize;
  if (requested > current) {
    if (textFits(requested, state.lineHeightPct)) {
      state.fontSize = requested;
    } else {
      let lo = current, hi = requested, best = current;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (textFits(mid, state.lineHeightPct)) { best = mid; lo = mid + 1; }
        else { hi = mid - 1; }
      }
      state.fontSize = best;
    }
  } else {
    state.fontSize = requested;
  }
  // Not during a drag: moving the minimum would shift the thumb under
  // the pointer. The 'change' listener below does it on release.
  if (!e.isTrusted) syncFontSizeMin();
  syncFontSizeUI(); // reflects any clamp snap-back
  rebuildPattern();
});
fontSizeInput.addEventListener('change', () => {
  syncFontSizeMin();
  paintRangeFill(fontSizeInput);
});

lineHeightInput.addEventListener('input', () => {
  // Growing must never delete text: clamp to the largest line height
  // that still fits. Shrinking is always allowed.
  const requested = parseInt(lineHeightInput.value, 10);
  const current = state.lineHeightPct;
  if (requested > current) {
    if (textFits(state.fontSize, requested)) {
      state.lineHeightPct = requested;
    } else {
      let lo = current, hi = requested, best = current;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (textFits(state.fontSize, mid)) { best = mid; lo = mid + 1; }
        else { hi = mid - 1; }
      }
      state.lineHeightPct = best;
      lineHeightInput.value = best;
    }
  } else {
    state.lineHeightPct = requested;
  }
  lineHeightVal.value = state.lineHeightPct;
  textInput.style.lineHeight = state.lineHeightPct / 100;
  paintRangeFill(lineHeightInput); // reflect any clamp snap-back
  rebuildPattern();
});

thicknessInput.addEventListener('input', () => {
  state.thickness = Number(thicknessInput.value);
  thicknessVal.value = state.thickness;
  rebuildPattern();
});

gapInput.addEventListener('input', () => {
  state.gap = Number(gapInput.value);
  gapVal.value = state.gap;
  rebuildPattern();
});

angleInput.addEventListener('input', () => {
  state.angle = Number(angleInput.value);
  angleVal.value = state.angle;
  rebuildPattern();
});

circleDiameterInput.addEventListener('input', () => {
  state.diameter = Number(circleDiameterInput.value);
  circleDiameterVal.value = state.diameter;
  rebuildPattern();
});

circleGapInput.addEventListener('input', () => {
  state.circleGap = Number(circleGapInput.value);
  circleGapVal.value = state.circleGap;
  rebuildPattern();
});

// Diamond controls don't change the text path, so no rebuild: p.draw
// repaints the text layer when its inputs change (drawDiamondText) and
// computes the grid every frame (drawDiamondGrid).
diamondDistanceInput.addEventListener('input', () => {
  state.diamondDistance = Number(diamondDistanceInput.value);
  diamondDistanceVal.value = state.diamondDistance;
  clearDiamondCutError();
});

diamondAngleInput.addEventListener('input', () => {
  state.diamondAngle = Number(diamondAngleInput.value);
  diamondAngleVal.value = state.diamondAngle;
  clearDiamondCutError();
});

diamondShiftXInput.addEventListener('input', () => {
  state.diamondShiftX = Number(diamondShiftXInput.value);
  diamondShiftXVal.value = state.diamondShiftX;
  clearDiamondCutError();
});

diamondShiftYInput.addEventListener('input', () => {
  state.diamondShiftY = Number(diamondShiftYInput.value);
  diamondShiftYVal.value = state.diamondShiftY;
  clearDiamondCutError();
});

diamondShowGridInput.addEventListener('change', () => {
  state.diamondShowGrid = diamondShowGridInput.checked;
  clearDiamondCutError();
});

// ---- Fill-mode selector (Tier 1; also live in Step 2) ----
// Switching keeps every text parameter (size, line height, axes,
// alignment) and resets the newly selected mode's shape params. In
// Step 2 it first rolls back to Step 1 (bodies discarded), so the new
// mode starts from its static pattern with default shape params.
modeButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    if (btn.disabled || btn.dataset.mode === state.mode) return;
    if (state.expanded) returnToStep1();
    state.mode = btn.dataset.mode;
    if (state.mode === 'line') resetLineShape();
    else if (state.mode === 'circle') resetCircleShape();
    else if (state.mode === 'diamond') { resetDiamondShape(); ensureDiamondCutter(); }
    applyModeUI();
    expandBtn.disabled = !PHYSICS_MODES.includes(state.mode);
    rebuildPattern(); // first Circle activation also starts loading FreeType
  });
});

// Text input: never delete already-accepted text on vertical overflow.
// A fitting value is accepted as-is; an overflowing one (an overflowing
// keystroke, or a large paste) is truncated to the maximum prefix that
// fits, and the caret is clamped into the shorter text.
textInput.addEventListener('input', () => {
  const val = textInput.value;
  if (!fitsVertically(val)) {
    const caret = textInput.selectionStart;
    const fitted = truncateToFit(val);
    textInput.value = fitted;
    // Clamp caret into the new (shorter) text.
    const pos = Math.min(caret, fitted.length);
    textInput.setSelectionRange(pos, pos);
  }
  rebuildPattern();
});

// =========================================================
// Expand: glyph outlines -> physics bodies
// =========================================================
// "Go to physics" (formerly Expand): turn the current pattern into bodies
// and hand control to Step 2. Line mode: one rectangle per stripe
// segment (currentLines). Circle mode: one circle per dot (currentDots),
// rotation locked. Diamond mode: one polygon per piece of ink, cut first
// (cutDiamondAndExpand), which takes a moment.
expandBtn.addEventListener('click', () => {
  if (state.expanded || !font || !PHYSICS_MODES.includes(state.mode)) return;
  rebuildPattern();
  if (state.mode === 'diamond') { void cutDiamondAndExpand(); return; }
  if (state.mode === 'circle' ? !currentDots.length : !currentLines.length) return;
  if (state.mode === 'circle') expandInto(currentDots, 'circle');
  else expandInto(currentLines);
});

// Diamond mode: cut the text in batches, then enter Step 2, unless the
// text, font, mode or a setting changed meanwhile (then stay in Step 1).
async function cutDiamondAndExpand() {
  if (diamondCutting || diamondCutter !== 'ready' || !diamondTextPath) return;
  const path = diamondTextPath;        // replaced by every rebuild
  const key = diamondGeometryKey();
  const isCurrent = () => state.mode === 'diamond' && !state.expanded &&
    diamondTextPath === path && diamondGeometryKey() === key;
  diamondCutting = true;
  syncExpandBtn();
  let pieces = null; // stays null if abandoned
  let failed = false;
  try {
    const grid = diamondGrid(p5Instance.width, p5Instance.height, state.diamondDistance, state.diamondAngle);
    pieces = await diamondPieces({
      glyphs: diamondGlyphs,
      scale: state.fontSize / (fontInstance.unitsPerEm || font.unitsPerEm),
      grid,
      distance: state.diamondDistance,
      zones: diamondZones(state.diamondShiftX / 100, state.diamondShiftY / 100, grid),
      overlap: DIAMOND_SEAM_OVERLAP,
      isCurrent,
    });
  } catch (err) {
    console.error('[Diamond] cutting failed', err);
    failed = true;
  } finally {
    diamondCutting = false;
    syncExpandBtn();
  }
  if (pieces?.length) { expandInto(pieces, 'poly'); return; }
  // No error if the cut was abandoned because something changed.
  if ((failed || pieces) && isCurrent()) {
    diamondCutFailed = true;
    updateDiamondError();
  }
}

// Hand the items to the physics engine and switch to Step 2.
function expandInto(items, shape) {
  applyModePhysicsSettings(); // per-mode Cursor force / Brush size
  initPhysics(items, physicsConfig, shape);
  undoStack.length = 0; redoStack.length = 0; pendingSnapshot = null;
  state.expanded = true;
  physicsActive = true;

  textInput.hidden = true;
  setTier1Enabled(false);
  modeSwitchButtons().forEach((b) => (b.disabled = false)); // see modeSwitchButtons
  setTier2Enabled(true);
  showStep(2); // collapse Step 1 (with go-back strip), open Step 2
}

// Undo the expand and return to Step 1: tear the physics bodies down,
// un-hide the textarea, re-enable Tier 1, and swap the accordion back.
// The typed text and Tier-1 params were never touched by Expand (the
// textarea was only hidden), so they survive. No-op if not expanded.
// Shared by the "Go back to text settings" strip and by loadFontFile
// (loading a new font mid-physics rolls back here first).
function returnToStep1() {
  if (!state.expanded && !physicsActive) return;
  destroyPhysics();
  physicsActive = false;
  state.expanded = false;
  undoStack.length = 0; redoStack.length = 0; pendingSnapshot = null;

  textInput.hidden = false;
  textInput.style.textAlign = state.align; // re-sync caret with alignment
  shrinkFontToFit(); // the window may have been made smaller in Step 2
  setTier1Enabled(true);
  setTier2Enabled(false);
  showStep(1);
}

// "Go back to text settings" (blue strip on the collapsed Step 1).
backToTextBtn.addEventListener('click', () => {
  if (!state.expanded) return;
  returnToStep1();
  rebuildPattern(); // redraw the (still-intact) pattern from the text
  textInput.focus();
});

// "Reset settings" (Step 1): restore every Tier-1 parameter — font size,
// line height, thickness, gap, angle, and the variable-font axes — to
// their defaults. The font stays loaded and the typed text is untouched.
resetSettingsBtn.addEventListener('click', () => {
  resetTier1Params();
  resetAxesToDefaults();
  rebuildPattern();
});

// ---- Alignment selector (Tier 1) ----
// A segment sets the per-line alignment for both the canvas text layout
// and the transparent textarea, so the caret sits where the glyphs are
// drawn. Inert while disabled (empty state / Step 2).
document.querySelectorAll('#align-selector .seg-item').forEach((btn) => {
  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    const align = btn.dataset.align; // 'left' | 'center' | 'right'
    state.align = align;
    document.querySelectorAll('#align-selector .seg-item')
      .forEach((b) => b.classList.toggle('selected', b === btn));
    textInput.style.textAlign = align; // keep the caret with the glyphs
    rebuildPattern();
  });
});

// ---- Colour pickers (Background + Text) — cross-step ----
// Coloris drives both hex fields; each paired swatch opens the picker for
// its field. The colours live in state and are read every frame by
// p.draw (and by SVG export), so changing one recolours Step 1 and Step 2
// (physics) alike — the physics bodies share the same p.fill(textColor).
// No explicit redraw is needed: p5's draw loop runs continuously.
const bgHex = document.getElementById('bg-hex');
const textHex = document.getElementById('text-hex');
const bgSwatch = document.getElementById('bg-swatch');
const textSwatch = document.getElementById('text-swatch');

// Accept #RGB or #RRGGBB (leading # optional); return a normalized hex
// string, or null while the value is an incomplete/invalid partial.
function normalizeHex(str) {
  if (!str) return null;
  let s = str.trim();
  if (s[0] !== '#') s = '#' + s;
  return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(s) ? s : null;
}

// WCAG relative luminance of a hex colour (0 = black, 1 = white).
function relativeLuminance(hex) {
  const h = hex.replace('#', '');
  const full = h.length === 3
    ? h.split('').map((c) => c + c).join('')
    : h;
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const lin = (c) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

// Adapt the textarea selection colour to the canvas background, like
// Figma/Illustrator: a light highlight on dark backgrounds, a dark one on
// light backgrounds, so the selection stays visible either way.
function updateSelectionColor() {
  const lum = relativeLuminance(state.bgColor);
  const isDark = lum < 0.5;

  const selectionColor = isDark
    ? 'rgba(255, 255, 255, 0.25)'
    : 'rgba(0, 12, 20, 0.18)';
  document.documentElement.style.setProperty('--selection-bg', selectionColor);

  // Caret: full-opacity, unlike the translucent selection.
  const caretColor = isDark ? '#ffffff' : '#000c14';
  document.documentElement.style.setProperty('--caret-color', caretColor);
}

// Coloris binds via the data-coloris attribute on each hex input (set in
// the HTML), with data-coloris-format="hex" for output. No JS Coloris({})
// config call — it throws on this build and the attribute alone is
// sufficient. wrap defaults to true, so Coloris wraps each .hex-input in a
// .clr-field with its own thumbnail button; we hide that thumbnail in CSS
// and use the design's own square swatch as the trigger (below).

// Shared appliers: normalize -> set state -> paint swatch -> rebuild the
// canvas. Bound to BOTH 'input' (live as the user picks / types) and
// 'change' (Coloris fires this on close), so a picked value is caught
// reliably however Coloris dispatches it. Invalid partials are ignored.
// Circle mode never rebuilds for a colour: the dots carry no colour and
// p.draw reads bgColor each frame; a text colour only repaints the
// pre-rendered dots layer. Diamond mode needs neither: its path carries no
// colour, and p.draw repaints the text layer when the text colour changes.
function applyBg() {
  const v = normalizeHex(bgHex.value);
  if (!v) return;
  state.bgColor = v; updateSelectionColor(); bgSwatch.style.background = v;
  if (state.mode === 'line') rebuildPattern();
}
function applyText() {
  const v = normalizeHex(textHex.value);
  if (!v) return;
  const changed = v !== state.textColor;
  state.textColor = v; textSwatch.style.background = v;
  if (state.mode === 'line') rebuildPattern();
  else if (state.mode === 'circle' && changed) renderDotsLayer();
}
bgHex.addEventListener('input', applyBg);
bgHex.addEventListener('change', applyBg);
textHex.addEventListener('input', applyText);
textHex.addEventListener('change', applyText);

// Active (picker-open) state. Coloris fires 'open'/'close' on the bound
// input; mirroring them onto the wrapping .combined-input lets the CSS
// recolor the field and its swatch as one unit. Driven by these events
// rather than :focus/:focus-within because Coloris moves focus into its
// popup, which would make the native focus state flicker and then drop.
function bindPickerActiveState(hexInput) {
  const group = hexInput.closest('.combined-input');
  if (!group) return;
  hexInput.addEventListener('open', () => group.classList.add('is-active'));
  hexInput.addEventListener('close', () => group.classList.remove('is-active'));
}
bindPickerActiveState(bgHex);
bindPickerActiveState(textHex);

// Seed both fields and swatches from state (itself seeded from
// COLOR_DEFAULTS), so the colour literals live in one place rather than
// being repeated in the markup. Also match the selection/caret colour to
// the starting background.
bgHex.value = state.bgColor;
textHex.value = state.textColor;
bgSwatch.style.background = state.bgColor;
textSwatch.style.background = state.textColor;
updateSelectionColor();

// Each swatch opens Coloris on its paired field: with wrap:true Coloris
// opens on a click of the wrapped field. No-op while disabled: the swatch
// button and the hex input are both disabled in the empty state (via
// setColorControlsEnabled).
bgSwatch.addEventListener('click', () => {
  if (bgHex.disabled) return;
  bgHex.click();
});
textSwatch.addEventListener('click', () => {
  if (textHex.disabled) return;
  textHex.click();
});

// =========================================================
// SVG export — current positions (& rotations) of every body:
// a rotated <rect> per line segment, a <circle> per dot, a <path> with its
// native curves per Diamond piece.
// =========================================================
exportBtn.addEventListener('click', () => {
  if (!state.expanded) return;

  const w = p5Instance.width;
  const h = p5Instance.height;
  // Background rectangle first, behind all pattern rectangles.
  let rects =
    `  <rect x="0" y="0" width="${w}" height="${h}" fill="${state.bgColor}" />\n`;

  for (const b of getBodies()) {
    if (b.shape === 'circle') {
      rects +=
        `  <circle cx="${b.x.toFixed(2)}" cy="${b.y.toFixed(2)}" r="${b.r.toFixed(2)}" ` +
        `fill="${state.textColor}" />\n`;
      continue;
    }
    if (b.shape === 'poly') {
      rects +=
        `  <path d="${b.visual.d}" fill="${state.textColor}" ` +
        `transform="translate(${b.x.toFixed(2)} ${b.y.toFixed(2)}) ` +
        `rotate(${((b.angle * 180) / Math.PI).toFixed(2)})" />\n`;
      continue;
    }
    const x = b.x - b.w / 2;
    const y = b.y - b.h / 2;
    const deg = (b.angle * 180) / Math.PI;
    rects +=
      `  <rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" ` +
      `width="${b.w.toFixed(2)}" height="${b.h.toFixed(2)}" ` +
      `fill="${state.textColor}" ` +
      `transform="rotate(${deg.toFixed(2)} ${b.x.toFixed(2)} ${b.y.toFixed(2)})" />\n`;
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" ` +
    `width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">\n${rects}</svg>\n`;

  const blob = new Blob([svg], { type: 'image/svg+xml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'pattern.svg';
  a.click();
  URL.revokeObjectURL(url);
});

// =========================================================
// Physics section wiring
// =========================================================
function setPhysicsValue(key, value) {
  const decimals = PHYSICS_DEFAULTS[key].decimals;
  document.getElementById(`${key}-val`).value = value.toFixed(decimals);
  if (key === 'mouseForceScale' || key === 'brushSize') {
    physicsConfig[key] = value; // read live by applyMouseForce
  } else {
    setBodyProperty(key, value); // apply to live bodies + update config
  }
}

Object.keys(PHYSICS_DEFAULTS).forEach((key) => {
  const input = document.getElementById(key);
  input.addEventListener('input', () => {
    setPhysicsValue(key, Number(input.value));
  });
});

// Reset every physics control to the current fill mode's default.
function resetPhysicsToDefaults() {
  Object.keys(PHYSICS_DEFAULTS).forEach((key) => {
    const el = document.getElementById(key);
    const value = physicsDefault(key, state.mode);
    el.value = String(value);
    setPhysicsValue(key, value);
    paintRangeFill(el);
  });
}

// Apply the current fill mode's range and default to the per-mode
// physics controls (slider + its number field; the number field's
// clamping reads the slider's min/max). Called by "Go to physics".
function applyModePhysicsSettings() {
  Object.entries(PHYSICS_DEFAULTS).forEach(([key, def]) => {
    if (!def.byMode) return;
    const { min, max, value } = def.byMode[state.mode];
    const el = document.getElementById(key);
    const num = document.getElementById(`${key}-val`);
    el.min = num.min = String(min);
    el.max = num.max = String(max);
    el.value = String(value);
    setPhysicsValue(key, value);
    paintRangeFill(el);
  });
}

resetPhysicsBtn.addEventListener('click', resetPhysicsToDefaults);

// =========================================================
// Credits popover — opens above the footer button; any click outside
// dismisses it via a one-shot document listener.
// =========================================================
const creditsBtn = document.getElementById('credits-btn');
const creditsPopover = document.getElementById('credits-popover');

function closeCredits() {
  creditsPopover.hidden = true;
  document.removeEventListener('click', closeCredits);
}

creditsBtn.addEventListener('click', (e) => {
  // Keep the opening click from bubbling to the document listener we're
  // about to add (which would immediately close the popover).
  e.stopPropagation();
  if (creditsPopover.hidden) {
    creditsPopover.hidden = false;
    document.addEventListener('click', closeCredits);
  } else {
    closeCredits();
  }
});
// Clicks inside the popover (including its links) don't reach the
// document listener, so the popover stays open while a link opens.
creditsPopover.addEventListener('click', (e) => e.stopPropagation());

// Initial state: Step 1 expanded, Step 2 collapsed inert. Nothing is
// interactive until a font loads — only the Upload button + drag-drop
// work in the empty state.
showStep(1);
setTier1Enabled(false);
setTier2Enabled(false);
setColorControlsEnabled(false);
