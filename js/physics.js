// =============================================================
// physics.js
// Self-contained Matter.js physics module.
// Reusable: pass plain {x, y, w, h} rectangles, {x, y, r} circles or
// polygon pieces + a config object, drive it each frame, push bodies with the cursor,
// read back positions/angles. All tuning flows through one config object.
// =============================================================

// Matter.js is loaded globally from vendor/matter/ (window.Matter).
const { Engine, Bodies, Body, Composite, Detector, Vertices } = Matter;

// --- Module state -------------------------------------------------
let engine = null;
let world = null;
let bodies = []; // array of Matter bodies
let config = null; // reference to the caller's physics config object
let shapeKind = 'rect'; // 'rect' | 'circle' | 'poly' — every body in a run has the same shape

// Tunables
const FORCE_K = 0.0009;  // base cursor force (per unit speed, per mass)
// Circle runs: rotation is locked, so a push is pure translation. Line
// segments mostly react by rotating, which FORCE_K is tuned for; at that
// value 8 px dots only slide ~8 px. 2.5x makes a normal drag move dots about
// as far as line-segment ends visibly move (~24 px mean at the default
// Cursor force 0.2 / Air resistance 0.4; measured on the same text).
const CIRCLE_FORCE_K = 0.00225;
// Spin slider value (0-1) -> inertia multiplier: more spin = less resistance
// to rotation. Rotation grows smoothly from none, as the square of the value:
// 0 -> Infinity (never rotates), 0.35 (default) -> ~0.8, 1 -> 0.1.
const spinToInertia = (spin) => (spin > 0 ? 0.1 / (spin * spin) : Infinity);
// Push radius (how close the cursor must be to push a body) is not a
// constant: it's config.brushSize, read live like mouseForceScale.

// --- Public API ---------------------------------------------------

// Initialise the simulation from an array of items and a physics config
// object. The config reference is retained, so later mutations (e.g.
// mouseForceScale, brushSize) are picked up live; for the per-body properties use
// setBodyProperty() to push changes onto already-created bodies.
//   shape 'rect'   (default): items are {x, y, w, h, angle?} rectangles;
//   shape 'circle':           items are {x, y, r} circles, rotation locked;
//   shape 'poly':             items are {x, y, parts, visual}: x, y and parts
//                             from polyCollision(), visual handed back as is
//                             by getBodies() (drawn relative to x/y).
// x/y are the CENTER of each item, in canvas pixel coordinates.
export function initPhysics(items, cfg, shape = 'rect') {
  destroyPhysics();

  config = cfg;
  shapeKind = shape === 'circle' || shape === 'poly' ? shape : 'rect';

  engine = Engine.create();
  world = engine.world;

  // No gravity in any direction.
  engine.gravity.x = 0;
  engine.gravity.y = 0;

  if (shapeKind === 'poly') bodies = items.map(makePoly);
  else bodies = shapeKind === 'circle' ? items.map(makeCircle) : items.map((r) => {
    const body = Bodies.rectangle(r.x, r.y, r.w, r.h, {
      frictionAir: config.frictionAir,
      restitution: config.restitution,
      friction: config.friction,
      angle: r.angle || 0, // initial rotation of the line pattern
    });
    // Stash original dimensions; Matter doesn't expose them directly.
    body.dimW = r.w;
    body.dimH = r.h;
    // Remember the natural inertia as a baseline; the spin multiplier
    // is always applied from this value (setInertia is absolute, not
    // relative). Higher spin -> off-center hits rotate more readily;
    // mass and linear motion are unaffected.
    body._baseInertia = body.inertia;
    Body.setInertia(body, body._baseInertia * spinToInertia(config.spin));
    return body;
  });

  if (shapeKind === 'poly') separateOverlaps(bodies);
  Composite.add(world, bodies);
}

// One circle body (zero initial velocity, Matter's default). Rotation is
// locked: infinite inertia means contacts and off-centre pushes never spin
// it (a spinning circle looks the same anyway), so 'spin' doesn't apply.
function makeCircle(d) {
  const body = Bodies.circle(d.x, d.y, d.r, {
    frictionAir: config.frictionAir,
    restitution: config.restitution,
    friction: config.friction,
  });
  body.dimR = d.r;
  Body.setInertia(body, Infinity);
  return body;
}

// Collision shape for a 'poly' item from its outlines (simple polygons,
// [{x, y}] in canvas px; usually one, several if the shape is split by a
// hair-thin neck, all moving as one body): convex parts (poly-decomp, loaded by the caller as
// window.decomp) and their common centre of mass, where Matter will place the
// body. Falls back to the convex hull when the decomposition fails.
// Returns { x, y, parts, hull } (hull: the fallback was used), or null for
// degenerate outlines.
export function polyCollision(outlines) {
  const decomposed = outlines.map((outline) => decompose(outline, Vertices.area(outline)));
  const hull = decomposed.some((parts) => !parts);
  const parts = hull
    ? [Vertices.hull(outlines.flat().map((p) => ({ x: p.x, y: p.y })))]
    : decomposed.flat();
  let x = 0, y = 0, total = 0;
  for (const part of parts) {
    const a = Vertices.area(part);
    const c = Vertices.centre(part);
    x += c.x * a; y += c.y * a; total += a;
  }
  if (!(total > 0)) return null;
  return { x: x / total, y: y / total, parts, hull };
}

// Convex parts of a simple polygon, or null if they don't add up to it.
function decompose(outline, area) {
  try {
    const poly = outline.map((p) => [p.x, p.y]);
    window.decomp.makeCCW(poly);
    if (!window.decomp.isSimple(poly)) return null;
    const parts = window.decomp.quickDecomp(poly)
      .map((part) => Vertices.clockwiseSort(part.map(([x, y]) => ({ x, y }))))
      .filter((part) => part.length > 2 && Vertices.area(part) > 1e-3);
    const sum = parts.reduce((s, part) => s + Vertices.area(part), 0);
    return Math.abs(sum - area) <= 0.01 * area + 0.05 ? parts : null;
  } catch {
    return null;
  }
}

// One rigid body per piece, rotating like the rectangles do.
function makePoly(item) {
  const options = {
    frictionAir: config.frictionAir,
    restitution: config.restitution,
    friction: config.friction,
  };
  const parts = item.parts.map((vertices) => Body.create({
    ...options, position: Vertices.centre(vertices), vertices,
  }));
  const body = parts.length === 1 ? parts[0] : Body.create({ ...options, parts });
  body.visual = item.visual;
  body._baseInertia = body.inertia; // see the rectangles in initPhysics
  Body.setInertia(body, body._baseInertia * spinToInertia(config.spin));
  return body;
}

// Pieces whose collision shapes overlap from the start (an island inside
// another piece's counter, because holes are ignored; or a convex-hull
// fallback) would push each other apart by themselves. Such bodies share a
// negative collision group: they never collide with each other, only with
// everything else.
function separateOverlaps(list) {
  const detector = Detector.create();
  Detector.setBodies(detector, list.slice());
  const root = new Map();
  const find = (b) => { while (root.has(b)) b = root.get(b); return b; };
  const overlapping = new Set();
  for (const { parentA, parentB } of Detector.collisions(detector)) {
    overlapping.add(parentA).add(parentB);
    const a = find(parentA), b = find(parentB);
    if (a !== b) root.set(a, b);
  }
  for (const body of overlapping) {
    const top = find(body);
    top._overlapGroup ??= Body.nextGroup(true);
    body.collisionFilter.group = top._overlapGroup;
  }
}

// Advance the simulation one frame (~16ms fixed step).
export function updatePhysics() {
  if (!engine) return;
  Engine.update(engine, 1000 / 60);
}

// Live-update a per-body property on every active body. Handles
// frictionAir | restitution | friction (via Body.set) and spin (turned
// into an inertia multiplier, applied from each body's stored baseline; ignored
// for circles, whose inertia must stay Infinity). The config value is
// always updated. No-op on the bodies if physics isn't running.
export function setBodyProperty(prop, value) {
  if (!config) return;
  config[prop] = value;
  if (!engine) return;
  if (prop === 'spin' && shapeKind === 'circle') return;
  for (const body of bodies) {
    if (prop === 'spin') {
      Body.setInertia(body, body._baseInertia * spinToInertia(value));
      // Infinite inertia only blocks new rotation; stop what's already turning.
      if (value === 0) Body.setAngularVelocity(body, 0);
    } else {
      Body.set(body, { [prop]: value });
    }
  }
}

// Push nearby bodies in the direction of cursor movement.
// (mx, my) = current cursor position; (vx, vy) = cursor velocity.
// Force magnitude scales with cursor speed and config.mouseForceScale;
// only bodies within config.brushSize px of the cursor are pushed.
// Returns whether any body was.
export function applyMouseForce(mx, my, vx, vy) {
  if (!engine) return false;

  const speed = Math.hypot(vx, vy);
  if (speed < 0.01) return false; // cursor essentially still

  const userScale = config.mouseForceScale;
  const radius = config.brushSize;
  const circle = shapeKind === 'circle';
  const k = circle ? CIRCLE_FORCE_K : FORCE_K;

  let pushed = false;
  for (const body of bodies) {
    const dx = body.position.x - mx;
    const dy = body.position.y - my;
    const dist = Math.hypot(dx, dy);
    if (dist > radius) continue;
    pushed = true;

    // Force scales with cursor speed, body mass (consistent accel
    // across differently sized lines), distance falloff, and the
    // user-tunable multiplier.
    const falloff = 1 - dist / radius; // stronger when closer
    const scale = k * body.mass * falloff * userScale;

    // Rectangles and pieces: apply the force AT the cursor position rather than the
    // body center: when the cursor is off-center, Matter.js derives the
    // torque automatically — hits near the center translate, grazing hits
    // near an edge rotate the body about its center.
    // Circles: at the center (rotation is locked; no torque wanted).
    Body.applyForce(
      body,
      circle ? body.position : { x: mx, y: my },
      { x: vx * scale, y: vy * scale }
    );
  }
  return pushed;
}

// Return current state for rendering / export. x/y is the center.
// -> rects:   [{ shape: 'rect', x, y, w, h, angle }] (angle in radians)
// -> circles: [{ shape: 'circle', x, y, r }]
// -> pieces:  [{ shape: 'poly', x, y, angle, visual }]
export function getBodies() {
  if (shapeKind === 'circle') {
    return bodies.map((b) => ({ shape: 'circle', x: b.position.x, y: b.position.y, r: b.dimR }));
  }
  if (shapeKind === 'poly') {
    return bodies.map((b) => ({
      shape: 'poly', x: b.position.x, y: b.position.y, angle: b.angle, visual: b.visual,
    }));
  }
  return bodies.map((b) => ({
    shape: 'rect',
    x: b.position.x,
    y: b.position.y,
    w: b.dimW,
    h: b.dimH,
    angle: b.angle,
  }));
}

// Snapshot the full motion state of every body, for undo/redo.
// -> [{ id, x, y, angle, vx, vy, av }] (for circles angle and av stay 0:
// their rotation is locked)
export function captureState() {
  return bodies.map((b) => ({
    id: b.id,
    x: b.position.x, y: b.position.y, angle: b.angle,
    vx: b.velocity.x, vy: b.velocity.y, av: b.angularVelocity,
  }));
}

// Restore a snapshot produced by captureState(). Bodies are matched by
// id, so it's safe even if the array order changed; missing ids skip.
export function restoreState(snapshot) {
  if (!engine || !snapshot) return;
  const byId = new Map(bodies.map((b) => [b.id, b]));
  for (const s of snapshot) {
    const b = byId.get(s.id);
    if (!b) continue;
    Body.setPosition(b, { x: s.x, y: s.y });
    Body.setAngle(b, s.angle);
    Body.setVelocity(b, { x: s.vx, y: s.vy });
    // Spin 0 (or a circle): undo must not bring rotation back.
    Body.setAngularVelocity(b, b.inertia === Infinity ? 0 : s.av);
  }
}

// Tear everything down and free references.
export function destroyPhysics() {
  if (world) Composite.clear(world, false);
  if (engine) Engine.clear(engine);
  engine = null;
  world = null;
  bodies = [];
}
