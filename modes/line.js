// =============================================================
// modes/line.js
// Line mode: the text filled with parallel stripes. See modes/index.js for what
// each member of `line` does.
// =============================================================
import { state } from '../state.js';
import { eachGlyphOutline } from '../text-layout.js';

const params = {
  thickness: null, // line thickness px
  gap: null,       // line gap px
  angle: null,     // pattern rotation in degrees (0 = horizontal)
};

let segments = []; // [{x,y,w,h,angle}] glyph-clipped strokes

export const line = {
  params,
  sliders: { thickness: 'thickness', gap: 'gap', angle: 'angle' },
  physics: {
    mouseForceScale: { min: 0.1, max: 2.0, value: 0.2 },
    brushSize: { min: 10, max: 150, value: 90 },
  },
  shape: 'rect',

  leave() { segments = []; },

  // Glyph outlines -> polygons -> clipped stripes.
  rebuild() {
    const polys = []; // every (variation-applied) glyph contour
    eachGlyphOutline((path, tf) => pushGlyphPolygons(path, tf, polys));
    segments = polys.length ? linesFromPolygons(polys) : [];
  },

  canExpand: () => true,
  makeItems: () => (segments.length ? segments : null),

  draw(p) { drawSegments(p, segments); },
  drawBodies: drawSegments,

  bodyToSvg(b, fill) {
    const x = b.x - b.w / 2;
    const y = b.y - b.h / 2;
    const deg = (b.angle * 180) / Math.PI;
    return `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" ` +
      `width="${b.w.toFixed(2)}" height="${b.h.toFixed(2)}" ` +
      `fill="${fill}" ` +
      `transform="rotate(${deg.toFixed(2)} ${b.x.toFixed(2)} ${b.y.toFixed(2)})" />`;
  },
};

function drawSegments(p, list) {
  p.fill(state.textColor);
  p.noStroke();
  for (const r of list) {
    p.push();
    p.translate(r.x, r.y);
    p.rotate(r.angle);
    p.rect(0, 0, r.w, r.h);
    p.pop();
  }
}

const CURVE_STEPS = 8; // bezier flattening resolution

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

// Intersect the parallel-line pattern with the glyph polygons and
// return one rectangle per visible span: [{x,y,w,h,angle}] where
// x/y is the segment CENTER, w = length, h = thickness, angle in
// radians. Lines run along d = (cos a, sin a) and are stacked along
// the normal n = (-sin a, cos a), spaced (thickness + gap) apart,
// anchored to a fixed grid through the origin so the stripes stay
// stable while editing.
function linesFromPolygons(polys) {
  const rects = [];
  const t = params.thickness;
  const step = t + params.gap;
  const a = (params.angle * Math.PI) / 180;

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
