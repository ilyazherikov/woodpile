// =============================================================
// modes/index.js
// The fill modes. Every mode is one object with the same shape, so the rest of
// the app never asks "which mode is it?", it asks the current mode.
//
// To add a mode: write modes/<name>.js, list it below, and add its button and
// its sliders (class "control", data-mode="<name>") to index.html.
//
//   params       the mode's own settings, read by its code: { key: value }
//   sliders      { params key: slider id }. app.js wires them, seeds params
//                from the sliders' HTML defaults and resets them.
//   toggles      same for checkboxes (optional)
//   physics      this mode's { min, max, value } for Cursor force and Brush size
//   shape        what physics.js should make of the items: 'rect' | 'circle' | 'poly'
//   init(hooks)  gets { rebuildPattern, syncExpandBtn } from app.js (optional)
//   enter()      the mode was selected; rebuild() follows (optional)
//   leave()      another mode was selected: drop the built pattern
//   rebuild()    text, font, size or a setting changed: build the pattern again
//   paramChanged()      a setting of this mode changed (optional; without it
//                       app.js calls rebuild)
//   textColorChanged()  only for modes that pre-render in the text colour (optional)
//   fontChanged()       a new font file was applied (optional)
//   canExpand()  can "Go to physics" be pressed now?
//   makeItems()  the pattern as physics items, null if there is nothing to
//                send; may be async
//   draw(p)               Step 1: the static pattern
//   drawBodies(p, bodies) Step 2: the same shapes, moved by physics
//   bodyToSvg(b, fill)    one body as an SVG element
// =============================================================
import { state } from '../state.js';
import { line } from './line.js';
import { circle } from './circle.js';
import { diamond } from './diamond.js';

export const MODES = { line, circle, diamond };

export const currentMode = () => MODES[state.mode];
