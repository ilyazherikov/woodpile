// =============================================================
// freetype.js
// FreeType: hinted 1-bit glyph bitmaps, one bit per dot (Circle mode).
// =============================================================
import { state, shared, DEBUG_GRID } from './state.js';
import { createDiagonalTidier } from './freetype-diagonals.js';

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
let ftTidier = null;         // evens out diagonals; for ftFace at ftAxesKey, made on first use
let ftInitFailed = false;    // init failed: Circle mode shows an error, no dots

export function loadFreeType() {
  if (!ftPromise) {
    ftPromise = (async () => {
      const t0 = performance.now();
      const mod = await import('../vendor/freetype/index.mjs');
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

// Build the face for fontBytes if it isn't the current one.
export function syncFreeTypeFace() {
  if (!ft || ftFaceBytes === shared.fontBytes) return;
  disposeFreeTypeFace();
  try {
    ftFace = ft.newFace(shared.fontBytes);
    ftFaceBytes = shared.fontBytes;
  } catch (err) {
    console.error('[FreeType] face creation failed', err);
    ftFace = null;
    ftFaceBytes = shared.fontBytes; // don't retry the same bytes on every call
    return;
  }
  applyFreeTypeAxes();
}

export function disposeFreeTypeFace() {
  if (ftFace) ftFace.destroy();
  ftFace = null;
  ftFaceBytes = null;
  ftAxesKey = '';
  ftPpem = 0;
  ftTidier = null;
  ftGlyphCache.clear();
}

// Apply state.axes to the face (FT_Set_Var_Design_Coordinates, axes in
// fvar order = fontkit's variationAxes key order; 16.16 fixed point).
export function applyFreeTypeAxes() {
  if (!ftFace || ftFaceBytes !== shared.fontBytes || !shared.font) return;
  const axes = shared.font.variationAxes ? Object.entries(shared.font.variationAxes) : [];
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
  ftTidier = null;
  ftGlyphCache.clear();
}

// Hinted 1-bit bitmap of one glyph (fontkit glyph id) at `ppem`, rendered
// with FreeType's autohinter: LOAD_TARGET_MONO | LOAD_FORCE_AUTOHINT,
// RENDER_MODE_MONO. Glyphs with diagonal strokes are then replaced by a
// cleaner variant (freetype-diagonals.js). Returns null until FreeType +
// face are ready.
//   bits:  packed rows, MSB first, `pitch` bytes per row (top row first);
//          pixel (x, y) is set iff bits[y * pitch + (x >> 3)] & (0x80 >> (x & 7))
//   width, rows: bitmap size in pixels (FreeType gives empty glyphs,
//          e.g. space, a blank 1x1 bitmap)
//   left:  bitmap_left — x of column 0 relative to the glyph origin
//   top:   bitmap_top  — rows above the baseline of row 0 (y up)
//   advance: hinted advance width in whole pixels (round(advance.x / 64))
//   lsbDelta, rsbDelta: the autohinter's side-bearing shifts (26.6), for
//          FreeType's usual inter-glyph correction (see addLineHintedCells)
export function getHintedGlyph(glyphId, ppem) {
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
    // sizeof guards below don't catch fields moving within the struct.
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
    if (ft.offsets.FT_GlyphSlotRec.sizeof === 160) res = withTidyDiagonals(res, glyphId, ppem);
  } catch (err) {
    console.warn('[FreeType] glyph', glyphId, err);
    res = null;
  }
  ftGlyphCache.set(key, res);
  return res;
}

// `glyph` (a getHintedGlyph result) with its bitmap swapped for the tidier's,
// if it has one. The advance and side-bearing deltas stay the hinted ones.
function withTidyDiagonals(glyph, glyphId, ppem) {
  let tidy;
  try {
    ftTidier ??= createDiagonalTidier(ft, FT, ftFace);
    tidy = ftTidier.tidy(glyphId, ppem);
  } catch (err) {
    console.warn('[FreeType] tidying glyph', glyphId, err);
    return glyph;
  }
  if (!tidy) return glyph;
  const { rows, left, top } = tidy;
  const width = rows[0].length, pitch = Math.ceil(width / 8);
  const bits = new Uint8Array(pitch * rows.length);
  rows.forEach((row, y) => row.forEach((dot, x) => {
    // noinspection JSBitwiseOperatorUsage
    if (dot) bits[y * pitch + (x >> 3)] |= 0x80 >> (x & 7);
  }));
  return { ...glyph, bits, pitch, width, rows: rows.length, left, top };
}

// What Circle mode needs to know about the engine.
export const freeTypeReady = () => !!ft;
export const freeTypeFailed = () => ftInitFailed;
export const hasFreeTypeFace = () => !!ftFace;
// FreeType runs, but couldn't open the current font.
export const freeTypeFaceFailed = () =>
  !!(ft && shared.fontBytes && ftFaceBytes === shared.fontBytes && !ftFace);
