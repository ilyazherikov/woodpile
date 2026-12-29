// =============================================================
// controls.js
// Behaviour every slider shares: the painted fill and the editable number field.
// =============================================================

// WebKit has no ::progress pseudo, so paint the filled portion with a
// gradient. (Firefox uses ::-moz-range-progress; the gradient is
// harmless there.) Call after any value change, user or programmatic.
export function paintRangeFill(el) {
  const min = parseFloat(el.min) || 0;
  const max = parseFloat(el.max) || 100;
  const pct = ((parseFloat(el.value) - min) / (max - min)) * 100;
  el.style.background =
    `linear-gradient(to right, var(--slider-filled) 0%, var(--slider-filled) ${pct}%,` +
    ` var(--slider-track) ${pct}%, var(--slider-track) 100%)`;
}

// Each slider has a companion <input type="number"> showing/editing its
// value. The SLIDER stays the single source of truth for bounds: min,
// max and step are read from the slider element, so editing those in the
// HTML updates both. Committing the number (blur / Enter) clamps + snaps,
// writes the slider, and dispatches the slider's own 'input' event so ALL
// existing logic runs (rebuild, overflow clamps, fill repaint, physics).
// The slider handler then formats the final (possibly further-clamped)
// value back into the number field.
export const numberPairs = [];

export function wireNumberInput(numEl, sliderEl) {
  numberPairs.push({ num: numEl, slider: sliderEl });
  const commit = () => {
    const min = parseFloat(sliderEl.min);
    const max = parseFloat(sliderEl.max);
    const step = parseFloat(sliderEl.step) || 1;
    const raw = parseFloat(numEl.value);
    // Reject non-numeric input: revert to the slider's current value.
    if (Number.isNaN(raw)) { numEl.value = sliderEl.value; return; }
    let v = Math.min(max, Math.max(min, raw));           // clamp
    v = min + Math.round((v - min) / step) * step;       // snap to step
    const decimals = (String(step).split('.')[1] || '').length;
    v = Number(v.toFixed(decimals));                     // kill FP fuzz
    sliderEl.value = String(v);
    paintRangeFill(sliderEl);
    // The slider's input handler writes the final value back into numEl.
    sliderEl.dispatchEvent(new Event('input', { bubbles: true }));
  };
  numEl.addEventListener('blur', commit);
  numEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); numEl.blur(); return; }

    // Arrow keys bump the value; Shift makes it a 10x jump (Figma/Adobe).
    // We handle it ourselves (not the native ±step) so it routes through
    // commit() — same clamp/snap/sync/rebuild path as typing then blur.
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      const step = parseFloat(sliderEl.step) || 1;
      const dir = e.key === 'ArrowUp' ? 1 : -1;
      const delta = (e.shiftKey ? step * 10 : step) * dir;

      e.preventDefault();
      const current = parseFloat(numEl.value);
      const base = Number.isNaN(current) ? parseFloat(sliderEl.value) : current;
      numEl.value = String(base + delta);
      commit();
    }
  });
}

// Keep each number field's disabled state in lockstep with its slider.
export function syncNumberDisabled() {
  numberPairs.forEach(({ num, slider }) => { num.disabled = slider.disabled; });
}
