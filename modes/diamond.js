// =============================================================
// modes/diamond.js
// Diamond mode: the text cut along a diamond grid, every cell's content shifted.
// See modes/index.js for what each member of `diamond` does.
// =============================================================
import { state, shared, GUIDE_ALPHA } from '../state.js';
import { eachGlyphOutline } from '../text-layout.js';
import { clearedLayer } from './layer.js';
import { diamondGrid, diamondRange, diamondCellsInBox, diamondZones } from './diamond-grid.js';
import { loadCutter, diamondPieces } from './diamond-cut.js';

const diamondError = document.getElementById('diamond-error');
const diamondErrorDetail = document.getElementById('diamond-error-detail');

const GRID_LINE_WIDTH = 0.5; // px
// How far (px) every clip parallelogram is expanded outward,
// so antialiasing leaves no hairline gaps between neighbouring pieces.
const SEAM_OVERLAP = 0.4;

const params = {
  distance: null, // px between neighbouring parallel grid lines (perpendicular)
  angle: null,    // rhombus top/bottom corner angle in degrees
  shiftX: null,   // cell content shift along ex, % of the cell
  shiftY: null,   // cell content shift along ey, % of the cell
  showGrid: null, // grid overlay visible
};

let textPath = null;   // Path2D of all glyph outlines (null = no ink)
let textBox = null;    // { left, top, right, bottom } around that path
let glyphs = [];       // [{ id, path, x, y }] the glyphs in that path
let cutter = 'idle';   // cutting libraries: 'idle' | 'loading' | 'ready' | 'failed'
let cutFailed = false; // the last cut failed (until something changes)
let cutting = false;   // "Go to physics" is cutting the text into pieces
let syncExpandBtn = null; // from app.js

export const diamond = {
  params,
  sliders: {
    distance: 'diamondDistance', angle: 'diamondAngle',
    shiftX: 'diamondShiftX', shiftY: 'diamondShiftY',
  },
  toggles: { showGrid: 'diamondShowGrid' },
  physics: {
    mouseForceScale: { min: 0.1, max: 2.0, value: 1.0 },
    brushSize: { min: 10, max: 150, value: 90 },
  },
  shape: 'poly',

  init(hooks) { syncExpandBtn = hooks.syncExpandBtn; },
  enter() { ensureCutter(); },

  leave() {
    clearCutError();
    textPath = null;
    textBox = null;
    glyphs = [];
  },

  // Glyph outlines -> one Path2D with native curves. Cutting it into pieces
  // waits for "Go to physics".
  rebuild() {
    diamond.leave();
    eachGlyphOutline((path, tf, id) => {
      textPath ??= new Path2D();
      textBox ??= { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
      addGlyphToPath2D(path, tf, textPath, textBox);
      glyphs.push({ id, path, ...tf(0, 0) });
    });
    syncExpandBtn(); // enabled only when there is ink
  },

  // The settings don't change the text path, so no rebuild: draw() repaints
  // the text layer when its inputs change (drawDiamondText) and computes the
  // grid every frame (drawDiamondGrid).
  paramChanged() { clearCutError(); },

  // Needs ink and the cutting libraries, and is off while the text is being cut.
  canExpand: () => !!textPath && cutter === 'ready' && !cutting,
  makeItems: cutText,

  draw(p) {
    drawDiamondText(p);
    if (params.showGrid) drawDiamondGrid(p); // guide, on top of the text
  },

  // One cached Path2D per piece, relative to its body's position.
  drawBodies(p, bodies) {
    const ctx = p.drawingContext;
    ctx.save();
    ctx.fillStyle = state.textColor;
    for (const b of bodies) {
      ctx.save();
      ctx.translate(b.x, b.y);
      ctx.rotate(b.angle);
      ctx.fill(b.visual.path, 'nonzero');
      ctx.restore();
    }
    ctx.restore();
  },

  bodyToSvg: (b, fill) =>
    `<path d="${b.visual.d}" fill="${fill}" ` +
    `transform="translate(${b.x.toFixed(2)} ${b.y.toFixed(2)}) ` +
    `rotate(${((b.angle * 180) / Math.PI).toFixed(2)})" />`,
};

// Cut the text in batches. Null if it failed (with an error notice), or if
// the text, font, mode or a setting changed meanwhile (then stay in Step 1).
async function cutText() {
  if (cutting || cutter !== 'ready' || !textPath) return null;
  const path = textPath;        // replaced by every rebuild
  const key = diamondGeometryKey();
  const isCurrent = () => state.mode === 'diamond' && !state.expanded &&
    textPath === path && diamondGeometryKey() === key;
  cutting = true;
  syncExpandBtn();
  let pieces = null; // stays null if abandoned
  let failed = false;
  try {
    const grid = diamondGrid(shared.p5.width, shared.p5.height, params.distance, params.angle);
    pieces = await diamondPieces({
      glyphs,
      scale: state.fontSize / (shared.fontInstance.unitsPerEm || shared.font.unitsPerEm),
      grid,
      distance: params.distance,
      zones: diamondZones(params.shiftX / 100, params.shiftY / 100, grid),
      overlap: SEAM_OVERLAP,
      isCurrent,
    });
  } catch (err) {
    console.error('[Diamond] cutting failed', err);
    failed = true;
  } finally {
    cutting = false;
    syncExpandBtn();
  }
  if (pieces?.length) return pieces;
  // No error if the cut was abandoned because something changed.
  if ((failed || pieces) && isCurrent()) {
    cutFailed = true;
    updateDiamondError();
  }
  return null;
}

// Diamond-mode error notice: the libraries didn't load (stays until a
// reload), or the last cut failed.
function updateDiamondError() {
  const loadFailed = cutter === 'failed';
  diamondError.hidden = !loadFailed && !cutFailed;
  if (!diamondError.hidden) {
    diamondErrorDetail.textContent = loadFailed
      ? 'The cutting tools didn’t load. Reload the page to try again. Line and Circle modes still work.'
      : 'This text couldn’t be cut into pieces. Try another font or different grid settings.';
  }
}

// Called by every rebuild (text, font, mode, new attempt) and by the
// Diamond controls, which don't rebuild.
function clearCutError() {
  if (!cutFailed) return;
  cutFailed = false;
  updateDiamondError();
}

// Load the cutting libraries the first time Diamond mode is used.
function ensureCutter() {
  if (cutter !== 'idle') return;
  cutter = 'loading';
  loadCutter().then(() => {
    cutter = 'ready';
  }, (err) => {
    console.error('[Diamond] loading the cutting libraries failed', err);
    cutter = 'failed';
    updateDiamondError();
  }).then(syncExpandBtn);
}

// Append a fontkit glyph Path to a Path2D, mapping every point through
// `tf` like Line mode's pushGlyphPolygons, but keeping the native curves (exact,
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

// The text with every grid cell's content shifted, pre-rendered offscreen
// like the dots layer. Checked once per frame and repainted only when one
// of its inputs changed, so several slider events within one frame cost
// one repaint.
let diamondLayer = null;
let diamondLayerPath = null; // the textPath it was painted from
let diamondLayerKey = '';    // ...and every other input
function drawDiamondText(p) {
  if (!textPath) return;
  const key = [diamondGeometryKey(), state.textColor, p.pixelDensity()].join('|');
  if (diamondLayerPath !== textPath || diamondLayerKey !== key) {
    diamondLayer = clearedLayer(diamondLayer);
    paintDiamondText(diamondLayer.drawingContext, p.width, p.height);
    diamondLayerPath = textPath;
    diamondLayerKey = key;
  }
  p.drawingContext.drawImage(diamondLayer.elt, 0, 0, p.width, p.height);
}

// Everything the shifted cells depend on besides the text itself.
function diamondGeometryKey() {
  return [
    params.distance, params.angle, params.shiftX, params.shiftY,
    shared.p5.width, shared.p5.height,
  ].join('|');
}

// One pass per zone: clip to that zone in all cells at once, then fill the
// whole text once, moved by the zone's offset.
function paintDiamondText(ctx, w, h) {
  const grid = diamondGrid(w, h, params.distance, params.angle);
  const { ex, ey, origin } = grid;
  const zones = diamondZones(params.shiftX / 100, params.shiftY / 100, grid);
  ctx.save();
  ctx.fillStyle = state.textColor;
  if (zones.length === 1) { // unshifted: the plain text
    ctx.fill(textPath, 'nonzero');
    ctx.restore();
    return;
  }
  const cells = diamondCellsInBox(grid, textBox);
  // The overlap in cell coordinates: opposite sides are `distance` apart.
  const e = SEAM_OVERLAP / params.distance;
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
    ctx.fill(textPath, 'nonzero');
    ctx.restore();
  }
  ctx.restore();
}

// Diamond mode: the grid over the whole canvas, in the brush ring's colour and
// opacity but thinner. A visual guide only. Computed from the live canvas size and sliders on
// every frame, so it needs no rebuild.
function drawDiamondGrid(p) {
  const w = p.width, h = p.height;
  const grid = diamondGrid(w, h, params.distance, params.angle);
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
  ctx.lineWidth = GRID_LINE_WIDTH;
  ctx.stroke();
  ctx.restore();
}
