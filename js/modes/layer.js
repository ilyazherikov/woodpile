// =============================================================
// modes/layer.js
// Offscreen canvas for modes that pre-render their static pattern.
// =============================================================
import { shared } from '../state.js';

// An empty offscreen p5.Graphics matching the main canvas's size and
// pixelDensity: `layer` itself, resized if needed, or a new one if null.
export function clearedLayer(layer) {
  const p = shared.p5, w = p.width, h = p.height, pd = p.pixelDensity();
  if (!layer) {
    layer = p.createGraphics(w, h);
    layer.pixelDensity(pd);
    layer.elt.style.display = 'none'; // offscreen only (never shown)
  } else if (layer.width !== w || layer.height !== h || layer.pixelDensity() !== pd) {
    layer.pixelDensity(pd);
    layer.resizeCanvas(w, h);
  }
  layer.clear();
  return layer;
}
