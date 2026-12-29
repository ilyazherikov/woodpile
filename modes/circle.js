// =============================================================
// modes/circle.js
// Circle mode: the text pixelised into round dots, one per pixel of FreeType's
// hinted glyph bitmaps. See modes/index.js for what each member of `circle` does.
// =============================================================
import { state, shared, DEBUG_GRID } from '../state.js';
import { getTextFrame, placeLines } from '../text-layout.js';
import {
  loadFreeType, syncFreeTypeFace, disposeFreeTypeFace, getHintedGlyph,
  freeTypeReady, freeTypeFailed, hasFreeTypeFace, freeTypeFaceFailed,
} from '../freetype.js';
import { clearedLayer } from './layer.js';

const textInput = document.getElementById('text-input');
const circleError = document.getElementById('circle-error');
const circleErrorDetail = document.getElementById('circle-error-detail');

const params = {
  diameter: null, // circle diameter px
  gap: null,      // circle gap px
};

let dots = [];        // [{x,y,r}] cell centres
let glyphBoxes = [];  // glyph bitmap frames (DEBUG_GRID only)
let builtKey = null;  // cache key of the last build
let builtInst = null; //   ...and the fontInstance it was built with
let rebuildPattern = null; // from app.js

export const circle = {
  params,
  sliders: { diameter: 'circleDiameter', gap: 'circleGap' },
  physics: {
    mouseForceScale: { min: 0.5, max: 2.0, value: 1.0 },
    brushSize: { min: 10, max: 150, value: 40 },
  },
  shape: 'circle',

  init(hooks) { rebuildPattern = hooks.rebuildPattern; },

  leave() {
    dots = [];
    glyphBoxes = [];
    builtKey = null;
    builtInst = null;
  },

  rebuild() {
    // Make sure FreeType and the face are (being) prepared, so the cache key
    // below sees whether the face is ready.
    ensureFreeType();
    updateCircleError();
    // Skip the whole rebuild (glyph bitmaps -> dots) when none of its inputs
    // changed since the last one.
    const key = circleCacheKey();
    if (key === builtKey && shared.fontInstance === builtInst) return;
    // Mark as built up front so every outcome (including "no ink") is
    // cached too; the dots layer is repainted on all of them.
    dots = [];
    glyphBoxes = [];
    builtKey = key;
    builtInst = shared.fontInstance;
    try { buildDots(); } finally { renderDotsLayer(); }
  },

  // The dots carry no colour, but their pre-rendered layer does.
  textColorChanged() { renderDotsLayer(); },

  // Free the old font's face now; build the new one right away only if
  // we're already in Circle mode.
  fontChanged() {
    disposeFreeTypeFace();
    ensureFreeType();
  },

  canExpand: () => true,
  makeItems: () => (dots.length ? dots : null),

  // Static dots are pre-rendered (renderDotsLayer); one blit per frame.
  draw(p) {
    if (dotsLayer) p.drawingContext.drawImage(dotsLayer.elt, 0, 0, p.width, p.height);
    if (DEBUG_GRID) drawCircleDebug(p); // overlay on top of the dots
  },

  // One path, one fill (thousands of bodies; a p.circle call each would be
  // far slower).
  drawBodies(p, bodies) {
    const ctx = p.drawingContext;
    ctx.beginPath();
    for (const b of bodies) {
      ctx.moveTo(b.x + b.r, b.y);
      ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
    }
    ctx.fillStyle = state.textColor;
    ctx.fill();
  },

  bodyToSvg: (b, fill) =>
    `<circle cx="${b.x.toFixed(2)}" cy="${b.y.toFixed(2)}" r="${b.r.toFixed(2)}" ` +
    `fill="${fill}" />`,
};

// The dots sit on a global grid (origin at canvas 0,0; step = diameter +
// gap): each baseline snaps to a grid row, and each glyph is FreeType's
// autohinted 1-bit bitmap at ppem = round(fontSize / step), one set pixel =
// one dot (addLineHintedCells).
function buildDots() {
  if (!hasFreeTypeFace()) return; // FreeType loading (or failed): empty canvas
  const step = params.diameter + params.gap;
  const ppem = circlePpem();
  const cells = new Set(); // occupied cells "col,row" (union of glyph bitmaps)
  const { scale, lines } = placeLines();
  for (const { text, originX, baselineY } of lines) {
    addLineHintedCells(text, originX, Math.round(baselineY / step), scale, step, ppem, cells);
  }
  dotsFromCells(cells, step);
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
    params.diameter, params.gap, shared.p5.width, shared.p5.height,
    getTextFrame().w,
    circlePpem(), hasFreeTypeFace(),
  ]);
}

// Circle mode: one dot = one pixel of a glyph bitmap at this ppem.
function circlePpem() {
  return Math.max(1, Math.round(state.fontSize / (params.diameter + params.gap)));
}

// Circle-mode error notice: FreeType failed to init, or couldn't open
// the current font. The notice is a circle-only control, so applyModeUI
// hides it in the other modes.
function updateCircleError() {
  const failed = freeTypeFailed() || freeTypeFaceFailed();
  circleError.hidden = !failed;
  if (failed) {
    circleErrorDetail.textContent = freeTypeFailed()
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
  if (freeTypeFailed() || state.mode !== 'circle' || !shared.fontBytes) return;
  if (freeTypeReady()) { syncFreeTypeFace(); return; }
  loadFreeType().then(() => {
    // The font or mode may have changed while the module loaded.
    if (state.mode !== 'circle' || !shared.fontBytes) return;
    syncFreeTypeFace();
    rebuildPattern();
  }, () => { if (state.mode === 'circle') rebuildPattern(); });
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
  const run = shared.fontInstance.layout(text);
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
      glyphBoxes.push({ left: col0 * step, top: row0 * step, right: (col0 + bm.width) * step, bottom: (row0 + bm.rows) * step });
    }
  }
}

// True for glyphs that stand for whitespace only (space, tab, NBSP, …):
// they end a word in addLineHintedCells.
function isWhitespaceGlyph(glyph) {
  const cps = glyph.codePoints;
  return !!(cps && cps.length && cps.every((cp) => /\s/u.test(String.fromCodePoint(cp))));
}

// Occupied cells -> dots (cell centres), skipping cells whose
// centre is off the canvas.
function dotsFromCells(cells, step) {
  const w = shared.p5.width, h = shared.p5.height;
  const r = params.diameter / 2;
  for (const key of cells) {
    const comma = key.indexOf(',');
    const x = (Number(key.slice(0, comma)) + 0.5) * step;
    const y = (Number(key.slice(comma + 1)) + 0.5) * step;
    if (x < 0 || y < 0 || x >= w || y >= h) continue;
    dots.push({ x, y, r });
  }
}

// dots pre-rendered into an offscreen p5.Graphics (same size and
// pixelDensity as the main canvas), so a frame is one drawImage instead of
// thousands of p.circle calls. Repainted only after a rebuild or a text
// colour change.
let dotsLayer = null;
function renderDotsLayer() {
  if (!shared.p5) return;
  const g = dotsLayer = clearedLayer(dotsLayer);
  if (!dots.length) return;
  g.noStroke();
  g.fill(state.textColor);
  for (const d of dots) g.circle(d.x, d.y, d.r * 2);
}

// Debug overlay (DEBUG_GRID): the grid lines through the nodes
// (k * step), a dot at every cell centre ((k + 0.5) * step) and a faint
// frame around each glyph's bitmap. Drawn with the native context in
// CSS px.
function drawCircleDebug(p) {
  const ctx = p.drawingContext;
  const w = p.width, h = p.height;
  const step = params.diameter + params.gap;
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
  for (const b of glyphBoxes) {
    ctx.strokeRect(b.left, b.top, b.right - b.left, b.bottom - b.top);
  }
  ctx.restore();
}
