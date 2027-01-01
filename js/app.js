// =============================================================
// app.js
// Ties everything together: the control panel, the canvas, the two steps,
// font loading, undo, colours and SVG export. What depends on the fill mode
// lives in modes/ (start with modes/index.js).
// =============================================================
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
import {
  state, shared,
  DEBUG_GRID, GUIDE_ALPHA, TEXT_DEFAULTS, COLOR_DEFAULTS,
} from './state.js';
import {
  initFontPicker, fontPicker, setFontLabel, registerLocalFont, cancelPendingPick,
} from './font-picker.js';
import {
  textFits, fitsVertically, truncateToFit, largestFitting,
  setFontBase, resetTextFrame, syncTextareaFrame, canvasChanged, fitTextToCanvas,
} from './text-layout.js';
import { paintRangeFill, wireNumberInput, syncNumberDisabled } from './controls.js';
import {
  initAxes, buildAxisSliders, updateFontInstance, applyVariationCSS, resetAxesToDefaults,
} from './axes.js';
import { loadMissingGlyph } from './missing-glyph.js';
import { MODES, currentMode } from './modes/index.js';
import { initRecording, setRecordingAvailable, captureFrame } from './recording.js';

// fontkit (ESM, browser-ready): parses fonts, shapes text, and —
// crucially — produces variation-applied glyph outlines. Vendored as a
// self-contained bundle (see vendor/LICENSES.md), so no CDN is involved.
import * as fontkitNS from '../vendor/fontkit.mjs';
const fontkit = fontkitNS.default || fontkitNS;

let fontFaceUrl = null;     // blob URL backing the @font-face

// Slider id -> { value, decimals } for the physics controls. The single
// source of truth for physics defaults: physicsConfig below and the
// "Reset settings" handler read from here.
// Entries marked `perMode` get their { min, max, value } from the current
// mode's `physics` instead, and every mode remembers its own setting
// (see modePhysicsValues).
const PHYSICS_DEFAULTS = {
  frictionAir: { value: 0.4, decimals: 2 },
  restitution: { value: 0.3, decimals: 1 },
  friction: { value: 0.1, decimals: 1 },
  mouseForceScale: {
    decimals: 1,
    perMode: true,
  },
  // Cursor push radius, px (read live by applyMouseForce).
  brushSize: {
    decimals: 0,
    perMode: true,
  },
  spin: { value: 0.35, decimals: 2 },
};

// Default value of a physics control in the current fill mode.
function physicsDefault(key) {
  const def = PHYSICS_DEFAULTS[key];
  return def.perMode ? currentMode().physics[key].value : def.value;
}

// Live physics tuning, derived from the defaults above (same flat
// { key: number } shape the engine expects). physics.js keeps this exact
// object by reference and reads it live, so it is mutated in place by
// setBodyProperty / the mouseForceScale and brushSize sliders — never
// reassigned.
const physicsConfig = Object.fromEntries(
  Object.keys(PHYSICS_DEFAULTS).map((key) => [key, physicsDefault(key)])
);

// What the per-mode controls are set to in each fill mode:
// { mode: { key: value } }. Starts at the defaults; only the sliders and
// "Reset settings" change it, so the values survive going back to Step 1.
const perModeKeys = Object.keys(PHYSICS_DEFAULTS).filter((key) => PHYSICS_DEFAULTS[key].perMode);
const modePhysicsValues = Object.fromEntries(
  Object.entries(MODES).map(([name, mode]) => [
    name, Object.fromEntries(perModeKeys.map((key) => [key, mode.physics[key].value])),
  ])
);

// =========================================================
// Pattern construction
// =========================================================

// Rebuild the current mode's pattern from the text, font, size, axes and
// shape settings, and keep the caret on the glyphs.
function rebuildPattern() {
  if (!shared.fontInstance) return;
  syncTextareaFrame();
  currentMode().rebuild();
  syncExpandBtn(); // the text may have become empty, or stopped being empty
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

// Drives the physics step + mouse interaction. Set true the moment
// Expand finishes wiring the bodies; the engine is stepped once per
// rendered frame from draw() (no runner/timer).
let physicsActive = false;

// Undo/redo history of Step 2, shared by pushes and colour changes. A step
// holds only what its action changed, as it was before:
//   { bodies }        one drag (mousePressed -> mouseReleased)
//   { bg, textColor } one colour choice (see "Colour steps" below)
// so undoing a colour never moves the shapes, and the other way round.
const undoStack = [];
const redoStack = [];
const HISTORY_LIMIT = 50;
let pendingSnapshot = null; // bodies at press, committed on release
let pendingPushed = false;  // did this drag touch any body?
let pendingColors = null;   // colours before the choice in progress

function pushStep(stack, step) {
  stack.push(step);
  if (stack.length > HISTORY_LIMIT) stack.shift();
}
function recordStep(step) {
  pushStep(undoStack, step);
  redoStack.length = 0; // a new action invalidates the redo branch
}
function clearHistory() {
  undoStack.length = 0;
  redoStack.length = 0;
  pendingSnapshot = null;
  pendingColors = null;
}
// Move one step from a stack to the other, applying it on the way.
function applyStep(from, to) {
  const step = from.pop();
  if (step.bodies) {
    pushStep(to, { bodies: captureState() });
    restoreState(step.bodies);
  } else {
    pushStep(to, currentColors());
    restoreColors(step);
  }
}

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
    // No text yet: just start over from the new canvas size.
    if (!shared.font) { resetTextFrame(); return; }
    // Scale the text with the window and rebuild. In Step 2 the text
    // isn't on screen; returnToStep1() scales it instead.
    if (!state.expanded) {
      fitTextToWindow();
      rebuildPattern();
    }
  };

  p.draw = () => {
    // Step the simulation once per frame, before drawing.
    if (physicsActive) updatePhysics();

    p.background(state.bgColor);

    if (!shared.font) {
      // No font yet: the empty-state caption/button/hint live in the
      // HTML overlay, so the canvas just shows its plain background.
      return;
    }

    const bodies = physicsActive ? getBodies() : null;
    if (bodies) currentMode().drawBodies(p, bodies);
    else currentMode().draw(p);
    // Before the brush ring: the ring must not get into the video.
    if (physicsActive) captureFrame(p.drawingContext.canvas);
    if (physicsActive && pointerOverCanvas) drawBrushRing(p);
    if (DEBUG_GRID) drawPerfOverlay(p, bodies ? bodies.length : 0);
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
    if (applyMouseForce(p.mouseX, p.mouseY, vx, vy)) pendingPushed = true;
  };

  // Undo/redo drag boundaries: snapshot BEFORE the push at press,
  // commit it to the undo stack at release. A press that pushed nothing
  // (such as the click that closes the colour picker) is not a step.
  p.mousePressed = () => {
    if (!physicsActive || !mouseOnCanvas()) return;
    pendingSnapshot = captureState();
    pendingPushed = false;
  };
  p.mouseReleased = () => {
    if (!physicsActive || !pendingSnapshot) return;
    if (pendingPushed) recordStep({ bodies: pendingSnapshot });
    pendingSnapshot = null;
  };
};

shared.p5 = new p5(sketch);
initRecording(() => shared.p5.drawingContext.canvas);

// =========================================================
// Undo (Cmd/Ctrl+Z) / Redo (Cmd/Ctrl+Shift+Z) for pushes and colours.
// Matches the physical key via e.code ('KeyZ'), not e.key, so it works
// on non-Latin layouts (e.key is 'я' on Russian) and never throws on
// synthetic keydowns (e.g. autofill) that carry no e.key.
// =========================================================
window.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (!mod || e.code !== 'KeyZ') return;
  if (!physicsActive) return;
  if (e.target?.id === 'font-search') return; // keep the field's own text undo

  // In a colour field the shortcut always means our history, never the
  // browser's own undo of the typed characters.
  if (e.target?.closest?.('.hex-input, .clr-picker')) e.preventDefault();

  commitColorStep(); // a choice still in progress is the latest action
  if (!e.shiftKey && discardUnfinishedColor()) {
    e.preventDefault();
    return;
  }
  const [from, to] = e.shiftKey ? [redoStack, undoStack] : [undoStack, redoStack];
  if (from.length === 0) return;
  e.preventDefault();
  applyStep(from, to);
});

// Cmd/Ctrl+Shift+.  / Cmd/Ctrl+Shift+,  nudge the font size by ±1px
// (Figma/Adobe). Ctrl+Alt is left alone: that is how Windows reports AltGr,
// which types characters.
// Drives the slider exactly like a manual drag — set its value and
// dispatch 'input' — so the existing handler's overflow clamp, number-
// field sync and slider-fill repaint all apply, with nothing duplicated.
window.addEventListener('keydown', (e) => {
  const mod = e.metaKey || (e.ctrlKey && !e.altKey);
  if (!(mod && e.shiftKey)) return;
  // The Cmd/Ctrl+Shift combo already disambiguates from plain typing, so the
  // shortcut works while the cursor is in the canvas text field (like
  // Figma/Illustrator). Only skip a hex colour field, where a stray
  // Cmd/Ctrl+Shift shouldn't nudge the slider mid-edit.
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
const axesContainer = document.getElementById('axes-container');
const textInput = document.getElementById('text-input');

const fontSizeInput = document.getElementById('fontSize');
const lineHeightInput = document.getElementById('lineHeight');
const fontSizeVal = document.getElementById('fontSize-val');
const lineHeightVal = document.getElementById('lineHeight-val');
const modeButtons = document.querySelectorAll('#mode-selector .seg-item');

// Every mode's shape controls: [{ mode, key, input, num }]. `num` is the
// number field paired with a slider, null for a checkbox.
const shapeControls = Object.values(MODES).flatMap((mode) => [
  ...Object.entries(mode.sliders).map(([key, id]) => ({
    mode, key, input: document.getElementById(id), num: document.getElementById(`${id}-val`),
  })),
  ...Object.entries(mode.toggles || {}).map(([key, id]) => ({
    mode, key, input: document.getElementById(id), num: null,
  })),
]);

// Shape settings -> the HTML defaults of their controls (single source).
// Doesn't rebuild. All modes, or just `only`.
function resetShapeParams(only = null) {
  for (const { mode, key, input, num } of shapeControls) {
    if (only && mode !== only) continue;
    if (num) {
      input.value = num.value = input.defaultValue;
      mode.params[key] = Number(input.defaultValue);
      paintRangeFill(input);
    } else {
      mode.params[key] = input.checked = input.defaultChecked;
    }
  }
}
resetShapeParams();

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
    fontSizeInput, lineHeightInput, ...shapeControls.map(({ input }) => input),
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
// "Go to physics" follows Tier 1, needs at least one character that isn't
// whitespace, and the mode can hold it back.
function syncExpandBtn() {
  expandBtn.disabled = !shared.font || state.expanded || !textInput.value.trim() ||
    !currentMode().canExpand();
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

// Every static range slider paints itself on input; axis sliders wire
// this up as they're created. Initial paint happens on load below.
document.querySelectorAll('input[type="range"]').forEach((el) => {
  el.addEventListener('input', (e) => paintRangeFill(e.target));
  paintRangeFill(el);
});

// Wire the static (non-axis) number fields. Axis fields are wired as
// they're built in buildAxisSliders().
wireNumberInput(fontSizeVal, fontSizeInput);
wireNumberInput(lineHeightVal, lineHeightInput);
shapeControls.forEach(({ input, num }) => { if (num) wireNumberInput(num, input); });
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
    shared.font = parsed;
    shared.fontBytes = bytes;
    Object.values(MODES).forEach((mode) => mode.fontChanged?.());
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
      await Promise.all([
        document.fonts.load(`${state.fontSize}px "UploadedFont"`),
        loadMissingGlyph(),
      ]);
    } catch (err) { /* see above */ }

    // First load: move the picker off the canvas overlay into the left
    // panel (below the logo) and hide the overlay. Idempotent on reload.
    uploadControl.insertBefore(fontPicker, fontInput);
    uploadOverlay.style.display = 'none';
    const shownName = label || fontDisplayName(parsed) || file.name;
    setFontLabel(shownName);
    if (!label) registerLocalFont(file, parsed, shownName);

    buildAxisSliders(parsed);
    updateFontInstance();

    setTier1Enabled(true);
    setColorControlsEnabled(true);
    textInput.hidden = false;
    textInput.style.fontFamily = "'UploadedFont', 'MissingGlyph', sans-serif";
    textInput.style.textAlign = state.align; // caret follows the alignment
    applyVariationCSS();
    // The new font may be wider: without this the text would run off the
    // canvas, and the next keystroke would delete what doesn't fit.
    fitText();
    textInput.focus();
    rebuildPattern();
    return true;
  } catch (err) {
    showFontError();
    return false;
  }
}

initFontPicker({ loadFontFile });
initAxes({ rebuildPattern });
Object.values(MODES).forEach((mode) => mode.init?.({ rebuildPattern, syncExpandBtn }));

fontInput.addEventListener('change', async (e) => {
  cancelPendingPick();
  await loadFontFile(e.target.files[0]);
  // Allow re-uploading the same file later.
  fontInput.value = '';
});

// =========================================================
// Font drop, errors and the @font-face
// =========================================================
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
  if (shared.font) return;
  canvasHost.classList.add('drag-active');
});
canvasHost.addEventListener('dragleave', () => {
  canvasHost.classList.remove('drag-active');
});
canvasHost.addEventListener('drop', (e) => {
  e.preventDefault();
  canvasHost.classList.remove('drag-active');
  if (shared.font) return;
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

// Reflect state.mode in the switcher and show only that mode's controls
// (a control's data-mode may list several modes, space-separated).
function applyModeUI() {
  modeButtons.forEach((b) => b.classList.toggle('selected', b.dataset.mode === state.mode));
  document.querySelectorAll('.control[data-mode]').forEach((el) => {
    el.style.display = el.dataset.mode.split(' ').includes(state.mode) ? '' : 'none';
  });
}

function resetTier1Params() {
  resetShapeParams();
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

// Scale the font size and the text frame so the text fits the canvas.
function fitText() {
  fitTextToCanvas(Number(fontSizeInput.min), Number(fontSizeInput.max));
  syncFontSizeUI();
}

// The window may have changed: refit the text only if it did.
function fitTextToWindow() {
  if (canvasChanged()) fitText();
}

fontSizeInput.addEventListener('input', () => {
  // Growing must never delete text: clamp to the largest size that
  // still fits. Shrinking is always allowed.
  const requested = parseInt(fontSizeInput.value, 10);
  const current = state.fontSize;
  if (requested > current) {
    if (textFits(requested, state.lineHeightPct)) {
      state.fontSize = requested;
    } else {
      state.fontSize = largestFitting(
        current, requested, (size) => textFits(size, state.lineHeightPct), current
      );
    }
  } else {
    state.fontSize = requested;
  }
  // Also when the user picks the size it already had after a refit, but not
  // when the size was only clamped back to where it was.
  if (state.fontSize !== current || requested === current) setFontBase();
  syncFontSizeUI(); // reflects any clamp snap-back
  rebuildPattern();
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
      state.lineHeightPct = largestFitting(
        current, requested, (pct) => textFits(state.fontSize, pct), current
      );
      lineHeightInput.value = state.lineHeightPct;
    }
  } else {
    state.lineHeightPct = requested;
  }
  lineHeightVal.value = state.lineHeightPct;
  textInput.style.lineHeight = state.lineHeightPct / 100;
  paintRangeFill(lineHeightInput); // reflect any clamp snap-back
  rebuildPattern();
});

// Shape controls: value -> the mode's params -> rebuild (or whatever the mode
// does instead).
shapeControls.forEach(({ mode, key, input, num }) => {
  input.addEventListener(num ? 'input' : 'change', () => {
    mode.params[key] = num ? Number(input.value) : input.checked;
    if (num) num.value = mode.params[key];
    if (mode.paramChanged) mode.paramChanged();
    else rebuildPattern();
  });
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
    currentMode().leave();
    state.mode = btn.dataset.mode;
    resetShapeParams(currentMode());
    currentMode().enter?.();
    applyModeUI();
    syncExpandBtn();
    rebuildPattern(); // first Circle activation also starts loading FreeType
  });
});

// Tabs become plain spaces: the textarea stretches a tab to the next tab
// stop, the canvas can't, and the caret would drift off the glyphs. On paste
// the replacement goes through execCommand so that Ctrl/Cmd+Z keeps working;
// the input listener below catches the other routes (e.g. drag and drop).
const tabsToSpaces = (text) => text.replace(/\t/g, ' ');
textInput.addEventListener('paste', (e) => {
  const text = e.clipboardData?.getData('text/plain') ?? '';
  if (!text.includes('\t')) return;
  if (document.execCommand('insertText', false, tabsToSpaces(text))) e.preventDefault();
});

// Text input: never delete already-accepted text on vertical overflow.
// A fitting value is accepted as-is; an overflowing one (an overflowing
// keystroke, or a large paste) is truncated to the maximum prefix that
// fits, and the caret is clamped into the shorter text.
textInput.addEventListener('input', () => {
  if (textInput.value.includes('\t')) {
    const { selectionStart, selectionEnd } = textInput;
    textInput.value = tabsToSpaces(textInput.value); // same length: caret stays valid
    textInput.setSelectionRange(selectionStart, selectionEnd);
  }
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
// and hand control to Step 2. Most modes answer at once; Diamond cuts the
// text first, which takes a moment, and gives up (null) if anything changed.
expandBtn.addEventListener('click', async () => {
  if (state.expanded || !shared.font) return;
  rebuildPattern();
  const mode = currentMode();
  const items = await mode.makeItems();
  if (items) expandInto(items, mode.shape);
});

// Hand the items to the physics engine and switch to Step 2.
function expandInto(items, shape) {
  applyModePhysicsSettings(); // per-mode Cursor force / Brush size
  initPhysics(items, physicsConfig, shape);
  clearHistory();
  state.expanded = true;
  physicsActive = true;

  textInput.hidden = true;
  setTier1Enabled(false);
  modeSwitchButtons().forEach((b) => (b.disabled = false)); // see modeSwitchButtons
  setTier2Enabled(true);
  showStep(2); // collapse Step 1 (with go-back strip), open Step 2
  setRecordingAvailable(true);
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
  clearHistory();

  textInput.hidden = false;
  textInput.style.textAlign = state.align; // re-sync caret with alignment
  fitTextToWindow(); // the window may have been resized in Step 2
  setTier1Enabled(true);
  setTier2Enabled(false);
  showStep(1);
  setRecordingAvailable(false);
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
// the HTML), with data-coloris-format="hex" for output. wrap defaults to
// true, so Coloris wraps each .hex-input in a .clr-field with its own
// thumbnail button; we hide that thumbnail in CSS and use the design's own
// square swatch as the trigger (below).
//
// The canvas colours are opaque, so the opacity slider is switched off.
// Coloris builds its popup on DOMContentLoaded, which fires after this
// module runs: a config call made any earlier throws.
document.addEventListener('DOMContentLoaded', () => {
  window.Coloris?.({ alpha: false });
});

// Shared appliers: normalize -> set state -> paint swatch. Bound to BOTH
// 'input' (live as the user picks / types) and 'change' (Coloris fires this
// on close), so a picked value is caught reliably however Coloris dispatches
// it. Invalid partials are ignored. p.draw reads both colours every frame;
// only a mode that pre-renders in the text colour has to be told.
function applyBg() {
  const v = normalizeHex(bgHex.value);
  if (!v) return;
  state.bgColor = v; updateSelectionColor(); bgSwatch.style.background = v;
}
function applyText() {
  const v = normalizeHex(textHex.value);
  if (!v) return;
  const changed = v !== state.textColor;
  state.textColor = v; textSwatch.style.background = v;
  if (changed) currentMode().textColorChanged?.();
}

// ---- Colour steps (undo history, Step 2 only) ----
// One step = everything between opening the picker and closing it, or, when
// typing in a field without the picker, until Enter or leaving the field.
let openHexField = null; // the field whose picker is open

const currentColors = () => ({ bg: state.bgColor, textColor: state.textColor });

// Same colour, however it's written (#ABC, #aabbcc, no #)?
function sameColor(a, b) {
  const [x, y] = [a, b].map((v) => {
    const h = normalizeHex(v)?.slice(1).toLowerCase();
    return h?.length === 3 ? [...h].map((c) => c + c).join('') : h;
  });
  return x !== undefined && x === y;
}

// Call before a colour changes: remembers the colours the step started from.
function beginColorStep() {
  if (physicsActive) pendingColors ??= currentColors();
}
// The choice is over: make it a step, unless it ended on the same colours.
function commitColorStep() {
  const before = pendingColors;
  pendingColors = null;
  if (!before) return;
  if (sameColor(before.bg, state.bgColor) && sameColor(before.textColor, state.textColor)) return;
  recordStep(before);
}

function restoreColors({ bg, textColor }) {
  bgHex.value = bg;
  textHex.value = textColor;
  applyBg();
  applyText();
  openHexField?.click(); // an open picker re-reads the colour from its field
}

// Half-typed text that isn't a colour yet was never applied. Undo drops it
// first, rather than the action before it. Returns whether there was any.
function discardUnfinishedColor() {
  const popupValue = openHexField && document.getElementById('clr-color-value')?.value;
  const shown = openHexField === bgHex ? state.bgColor : state.textColor;
  if (sameColor(bgHex.value, state.bgColor) && sameColor(textHex.value, state.textColor)
    && (!openHexField || sameColor(popupValue, shown))) return false;
  restoreColors(currentColors());
  return true;
}

// A field left with text that isn't a colour goes back to the colour in use.
function dropInvalidHex(hexInput) {
  if (!normalizeHex(hexInput.value)) hexInput.value = colorOf(hexInput);
}
const colorOf = (hexInput) => (hexInput === bgHex ? state.bgColor : state.textColor);

// The picker has a code field of its own. Coloris turns anything it can't
// read there into black, even a code without the #, so its text is corrected
// before Coloris sees it (capture phase).
let pickerField = null; // the last field whose picker was opened
document.addEventListener('change', (e) => {
  if (e.target.id !== 'clr-color-value' || !pickerField) return;
  const typed = e.target.value;
  const hex = normalizeHex(typed);
  if (hex) e.target.value = hex;
  else if (!CSS.supports('color', typed)) e.target.value = colorOf(pickerField);
}, true);

for (const [hexInput, apply] of [[bgHex, applyBg], [textHex, applyText]]) {
  // While the picker is open, its 'close' ends the step. Coloris may still
  // send the last value after that, followed by a 'change'.
  const endTyping = () => { if (!openHexField) commitColorStep(); };
  hexInput.addEventListener('input', () => { beginColorStep(); apply(); });
  hexInput.addEventListener('change', () => {
    beginColorStep();
    apply();
    dropInvalidHex(hexInput);
    endTyping();
  });
  hexInput.addEventListener('blur', () => { dropInvalidHex(hexInput); endTyping(); });
  // Runs before Coloris's own click handler, so the picker opens on a real colour.
  hexInput.addEventListener('click', () => dropInvalidHex(hexInput));
  hexInput.addEventListener('open', () => { openHexField = pickerField = hexInput; });
  hexInput.addEventListener('close', () => { openHexField = null; commitColorStep(); });
}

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

  const w = shared.p5.width;
  const h = shared.p5.height;
  // Background rectangle first, behind all pattern rectangles.
  let rects =
    `  <rect x="0" y="0" width="${w}" height="${h}" fill="${state.bgColor}" />\n`;

  for (const b of getBodies()) rects += `  ${currentMode().bodyToSvg(b, state.textColor)}\n`;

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
  if (PHYSICS_DEFAULTS[key].perMode) {
    modePhysicsValues[state.mode][key] = value; // remembered for the next run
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
    const value = physicsDefault(key);
    el.value = String(value);
    setPhysicsValue(key, value);
    paintRangeFill(el);
  });
}

// Apply the current fill mode's range and remembered value to the per-mode
// physics controls (slider + its number field; the number field's
// clamping reads the slider's min/max). Called by "Go to physics".
function applyModePhysicsSettings() {
  perModeKeys.forEach((key) => {
    const { min, max } = currentMode().physics[key];
    const value = modePhysicsValues[state.mode][key];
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
