// =============================================================
// freetype-diagonals.js
// Clean diagonals for Circle mode (w, k, x, A, ж …).
//
// The autohinter rounds straight stems to whole dots, but leaves diagonal
// strokes as thick as they are, about 1.3 dots at small sizes. So a row of a
// diagonal gets one dot or two depending on where it falls: strokes look
// lumpy and the two halves of a "w" differ.
//
// For glyphs with diagonal strokes this renders the hinted outline in many
// variants, a bit thinner or thicker and shifted sideways by a fraction of a
// dot, and keeps the best one: even strokes as thick as the font's stems,
// symmetric if the letter is, and true to the original shape. Glyphs without
// diagonals aren't touched.
// =============================================================

const UNIT = 64;            // FreeType outlines are in 1/64 px (px = dots here)
const STEP = 8;             // search step for both the shift and the thickness
const MAX_THINNER = 56, MAX_THICKER = 32;
// Above this size the unevenness is a small part of the stroke.
const MAX_PPEM = 32;
const SHAPE_PPEM = 100;     // size at which a glyph's shape is examined
const DIAGONAL_SLANT = 1.25; // a diagonal's thickness along a row vs a stem's
const STEM_SAMPLES = 'lIHnнп'; // letters the stem thickness is measured on

// Field offsets in wasm32 structs that the wrapper doesn't list (FreeType
// 2.14.3). FT_GlyphSlotRec.outline; then n_contours, n_points (16-bit),
// points, tags, contours (pointers) inside FT_Outline.
const SLOT_OUTLINE = 108;
const OUTLINE = { contours: 0, points: 2, pointsPtr: 4, tagsPtr: 8, contoursPtr: 12 };

// Weights of what makes a variant bad (lower total is better).
const COST = {
  thickness: 1,   // per dot in a stroke that is too thick or too thin there
  asymmetry: 2,   // per dot without its mirror twin
  fidelity: 1.5,  // per dot missing from solid ink or placed outside of it
  extent: 1,      // per dot the glyph's left or right edge moves: keeps the spacing
  change: 0.02,   // per 1/64 px of shift or thickness: prefer to leave as is
};

// A tidier for one face at its current axis values. tidy(glyphId, ppem)
// returns { rows, left, top }, rows being arrays of 0/1, or null if the
// hinted bitmap should be used as it is. Leaves the face at size `ppem`.
export function createDiagonalTidier(ft, FT, face) {
  const m = ft.module;
  const slotFields = ft.offsets.FT_GlyphSlotRec, bitmapFields = ft.offsets.FT_Bitmap;
  const embolden = m.cwrap('FT_Outline_EmboldenXY', 'number', ['number', 'number', 'number']);
  const translate = m.cwrap('FT_Outline_Translate', null, ['number', 'number', 'number']);
  const renderGlyph = m.cwrap('FT_Render_Glyph', 'number', ['number', 'number']);
  const HINTED = FT.LOAD_TARGET_MONO | FT.LOAD_FORCE_AUTOHINT;
  const unitsPerEm = face.info().unitsPerEM;
  const shapes = new Map(); // glyph id -> glyphShape()
  const stems = new Map();  // ppem -> stem thickness in whole dots
  let stemEm = null;        // unhinted stem thickness, em

  // Load a glyph's outline and return its slot.
  function load(glyphId, flags) {
    face.loadGlyph({ index: glyphId, flags, render: false });
    return m.getValue(face.ptr + ft.offsets.FT_FaceRec.glyph, 'i32');
  }

  // Render the outline in `slot` and hand every pixel to read(value, x, y).
  // Returns the bitmap's geometry.
  function render(slot, mode, read) {
    if (renderGlyph(slot, mode)) throw new Error('FT_Render_Glyph failed');
    const at = (field) => m.getValue(slot + slotFields.bitmap + bitmapFields[field], 'i32');
    const height = at('rows'), width = at('width'), pitch = Math.abs(at('pitch')), data = at('buffer');
    const mono = mode === FT.RENDER_MODE_MONO;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        // noinspection JSBitwiseOperatorUsage
        read(mono
          ? (m.HEAPU8[data + y * pitch + (x >> 3)] >> (7 - (x & 7))) & 1
          : m.HEAPU8[data + y * pitch + x] / 255, x, y);
      }
    }
    return {
      left: m.getValue(slot + slotFields.bitmap_left, 'i32'),
      top: m.getValue(slot + slotFields.bitmap_top, 'i32'),
    };
  }

  // 1-bit bitmap of a glyph, its outline `thicker` (1/64 px, negative =
  // thinner, evenly on both sides) and moved right by `shift` (1/64 px).
  function monoBitmap(glyphId, flags, shift = 0, thicker = 0) {
    const slot = load(glyphId, flags);
    if (thicker) embolden(slot + SLOT_OUTLINE, thicker, 0);
    translate(slot + SLOT_OUTLINE, shift - thicker / 2, 0); // embolden grows to the right only
    const rows = [];
    const { left, top } = render(slot, FT.RENDER_MODE_MONO, (v, x, y) => { (rows[y] ??= [])[x] = v; });
    return trim({ rows, left, top });
  }

  // How much of each pixel the hinted outline covers (0..1):
  // { rows, left, top } like the bitmaps.
  function coverage(glyphId, shift) {
    const slot = load(glyphId, HINTED);
    translate(slot + SLOT_OUTLINE, shift, 0);
    const rows = [];
    const { left, top } = render(slot, FT.RENDER_MODE_NORMAL, (v, x, y) => { (rows[y] ??= [])[x] = v; });
    return { rows, left, top };
  }

  // Does the glyph have diagonal strokes and straight vertical ones, and is
  // it symmetric? Read from its original outline.
  function glyphShape(glyphId) {
    const outline = load(glyphId, FT.LOAD_NO_SCALE) + SLOT_OUTLINE;
    const contours = m.getValue(outline + OUTLINE.contours, 'i16');
    const points = m.getValue(outline + OUTLINE.pointsPtr, 'i32');
    const tags = m.getValue(outline + OUTLINE.tagsPtr, 'i32');
    const ends = m.getValue(outline + OUTLINE.contoursPtr, 'i32');
    // noinspection JSBitwiseOperatorUsage
    const onCurve = (i) => m.HEAPU8[tags + i] & 1;
    const coord = (i, axis) => m.getValue(points + 8 * i + 4 * axis, 'i32');
    let diagonal = false;
    // Vertical edge length at each x, em. Summed, because joining strokes
    // split a stem's edge into short pieces (the middle one of ж).
    const edges = new Map();
    for (let c = 0, first = 0; c < contours; c++) {
      // noinspection JSBitwiseOperatorUsage
      const last = m.getValue(ends + 2 * c, 'i16') & 0xffff;
      for (let i = first; i <= last; i++) {
        const next = i === last ? first : i + 1;
        if (!onCurve(i) || !onCurve(next)) continue; // curves aren't strokes to straighten
        const dx = Math.abs(coord(next, 0) - coord(i, 0)), dy = Math.abs(coord(next, 1) - coord(i, 1));
        const length = Math.hypot(dx, dy) / unitsPerEm; // em
        const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
        if (angle > 8 && angle < 82 && length > 0.15) diagonal = true;
        if (angle > 88) edges.set(coord(i, 0), (edges.get(coord(i, 0)) || 0) + length);
      }
      first = last + 1;
    }
    if (!diagonal) return { diagonal };
    const vertical = Math.max(0, ...edges.values()) > 0.3;
    face.setPixelSize(SHAPE_PPEM);
    const { rows } = monoBitmap(glyphId, FT.LOAD_NO_HINTING);
    // The axis may lie a pixel off the bitmap's middle.
    const off = Math.min(...[-1, 0, 1].map((shift) => asymmetry(rows, shift)));
    return { diagonal, vertical, symmetric: off / countDots(rows) < 0.1 };
  }

  // Typical stroke thickness of the font's stems, in px at `ppem`.
  function measureStem(ppem, flags) {
    face.setPixelSize(ppem);
    const found = [];
    for (const char of STEM_SAMPLES) {
      const id = face.charIndex(char.codePointAt(0));
      const { rows } = id ? monoBitmap(id, flags) : { rows: [] };
      if (rows.length) found.push(median(dotThickness(rows)));
    }
    return found.length ? median(found) : null;
  }

  function search(glyphId, ppem) {
    if (!shapes.has(glyphId)) shapes.set(glyphId, glyphShape(glyphId));
    const { diagonal, vertical, symmetric } = shapes.get(glyphId);
    if (!diagonal) return null;
    if (!stems.has(ppem)) stems.set(ppem, measureStem(ppem, HINTED));
    stemEm ??= (measureStem(SHAPE_PPEM, FT.LOAD_NO_HINTING) ?? 0) / SHAPE_PPEM;
    const target = stems.get(ppem);
    if (!target || !stemEm) return null; // no Latin or Cyrillic letters to measure

    face.setPixelSize(ppem);
    const hinted = monoBitmap(glyphId, HINTED);
    if (!hinted.rows.length) return null;
    const hintedStems = countStems(hinted.rows, target);
    // Thickness range: from slightly under the target to the target. Thinner
    // than that, strokes start losing their ends.
    const natural = stemEm * ppem * DIAGONAL_SLANT;
    const toStep = (px) => Math.ceil((px * UNIT) / STEP) * STEP;
    const thinnest = Math.max(-MAX_THINNER, Math.min(0, toStep(target - 0.3 - natural)));
    const thickest = Math.min(MAX_THICKER, Math.max(0, toStep(target - natural) - STEP));

    let best = null, bestCost = Infinity;
    for (let shift = -UNIT / 2; shift < UNIT / 2; shift += STEP) {
      const ink = coverage(glyphId, shift);
      for (let thicker = thinnest; thicker <= thickest; thicker += STEP) {
        // Hinted stems fill whole dots exactly. Within this limit they keep
        // covering the same number of dot centres.
        if (vertical && Math.abs(shift) >= UNIT / 2 - Math.abs(thicker) / 2) continue;
        const rendered = monoBitmap(glyphId, HINTED, shift, thicker);
        // Same top and bottom row as hinted, or the letters won't line up.
        if (rendered.rows.length !== hinted.rows.length || rendered.top !== hinted.top) continue;
        const bitmap = withHintedMarks(rendered, hinted);
        // A symmetric letter may not come out symmetric in any position, so
        // each of its halves mirrored is a variant too.
        const variants = symmetric ? [bitmap, ...mirroredHalves(bitmap)] : [bitmap];
        for (const variant of variants) {
          // The hinter got the straight stems right: never trade them.
          if (countStems(variant.rows, target) !== hintedStems) continue;
          const cost = COST.thickness * dotThickness(variant.rows).reduce((sum, t) => sum + Math.abs(t - target), 0)
            + (symmetric ? COST.asymmetry * asymmetry(variant.rows) : 0)
            + COST.fidelity * infidelity(variant, ink)
            + COST.extent * edgeMoves(variant, hinted)
            + COST.change * (Math.abs(shift) + Math.abs(thicker));
          if (cost < bestCost) { best = variant; bestCost = cost; }
        }
      }
    }
    return best;
  }

  return {
    tidy(glyphId, ppem) {
      if (ppem > MAX_PPEM) return null;
      try {
        return search(glyphId, ppem);
      } finally {
        face.setPixelSize(ppem);
      }
    },
  };
}

// ---- Bitmaps as rows of 0/1 ----

const countDots = (rows) => rows.reduce((sum, row) => sum + row.reduce((a, b) => a + b, 0), 0);

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// Cut empty rows and columns off the edges (no rows left if it's all empty).
function trim({ rows, left, top }) {
  const filled = rows.map((row) => row.includes(1));
  const firstRow = filled.indexOf(true), lastRow = filled.lastIndexOf(true);
  if (firstRow < 0) return { rows: [], left, top };
  const inked = rows.slice(firstRow, lastRow + 1);
  const firstCol = Math.min(...inked.map((row) => row.indexOf(1)).filter((x) => x >= 0));
  const lastCol = Math.max(...inked.map((row) => row.lastIndexOf(1)));
  return {
    rows: inked.map((row) => row.slice(firstCol, lastCol + 1)),
    left: left + firstCol,
    top: top - firstRow,
  };
}

// Stroke thickness at every dot: the shorter of its horizontal and vertical run.
function dotThickness(rows) {
  const out = [];
  const above = []; // per column: [first row, end] of the vertical run found last
  rows.forEach((row, y) => {
    let end = 0, start = 0; // the horizontal run found last
    for (let x = 0; x < row.length; x++) {
      if (!row[x]) continue;
      if (x >= end) { start = x; end = x + 1; while (row[end]) end++; }
      let column = above[x];
      if (!column || y >= column[1]) {
        column = above[x] = [y, y + 1];
        while (rows[column[1]]?.[x]) column[1]++;
      }
      out.push(Math.min(end - start, column[1] - column[0]));
    }
  });
  return out;
}

// Straight vertical stems exactly `width` dots thick, running (almost) the
// full height of the glyph.
function countStems(rows, width) {
  const full = 0.9 * rows.length;
  let stems = 0, thickness = 0;
  for (let x = 0; x <= rows[0].length; x++) {
    let longest = 0, run = 0;
    for (const row of rows) {
      run = row[x] ? run + 1 : 0;
      if (run > longest) longest = run;
    }
    if (longest >= full) { thickness++; continue; }
    if (thickness === width) stems++;
    thickness = 0;
  }
  return stems;
}

// Dots without a twin when mirrored about the middle (moved by shift / 2).
function asymmetry(rows, shift = 0) {
  let dots = 0;
  for (const row of rows) {
    for (let x = -1; x <= row.length; x++) {
      if ((row[x] || 0) !== (row[row.length - 1 - x + shift] || 0)) dots += 0.5;
    }
  }
  return dots;
}

// The left half with its mirror image, and the same for the right half.
function mirroredHalves({ rows, left, top }) {
  const last = rows[0].length - 1;
  const mirrored = (keep) => ({
    rows: rows.map((row) => row.map((_, x) => row[keep(x) ? x : last - x])),
    left, top,
  });
  return [mirrored((x) => x <= last / 2), mirrored((x) => x >= last / 2)];
}

// How far the left and right edges are from another bitmap's, in dots.
function edgeMoves(a, b) {
  const right = ({ rows, left }) => left + rows[0].length;
  return Math.abs(a.left - b.left) + Math.abs(right(a) - right(b));
}

// `bitmap` with its small marks (the breve of й, the dots of ÿ) taken from the
// hinted bitmap: thinning would only take dots away from them. A mark is a
// block of rows, set off by an empty row, under 40% of the glyph's height.
// Both bitmaps have the same top and number of rows.
function withHintedMarks(bitmap, hinted) {
  const marks = [];
  for (let y = 0; y < hinted.rows.length; y++) {
    let end = y;
    while (hinted.rows[end]?.includes(1)) end++;
    if (end > y && end - y < 0.4 * hinted.rows.length) marks.push([y, end]);
    y = Math.max(y, end);
  }
  if (!marks.length) return bitmap;
  const left = Math.min(bitmap.left, hinted.left);
  const right = Math.max(bitmap.left + bitmap.rows[0].length, hinted.left + hinted.rows[0].length);
  const rows = bitmap.rows.map((_, y) => {
    const from = marks.some(([a, b]) => y >= a && y < b) ? hinted : bitmap;
    return Array.from({ length: right - left }, (_, x) => from.rows[y][left + x - from.left] || 0);
  });
  return trim({ rows, left, top: bitmap.top });
}

// Dots missing where the ink is nearly solid, plus dots where there's hardly any.
function infidelity({ rows, left, top }, ink) {
  const dx = left - ink.left, dy = ink.top - top; // bitmap -> ink pixel offsets
  let sum = 0;
  ink.rows.forEach((row, y) => {
    const dots = rows[y - dy];
    for (let x = 0; x < row.length; x++) {
      if (row[x] > 0.7 && !dots?.[x - dx]) sum += (row[x] - 0.7) / 0.3;
    }
  });
  rows.forEach((row, y) => {
    const covered = ink.rows[y + dy];
    for (let x = 0; x < row.length; x++) {
      if (row[x]) sum += Math.max(0, 0.3 - (covered?.[x + dx] ?? 0)) / 0.3;
    }
  });
  return sum;
}
