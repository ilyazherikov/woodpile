// =============================================================
// axes.js
// Variable-font axes: a slider per axis, and the font instance they produce.
// =============================================================
import { state, shared } from './state.js';
import { textFits } from './text-layout.js';
import { numberPairs, paintRangeFill, wireNumberInput } from './controls.js';
import { applyFreeTypeAxes } from './freetype.js';

const axesContainer = document.getElementById('axes-container');
const textInput = document.getElementById('text-input');

let rebuildPattern = null; // from app.js
export function initAxes(hooks) {
  rebuildPattern = hooks.rebuildPattern;
}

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

  const ax = shared.font.variationAxes[tag];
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

export function buildAxisSliders(f) {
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
export function updateFontInstance() {
  if (!shared.font) { shared.fontInstance = null; return; }
  const hasAxes = shared.font.variationAxes && Object.keys(shared.font.variationAxes).length;
  shared.fontInstance = hasAxes ? shared.font.getVariation(state.axes) : shared.font;
  applyFreeTypeAxes(); // keep the FreeType face on the same instance
}

// Mirror the axis values onto the textarea overlay via CSS so the
// caret tracks the variation; the canvas glyphs are reshaped for
// real by fontkit's getVariation().
export function applyVariationCSS() {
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
export function resetAxesToDefaults() {
  if (!shared.font || !shared.font.variationAxes) return;
  for (const [tag, ax] of Object.entries(shared.font.variationAxes)) {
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
