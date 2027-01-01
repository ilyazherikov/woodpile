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
const FONT = 'd09GMgABAAAAAAHMAA0AAAAABEAAAAF7AAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGhYbRBxEBmAAggkKFDgBNgIkAwoLCgAEIAWBDQcgG28DIK4GbCc9MJk08eBbhXjkUMpmrdmc0AkJWrbM7X6pCpB0RVfY1o1DIhUWRRcOZXHNGO55nrz93aigTcLAOg8sCogTjXBWEj9rbgeWL3EtmUwimEWf7eHcjg3DVHWsi58ReMLG4PmCpMIxQl09dXL8HeEooQaYtCWiGaUBYAKQpywImkIRkv2LJRgDIhoRwdCiXTldtwOmwmyGkHvvFYYgqiD6oouIpsZ2d79i2oxSRtZRCQfkZdnoA/AelhU06GBONcSnKZ4RbcO8gHVZExtib8AzPliGQGFwBBIyCioaOgYmFjYOLh4+ASERMQkp0mTIkiMPBrcAOliWfyC0ibah0HaLGYhpYpoXxTSfPgMCKugjKKiACgKUlDXzAxCEp5v7seZvpQ74/gmPMDRE0YBQlh1S/ihfhgIASBkAgqoIaAAAUO0rIBZEQKNnQZU6JbZsMRtTV5u/UNBfjdfJqXK5a/Y4Nc1DArnkEoYhVFlyokmKncs+dOkWAAAAAA==';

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
