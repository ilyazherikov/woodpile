// =============================================================
// modes/diamond-grid.js
// Diamond mode: the grid's geometry. Pure functions.
// =============================================================

// Diamond grid: two families of parallel lines, mirrored about the
// vertical axis, forming rhombi. Pure function of its arguments.
//   distance: PERPENDICULAR distance between neighbouring parallel lines
//   angleDeg: the rhombus's top and bottom corner angle
// Returns { ex, ey, origin } in canvas coordinates (y down): ex / ey are
// the cell's edge vectors (up-right / down-right) and origin is the grid
// node at the LEFT corner of cell (0, 0), whose centre is the canvas
// centre. Nodes are origin + i * ex + j * ey; the centre of cell (i, j)
// is origin + (i + 0.5) * ex + (j + 0.5) * ey.
export function diamondGrid(width, height, distance, angleDeg) {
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
export function diamondRange({ ex, ey, origin }, { left, top, right, bottom }) {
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
export function diamondCellsInBox(grid, box) {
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
export function diamondZones(sx, sy, { ex, ey }) {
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
