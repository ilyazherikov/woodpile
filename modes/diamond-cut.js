// =============================================================
// modes/diamond-cut.js
// Diamond mode: cuts the shifted text into pieces for the physics step.
// Pure geometry (no DOM, no app state): modes/diamond.js passes in the glyphs, the
// grid and the zones, and gets items for initPhysics(..., 'poly') back.
//
// Path booleans come from paper.js and the collision shapes from poly-decomp.
// Both are classic scripts in vendor/, loaded on the first loadCutter() call.
// =============================================================
import { polyCollision } from '../physics.js';

// Overlap (px) between neighbouring zones INSIDE a cell, so that merging them
// never has to deal with exactly coincident edges.
const ZONE_OVERLAP = 0.01;
const MIN_PIECE_AREA = 1;      // px²; smaller islands are dropped
const BORDER_EPS = 2e-3;       // px; how close to a cell border counts as on it
const FLATTEN_TOLERANCE = 0.25; // px; collision outline vs the real curve
// The collision outline is inset by this much (px), so that neighbours neither
// touch nor overlap at the start. Tried in this order (see collisionShape).
const COLLISION_INSETS = [0.3, 0.15, 0.05];
const BATCH_MS = 10;           // work this long, then let the page breathe

let paper = null; // the paper.js scope once loaded
let loading = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = new URL(src, import.meta.url).href;
    el.onload = resolve;
    el.onerror = () => reject(new Error(`Can't load ${src}`));
    document.head.appendChild(el);
  });
}

// Load paper.js and poly-decomp (once). Rejects if either fails.
export function loadCutter() {
  loading ??= (async () => {
    await Promise.all([
      loadScript('../vendor/paper/paper-core.min.js'),
      loadScript('../vendor/poly-decomp/decomp.min.js'),
    ]);
    if (!window.paper || !window.decomp) throw new Error('Diamond libraries are missing');
    // A project without an element: paper.js keeps a private 1x1 canvas that is
    // never added to the page, and nothing is ever drawn (insertItems off).
    window.paper.setup();
    window.paper.settings.insertItems = false;
    paper = window.paper;
  })();
  return loading;
}

// Cut the text into pieces. A piece is one connected island of ink inside one
// grid cell, after the shift.
//   glyphs:  [{ id, path, x, y }] fontkit outlines, origin at canvas (x, y)
//   scale:   font units -> px
//   grid:    diamondGrid() result;  distance: its D
//   zones:   diamondZones() result
//   overlap: px the visual shape is expanded over the cell borders
//   isCurrent(): checked between batches; false abandons the work
// Resolves to initPhysics 'poly' items [{ x, y, parts, hull, visual }], where
// visual is { d, path }: SVG path data relative to x/y and its Path2D. Null if
// abandoned.
export async function diamondPieces({ glyphs, scale, grid, distance, zones, overlap, isCurrent }) {
  let batchStart = performance.now();
  const pause = async () => {
    if (performance.now() - batchStart < BATCH_MS) return true;
    await new Promise((resolve) => setTimeout(resolve));
    batchStart = performance.now();
    return isCurrent();
  };

  // 1. Every glyph -> its fragments per cell, moved to where the shift puts
  // them. Glyphs are cut along ex first, then each strip along ey.
  const cells = new Map(); // "i,j" -> { i, j, fragments }
  const outlines = new Map(); // glyph id -> resolved outline, font units
  for (const glyph of glyphs) {
    let outline = outlines.get(glyph.id);
    if (!outline) outlines.set(glyph.id, outline = resolvedOutline(glyph.path));
    const shape = outline.clone();
    shape.transform(new paper.Matrix(scale, 0, 0, -scale, glyph.x, glyph.y));
    const range = gridRange(grid, shape.bounds);
    const strips = new Map();
    for (const zone of zones) {
      // Where the zone's content comes from: its range minus the shift. Only
      // sides on an inner zone border get the overlap.
      const e = ZONE_OVERLAP / distance;
      const u0 = zone.u0 - zone.su - (zone.u0 > 0 ? e : 0);
      const u1 = zone.u1 - zone.su + (zone.u1 < 1 ? e : 0);
      const v0 = zone.v0 - zone.sv - (zone.v0 > 0 ? e : 0);
      const v1 = zone.v1 - zone.sv + (zone.v1 < 1 ? e : 0);
      for (let i = Math.floor(range.iMin - u1) ; i <= range.iMax - u0; i++) {
        const stripKey = `${i}|${zone.u0}`;
        let strip = strips.get(stripKey);
        if (!strip) {
          strip = cut(shape, grid, i + u0, i + u1, range.jMin - 1, range.jMax + 1);
          strips.set(stripKey, strip);
          if (!(await pause())) return null;
        }
        if (strip.isEmpty()) continue;
        const { jMin, jMax } = gridRange(grid, strip.bounds);
        for (let j = Math.floor(jMin - v1); j <= jMax - v0; j++) {
          const fragment = cut(strip, grid, range.iMin - 1, range.iMax + 1, j + v0, j + v1);
          if (!(await pause())) return null;
          if (fragment.isEmpty()) continue;
          fragment.translate(new paper.Point(zone.dx, zone.dy));
          const key = `${i},${j}`;
          if (!cells.has(key)) cells.set(key, { i, j, fragments: [] });
          cells.get(key).fragments.push(fragment);
        }
      }
    }
  }

  // 2. Every cell: merge the fragments, split into islands, build the items.
  const items = [];
  for (const { i, j, fragments } of cells.values()) {
    for (const island of islands(mergeFragments(fragments))) {
      const item = makeItem(island, { i, j, grid, distance, overlap });
      if (item) items.push(item);
    }
    if (!(await pause())) return null;
  }
  return isCurrent() ? items : null;
}

// A glyph as a paper.js path, overlapping contours merged (nonzero rule).
function resolvedOutline(path) {
  const out = new paper.CompoundPath({ fillRule: 'nonzero' });
  for (const { command, args } of path.commands) {
    if (command === 'bezierCurveTo') out.cubicCurveTo(...args);
    else out[command](...args); // moveTo, lineTo, quadraticCurveTo, closePath
  }
  for (const child of out.children) child.closed = true;
  return out.unite();
}

// Extent of paper.js bounds in grid coordinates.
function gridRange({ ex, ey, origin }, { left, top, right, bottom }) {
  const det = ex.x * ey.y - ex.y * ey.x;
  const is = [], js = [];
  for (const [x, y] of [[left, top], [right, top], [left, bottom], [right, bottom]]) {
    const dx = x - origin.x, dy = y - origin.y;
    is.push((dx * ey.y - dy * ey.x) / det);
    js.push((ex.x * dy - ex.y * dx) / det);
  }
  return { iMin: Math.min(...is), iMax: Math.max(...is), jMin: Math.min(...js), jMax: Math.max(...js) };
}

// The part of `shape` inside a grid-coordinate parallelogram.
function cut(shape, { ex, ey, origin }, i0, i1, j0, j1) {
  const at = (i, j) => [origin.x + i * ex.x + j * ey.x, origin.y + i * ex.y + j * ey.y];
  const window = new paper.Path({ segments: [at(i0, j0), at(i1, j0), at(i1, j1), at(i0, j1)], closed: true });
  return shape.intersect(window);
}

// Unite the fragments that may touch; the others are kept as they are.
function mergeFragments(fragments) {
  const groups = [];
  for (const shape of fragments) {
    let group = { shapes: [shape], bounds: shape.bounds };
    for (let k = groups.length - 1; k >= 0; k--) {
      if (!groups[k].bounds.intersects(group.bounds, 1e-6)) continue;
      const [other] = groups.splice(k, 1);
      group = { shapes: [...other.shapes, ...group.shapes], bounds: other.bounds.unite(group.bounds) };
      k = groups.length; // the bounds grew: check the rest again
    }
    groups.push(group);
  }
  return groups.map(({ shapes }) => shapes.reduce((a, b) => a.unite(b)));
}

// Split boolean results into islands: [[outer, ...holes]] of paper.js Paths.
// Results are oriented: outer contours clockwise, holes counter-clockwise.
function islands(shapes) {
  const out = [];
  for (const shape of shapes) {
    const contours = (shape.children || [shape]).filter((c) => c.segments.length > 1);
    const outers = contours.filter((c) => c.clockwise)
      .sort((a, b) => Math.abs(a.area) - Math.abs(b.area))
      .map((c) => [c]);
    for (const hole of contours) {
      if (hole.clockwise) continue;
      // The smallest outer contour around it.
      const p = hole.getPointAt(hole.length / 2);
      const owner = outers.find(([o]) => o.bounds.contains(hole.bounds) && o.contains(p));
      if (owner) owner.push(hole);
    }
    out.push(...outers);
  }
  return out;
}

function makeItem(contours, cell) {
  const area = contours.reduce((sum, c) => sum + c.area, 0);
  if (Math.abs(area) < MIN_PIECE_AREA) return null;
  const outline = flatten(contours[0]);
  const collision = collisionShape(outline);
  if (!collision) return null;
  const d = contours.map((c) => pathData(c, cell, collision)).join('');
  return { ...collision, visual: { d, path: new Path2D(d) } };
}

// Collision shape for a piece's outline. Where the outline is thinner than
// twice the inset, the inset one crosses itself: it's split at the crossings
// and only the loops that didn't turn inside out are kept. If nothing is left,
// a smaller inset is tried; the convex hull is the last resort.
function collisionShape(outline) {
  let hull = null;
  for (const by of COLLISION_INSETS) {
    const shape = inset(outline, by);
    let collision = null;
    if (signedArea(shape) * signedArea(outline) > 0) collision = polyCollision([shape]);
    if (!collision || collision.hull) {
      hull ??= collision;
      const loops = validLoops(shape, Math.sign(signedArea(outline)));
      collision = loops.length ? polyCollision(loops) : null;
    }
    if (collision && !collision.hull) return collision;
  }
  return hull || polyCollision([outline]);
}

// Split a self-crossing polygon into simple loops, keeping those that still
// run in the original direction (`sign`) and aren't specks.
function validLoops(pts, sign) {
  const path = new paper.Path({ segments: pts.map((p) => [p.x, p.y]), closed: true });
  const resolved = path.resolveCrossings();
  return (resolved.children || [resolved])
    .map((loop) => loop.segments.map(({ point }) => ({ x: point.x, y: point.y })))
    .filter((loop) => loop.length > 2 && signedArea(loop) * sign > 0.1);
}

// SVG path data of one contour, relative to `centre`, native curves kept.
// Stretches lying on the cell's borders are pushed outward by `overlap`.
function pathData(contour, { i, j, grid, distance, overlap }, centre) {
  const { ex, ey, origin } = grid;
  const det = ex.x * ey.y - ex.y * ey.x;
  const side = Math.hypot(ex.x, ex.y);
  const eps = BORDER_EPS / distance;
  // Cell borders: which coordinate is constant, its value, outward normal.
  const nu = { x: ey.y / side, y: -ey.x / side };  // towards larger u
  const nv = { x: -ex.y / side, y: ex.x / side };  // towards larger v
  const borders = [
    { axis: 'u', at: 0, sign: -1, n: nu }, { axis: 'u', at: 1, sign: 1, n: nu },
    { axis: 'v', at: 0, sign: -1, n: nv }, { axis: 'v', at: 1, sign: 1, n: nv },
  ];
  const segs = contour.segments.map((s) => {
    const dx = s.point.x - origin.x, dy = s.point.y - origin.y;
    return {
      x: s.point.x, y: s.point.y, in: s.handleIn, out: s.handleOut,
      u: (dx * ey.y - dy * ey.x) / det - i, v: (ex.x * dy - ex.y * dx) / det - j,
    };
  });
  const n = segs.length;
  const straight = (a, b) => a.out.isZero() && b.in.isZero();
  const borderOf = (a, b) => (straight(a, b) && borders.find(({ axis, at }) =>
    Math.abs(a[axis] - at) < eps && Math.abs(b[axis] - at) < eps)) || null;
  const edges = segs.map((s, k) => borderOf(s, segs[(k + 1) % n]));

  const f = (v) => String(Number(v.toFixed(3)));
  const pt = (x, y) => `${f(x - centre.x)} ${f(y - centre.y)}`;
  const pushed = (s, b) => pt(s.x + b.sign * overlap * b.n.x, s.y + b.sign * overlap * b.n.y);
  let d = '';
  const lineTo = (p) => { d += (d ? 'L' : 'M') + p; };
  for (let k = 0; k < n; k++) {
    const s = segs[k];
    const before = edges[(k + n - 1) % n], after = edges[k];
    if (!before) {
      const prev = segs[(k + n - 1) % n];
      if (k > 0 && !straight(prev, s)) d += curveTo(prev, s, pt);
      else lineTo(pt(s.x, s.y));
      if (after) lineTo(pushed(s, after));
    } else if (!after) {
      lineTo(pushed(s, before));
      lineTo(pt(s.x, s.y));
    } else if (before.axis === after.axis) {
      lineTo(pushed(s, before));
    } else {
      // A cell corner: where the two pushed borders meet.
      const u = before.axis === 'u' ? before : after;
      const v = before.axis === 'u' ? after : before;
      const e = overlap / distance;
      lineTo(pt(
        s.x + e * (u.sign * ex.x + v.sign * ey.x),
        s.y + e * (u.sign * ex.y + v.sign * ey.y)
      ));
    }
  }
  // Closing edge: only a curve needs drawing.
  if (!edges[n - 1] && !straight(segs[n - 1], segs[0])) d += curveTo(segs[n - 1], segs[0], pt);
  return d + 'Z';
}

function curveTo(a, b, pt) {
  return `C${pt(a.x + a.out.x, a.y + a.out.y)} ${pt(b.x + b.in.x, b.y + b.in.y)} ${pt(b.x, b.y)}`;
}

// A closed paper.js Path as a polygon [{x, y}] without duplicate or
// (nearly) collinear points.
function flatten(contour) {
  const pts = [];
  for (const curve of contour.curves) {
    const { point1: a, point2: b, handle1, handle2 } = curve;
    pts.push({ x: a.x, y: a.y });
    if (curve.isStraight()) continue;
    // Chord error of a cubic split into n parts is at most |second
    // difference| * 6 / (8 * n²).
    const c1 = a.add(handle1), c2 = b.add(handle2);
    const dd = Math.max(
      a.subtract(c1.multiply(2)).add(c2).length,
      c1.subtract(c2.multiply(2)).add(b).length
    );
    const n = Math.ceil(Math.sqrt((0.75 * dd) / FLATTEN_TOLERANCE));
    for (let k = 1; k < n; k++) {
      const p = curve.getPointAtTime(k / n);
      pts.push({ x: p.x, y: p.y });
    }
  }
  // Drop points closer than 0.05 px to the line through their neighbours.
  let changed = true;
  while (changed && pts.length > 3) {
    changed = false;
    for (let k = 0; k < pts.length && pts.length > 3; k++) {
      const a = pts[(k + pts.length - 1) % pts.length], b = pts[k], c = pts[(k + 1) % pts.length];
      const len = Math.hypot(c.x - a.x, c.y - a.y);
      const off = Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / (len || 1);
      if (off < 0.05 || Math.hypot(b.x - a.x, b.y - a.y) < 0.05) { pts.splice(k--, 1); changed = true; }
    }
  }
  return pts;
}

function signedArea(pts) {
  return pts.reduce((sum, a, k) => {
    const b = pts[(k + 1) % pts.length];
    return sum + (a.x * b.y - a.y * b.x) / 2;
  }, 0);
}

// Move every edge of a polygon inward by `by`. Fine for the tiny distances
// used here; collisionShape handles very thin parts turning inside out.
function inset(pts, by) {
  const n = pts.length;
  const s = Math.sign(signedArea(pts)) * by;
  const normal = (a, b) => {
    const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    return { x: -(b.y - a.y) / l, y: (b.x - a.x) / l };
  };
  return pts.map((p, k) => {
    const n1 = normal(pts[(k + n - 1) % n], p), n2 = normal(p, pts[(k + 1) % n]);
    // Miter: both edges move by `by`; limited at very sharp corners.
    const m = s / Math.max(0.1, 1 + n1.x * n2.x + n1.y * n2.y);
    return { x: p.x + (n1.x + n2.x) * m, y: p.y + (n1.y + n2.y) * m };
  });
}
