// =============================================================
// text-layout.js
// Where the text goes on the canvas: line breaks, widths, and whether the text
// fits. Same for every fill mode, so the textarea caret always matches.
// =============================================================
import { state, shared, getCanvasPadding } from './state.js';

const textInput = document.getElementById('text-input');

// Shape `str` with the current font: a fontkit glyph run.
// Some fonts make fontkit give a combining mark the font lacks no width. Its
// placeholder (glyph 0) is then drawn over the next letter, and the caret drifts
// off the glyphs, so the placeholder gets its own width back.
export function shapeText(str) {
  const run = shared.fontInstance.layout(str);
  run.glyphs.forEach((glyph, i) => {
    const pos = run.positions[i];
    if (glyph.id === 0 && pos.xAdvance === 0) pos.xAdvance = glyph.advanceWidth;
  });
  return run;
}

// Rendered width of `str` in canvas px at `size`, from the font's own
// glyph metrics. Used for the per-line alignment offset (center/right),
// so the offset matches the glyphs fontkit actually draws.
export function widthPx(str, size) {
  if (!str) return 0;
  const upm = shared.fontInstance.unitsPerEm || shared.font.unitsPerEm;
  return (shapeText(str).advanceWidth * size) / upm;
}

// ---- Line breaking: the browser is the single source of truth ----
//
// The caret lives in the transparent #text-input textarea, which the
// BROWSER wraps using the Unicode line-breaking rules: besides spaces
// they allow breaks after '-', around '/', '\' and other punctuation,
// and Chrome, Firefox and Safari apply them slightly differently. Any
// wrapper re-implemented in JS (the old one broke only at spaces) breaks
// lines at different places than the textarea, the remaining text shifts,
// and the caret drifts away from the drawn glyphs.
//
// So instead of wrapping on its own, the canvas asks the browser where it
// would break the text: a hidden mirror element is styled to wrap exactly
// like the textarea, the text is put in it, and the visual lines are read
// back from the layout. Canvas and caret then always agree on the lines,
// in every browser, by construction.

// Properties copied from the textarea's COMPUTED style, so future CSS
// changes and the browser's own textarea defaults are picked up
// automatically. font-size and font-variation-settings are deliberately
// NOT copied — see layoutLinesAtSize().
const MIRROR_COPIED_PROPS = [
  'font-family', 'font-weight', 'font-style', 'font-stretch',
  'font-kerning', 'font-optical-sizing', 'font-feature-settings', 'font-variant',
  'letter-spacing', 'word-spacing', 'text-transform', 'text-rendering',
  'white-space', 'word-break', 'overflow-wrap', 'line-break', 'hyphens',
  'tab-size',
];

// Fixed mirror line height, as a multiple of the font size. It never
// affects where lines break; it only keeps line tops well apart.
const MIRROR_LINE_HEIGHT = 1.5;

// One mirror element + Text node, created on first use and reused.
let lineMirror = null;

let lineMirrorText = null;

function getLineMirror() {
  if (!lineMirror) {
    lineMirror = document.createElement('div');
    lineMirror.setAttribute('aria-hidden', 'true');
    lineMirror.style.cssText =
      'position: absolute; left: -99999px; top: 0; visibility: hidden;' +
      ' pointer-events: none; padding: 0; border: 0; margin: 0;' +
      ' box-sizing: content-box; height: auto;';
    lineMirrorText = document.createTextNode('');
    lineMirror.appendChild(lineMirrorText);
    document.body.appendChild(lineMirror);
  }
  return lineMirror;
}

// Split `text` into visual lines at an EXPLICIT font size, exactly where
// the textarea would break it (see above). Returns one string per visual
// line; explicit '\n' starts a new paragraph (an empty one -> ''), and the
// spaces hanging at a soft break are dropped so the canvas alignment
// offsets match the textarea. Line height does NOT affect wrapping — only
// the vertical block height, which callers compute separately.
//
// The font size comes from the `size` argument and the variation from
// `state.axes` at call time (not from the textarea), because the fit
// checks probe sizes / axis values the textarea doesn't have yet.
function layoutLinesAtSize(text, size) {
  const availW = getTextFrame().w;

  const mirror = getLineMirror();
  const cs = getComputedStyle(textInput);
  for (const prop of MIRROR_COPIED_PROPS) {
    mirror.style.setProperty(prop, cs.getPropertyValue(prop));
  }
  mirror.style.width = availW + 'px';
  mirror.style.fontSize = size + 'px';
  mirror.style.lineHeight = String(MIRROR_LINE_HEIGHT);
  // Same format as applyVariationCSS().
  mirror.style.fontVariationSettings = Object.entries(state.axes)
    .map(([t, v]) => `"${t}" ${v}`).join(', ');

  const range = document.createRange();
  const halfLine = (size * MIRROR_LINE_HEIGHT) / 2;
  const out = [];

  for (const para of text.split('\n')) {
    if (para.length === 0) { out.push(''); continue; }
    lineMirrorText.data = para;

    // UTF-16 start offset of every code point (plus the end), so a
    // surrogate pair (emoji etc.) is always measured — and split — whole.
    const starts = [];
    for (let i = 0; i < para.length; ) {
      starts.push(i);
      const c = para.charCodeAt(i);
      i += (c >= 0xd800 && c <= 0xdbff && i + 1 < para.length) ? 2 : 1;
    }
    const n = starts.length;
    starts.push(para.length);

    // Top of the line box holding code point k.
    const topAt = (k) => {
      range.setStart(lineMirrorText, starts[k]);
      range.setEnd(lineMirrorText, starts[k + 1]);
      const rects = range.getClientRects();
      return rects.length ? rects[0].top : range.getBoundingClientRect().top;
    };

    // Line tops are non-decreasing with the index, so the end of each
    // line is binary-searched: O(lines x log n) rect lookups.
    let k = 0;
    while (k < n) {
      const top0 = topAt(k);
      let lo = k, hi = n - 1;          // invariant: lo is on this line
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (Math.abs(topAt(mid) - top0) < halfLine) lo = mid;
        else hi = mid - 1;
      }
      let line = para.slice(starts[k], starts[lo + 1]);
      // Spaces at a soft break hang at the end of the line in pre-wrap;
      // drop them (never on the paragraph's last line, never leading).
      if (lo + 1 < n) line = line.replace(/ +$/, '');
      out.push(line);
      k = lo + 1;
    }
  }
  lineMirrorText.data = '';
  return out;
}

// Current-state wrapper: wraps at the current font size and reports the
// line height + total block height for the current lineHeightPct.
function layoutLines(text) {
  const lines = layoutLinesAtSize(text, state.fontSize);
  const lineHeight = state.fontSize * (state.lineHeightPct / 100);
  return { lines, lineHeight, height: lines.length * lineHeight };
}

// Does `textInput.value` fit vertically at the given size AND line
// height? Wrapping depends on size only; line height scales the block
// height. Same maxH (the text frame's) as the typing overflow
// rule, so both sliders stay consistent with typing behavior.
export function textFits(size, lhPct) {
  const lines = layoutLinesAtSize(textInput.value, size);
  const blockH = lines.length * size * (lhPct / 100);
  return blockH <= getTextFrame().h;
}

// True if `text` fits vertically at the current font size + line
// height. Wrapping depends on size only; line height scales the block
// height. Same threshold (the text frame's height) as the slider clamps.
export function fitsVertically(text) {
  const lines = layoutLinesAtSize(text, state.fontSize);
  const blockH = lines.length * state.fontSize * (state.lineHeightPct / 100);
  return blockH <= getTextFrame().h;
}

// ---- Text frame: how the text follows the window size ----
//
// The text frame is the area the text is laid out in, without padding.
// Normally it is exactly the canvas area. Resizing the window or changing
// the font fits the font size to it, both ways, from `fontBase`: the size the
// user last set and the frame it was set in. Always scaling from there
// (never from the previous step) means no rounding builds up, and going
// back to the old window size gives the old font size.
//
// At the slider's minimum the size stops. From there the frame stays
// larger than the canvas, so the lines keep their breaks and the canvas
// edges crop the text instead.
let textFrame = null; // { w, h, canvasW, canvasH }: frame + the canvas area it's for
let fontBase = null;  // { size, w, h }

// Canvas area inside the padding (at least 1px, so it's safe to divide by).
function canvasArea() {
  const margin = getCanvasPadding();
  return {
    w: Math.max(1, shared.p5.width - 2 * margin),
    h: Math.max(1, shared.p5.height - 2 * margin),
  };
}

export function getTextFrame() {
  if (!textFrame) {
    const { w, h } = canvasArea();
    textFrame = { w, h, canvasW: w, canvasH: h };
    setFontBase();
  }
  return textFrame;
}

// Call when the user changes the font size: scaling now starts from here.
export function setFontBase() {
  const { w, h } = getTextFrame();
  fontBase = { size: state.fontSize, w, h };
}

// The canvas changed before there was any text: start over from its new size.
export function resetTextFrame() {
  textFrame = fontBase = null;
}

// Where the frame starts relative to the canvas area: 0, or negative when
// the frame is wider. Follows the alignment, so left-aligned text is
// cropped on the right, right-aligned on the left, centred on both sides.
function textFrameOffsetX() {
  const extra = getTextFrame().w - textFrame.canvasW;
  if (state.align === 'center') return -extra / 2;
  return state.align === 'right' ? -extra : 0;
}

// Distance from the top of a line to its baseline, as the browser lays out the
// textarea: it puts half of the line spacing above the glyphs. Measured
// rather than computed, because browsers don't all take the font's ascent and
// descent from the same table fontkit does.
function browserBaseline() {
  const mirror = getLineMirror();
  mirror.style.fontFamily = getComputedStyle(textInput).fontFamily;
  mirror.style.fontSize = state.fontSize + 'px';
  mirror.style.lineHeight = String(state.lineHeightPct / 100);
  // An empty inline-block stands on the baseline.
  const probe = document.createElement('span');
  probe.style.cssText = 'display: inline-block; width: 0; height: 0;';
  mirror.appendChild(probe);
  const y = probe.getBoundingClientRect().bottom - mirror.getBoundingClientRect().top;
  probe.remove();
  return y;
}

// Distance from the top of the frame to the first baseline on the canvas.
// It doesn't depend on the line height.
function canvasBaseline() {
  const upm = shared.fontInstance.unitsPerEm || shared.font.unitsPerEm;
  return (shared.fontInstance.ascent * state.fontSize) / upm;
}

// Lay the transparent textarea over the frame and shift its text onto the
// drawn glyphs, so the caret, the selection and clicks match them. Call after
// the frame, alignment, font, size, line height or axes change.
export function syncTextareaFrame() {
  const { w, h, canvasW, canvasH } = getTextFrame();
  const shift = shared.fontInstance ? canvasBaseline() - browserBaseline() : 0;
  // Down: more padding. Up: move the whole field. Either way it still covers
  // the canvas, so a click anywhere reaches it.
  const down = Math.max(0, shift);
  const up = Math.max(0, -shift);
  textInput.style.left = textFrameOffsetX() + 'px';
  textInput.style.top = -up + 'px';
  textInput.style.paddingTop = getCanvasPadding() + down + 'px';
  textInput.style.width = `calc(100% + ${w - canvasW}px)`;
  // With a tight line height the caret is taller than its line and hangs
  // below the last one by `down`: the second `down` leaves room for it, or
  // the field would scroll away from the glyphs.
  textInput.style.height = `calc(100% + ${h - canvasH + up + 2 * down}px)`;
}

// Has the canvas changed since the text was last fitted to it?
export function canvasChanged() {
  const { canvasW, canvasH } = getTextFrame();
  const area = canvasArea();
  return area.w !== canvasW || area.h !== canvasH;
}

// Fit state.fontSize (within min..max) and the frame to the current canvas
// and font, starting from fontBase. So a wide font shrinks the text, and a
// narrower one brings it back, up to the size the user set. Doesn't edit the
// text, rebuild the pattern or update the font size controls.
export function fitTextToCanvas(min, max) {
  getTextFrame(); // makes sure fontBase is set
  const area = canvasArea();

  // The tighter side decides, so text that fitted keeps fitting.
  const scale = Math.min(area.w / fontBase.w, area.h / fontBase.h);
  const scaled = Math.floor(fontBase.size * scale + 1e-6);
  state.fontSize = Math.min(max, Math.max(min, scaled));
  const k = state.fontSize / fontBase.size;
  textFrame = {
    w: Math.max(area.w, fontBase.w * k),
    h: Math.max(area.h, fontBase.h * k),
    canvasW: area.w, canvasH: area.h,
  };

  // Text typed after fontBase was set, or a wider font, may need more room
  // than there was: then take the largest size that fits.
  if (!textFits(state.fontSize, state.lineHeightPct)) {
    state.fontSize = largestFitting(
      min, state.fontSize - 1, (size) => textFits(size, state.lineHeightPct), min
    );
    // Doesn't fit even at the minimum: extend the frame below the canvas,
    // so typing never truncates text that is merely cropped.
    textFrame.h = Math.max(textFrame.h, layoutLines(textInput.value).height);
  }
  syncTextareaFrame();
}

// Largest whole number in lo..hi for which fits(n) is true, or `none`.
// Binary search: every probe is a full re-layout of the text.
export function largestFitting(lo, hi, fits, none) {
  let best = none;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid)) { best = mid; lo = mid + 1; }
    else { hi = mid - 1; }
  }
  return best;
}

// Longest prefix of `text` that fits vertically, or '' if not even one
// character does.
//
// Block height is non-decreasing in prefix length (adding characters can
// only extend the last line or wrap a new one), so the fits/overflows
// boundary is monotonic and can be BINARY-SEARCHED rather than scanned.
// That matters because every probe is a full re-layout, and each layout
// shapes every word with fontkit: a linear scan cost O(n) layouts over an
// O(n) string, so pasting a few thousand characters froze the tab for
// seconds. This costs O(log n) layouts for the same answer — the previous
// word-then-character walk also converged on the longest fitting prefix,
// just the slow way.
export function truncateToFit(text) {
  if (fitsVertically(text)) return text;

  let lo = 0;                 // fits — or the '' fallback if nothing does
  let hi = text.length - 1;   // the full string is known NOT to fit
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fitsVertically(text.slice(0, mid))) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

// Every non-empty line of the text, placed on the canvas at the current size
// and alignment: { scale, lines: [{ text, originX, baselineY }] }, where
// scale is font units -> px.
export function placeLines() {
  const margin = getCanvasPadding();
  const { lines, lineHeight } = layoutLines(textInput.value);
  const upm = shared.fontInstance.unitsPerEm || shared.font.unitsPerEm;
  const scale = state.fontSize / upm;
  const firstBaseline = margin + canvasBaseline();

  // Each line's X origin is offset by its rendered width vs the available
  // width so the block aligns left / center / right. widthPx() measures
  // the same glyphs that are drawn, so the end of a right-aligned line
  // lands exactly on the right margin.
  const availW = getTextFrame().w;
  const left = margin + textFrameOffsetX();
  const placed = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    const lineW = widthPx(lines[i], state.fontSize);
    let originX = left; // left (default)
    if (state.align === 'center') originX = left + (availW - lineW) / 2;
    else if (state.align === 'right') originX = left + (availW - lineW);
    if (originX < left) originX = left; // never offset left of the frame
    placed.push({ text: lines[i], originX, baselineY: firstBaseline + i * lineHeight });
  }
  return { scale, lines: placed };
}

// Call addGlyph(path, tf, id) for every glyph of the text that has an outline.
export function eachGlyphOutline(addGlyph) {
  const { scale, lines } = placeLines();
  for (const { text, originX, baselineY } of lines) {
    addLineOutlines(text, originX, baselineY, scale, addGlyph);
  }
}

// Shape one line with fontkit and call addGlyph(path, tf, id) for every glyph
// that has an outline. Glyph paths are in font units, y-up; `tf` maps
// them to canvas px (scale by `scale`, flip y about the baseline).
function addLineOutlines(text, originX, baselineY, scale, addGlyph) {
  const run = shapeText(text);
  let penX = 0;
  for (let i = 0; i < run.glyphs.length; i++) {
    const glyph = run.glyphs[i];
    const pos = run.positions[i];
    const gx = penX + pos.xOffset;
    const gy = pos.yOffset;
    const tf = (x, y) => ({
      x: originX + (gx + x) * scale,
      y: baselineY - (gy + y) * scale,
    });
    if (glyph.path && glyph.path.commands.length) {
      addGlyph(glyph.path, tf, glyph.id);
    }
    penX += pos.xAdvance;
  }
}
