// =============================================================
// missing-glyph.js
// Keeps the caret on the drawn glyphs when the font lacks a character.
// =============================================================
import { shared } from './state.js';

// For a character the font doesn't have (an emoji, a Chinese character) the canvas
// draws the font's own placeholder, glyph 0. The browser would take the
// character from a system font instead, with another width, and the caret would
// drift. So the textarea has a second font, 'MissingGlyph': every character in
// it is the same blank glyph, scaled here to the placeholder's width.
//
// Built by tools/make-missing-glyph-font.py. Embedded rather than a separate
// file, so that a new scale applies at once: the layout is measured right after.
const FONT = 'd09GMgABAAAAAAJUAA0AAAAABWQAAAIDAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGhYbRBxEBmAAhCkKFDgBNgIkAxALCgAEIAWBDQcgG5UEAK4KbGPa0BUaV/nFsVwTmidG5AbiQCIefq6cl5/b4+yVOEVQtcjCsWNnqwBIbY1YYerItbIc/vnvYu+foV3ZlTDxwKJAPcIBSbsQxDafI+OzSEvz5BExAxmOjUZ5CS7FA6nCMUJdPeE/d/x2+8YBJx7qASZtCeUcaXagGQUBwUHdMItRvNQNk/iwYAoQUYkIGvOdYq7Zf35+OJlLQVuyM4jZbiGIBrqOsNactgteUde5ZpSyhUbUEruMl1aVX0A6W4MKI5hrmcBHDR4j/l+YJ7BGq2WT7BjnMV7QwsLBIyAiIaOgoqFjYGJh4+Di4RMQEhGTkCJNhiw58jCQywCWSSvPEDzHcxS8oJwEoZyCcgoUymnoLSmht9QDKvSW1YK3CAveseA9Cgs+sHACYeEkCxsUFvZpJxDaSdo+Cu2M2o0zNmkb23WGs7q2vQ7/QPhf/rP47///BpMBHXTfEbof6n5KoftlBjcRGdySwV0UGdyTYQuRYUcYrlBkuJE6EA2avlA0MzXTgYAajCEoqAE1CFAyj84bQBAuru9VS/HTsjb4vC4k6GOYMIGiAqG0XirfUD4xIQCAumzUYCCoFQEVAABqOw2I+RJQGTXfkvootnj2o9I4shrZ6yQPPrLPS77U8YGzt+evUvHVErmA6SPR6SRKEdNbblGLvQQig5yjJQoAAAA=';

const style = document.head.appendChild(document.createElement('style'));
let scale = null;

function setScale(value) {
  if (value === scale) return; // Firefox takes a while to replace a font
  scale = value;
  style.textContent = `@font-face { font-family: 'MissingGlyph'; ` +
    `src: url(data:font/woff2;base64,${FONT}); size-adjust: ${scale * 100}%; }`;
}
setScale(1);

// Resolves when the browser has decoded the font.
export function loadMissingGlyph() {
  return document.fonts.load('16px "MissingGlyph"');
}

// Call when the font or its axes change.
export function syncMissingGlyph() {
  const font = shared.fontInstance;
  setScale(font.getGlyph(0).advanceWidth / font.unitsPerEm);
}
