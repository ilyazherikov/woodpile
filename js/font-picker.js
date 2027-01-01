// =============================================================
// font-picker.js
// The font field: Google Fonts search, filters, previews, downloads, and the
// list of fonts uploaded this session. Whatever is picked goes to app.js's
// loadFontFile() (passed in by initFontPicker).
// =============================================================

// The family list is fetched live from the Google Fonts Developer API:
// every family with its category, scripts (subsets), whether it is
// variable, and a direct file URL, in popularity order. Picking a result
// downloads that TTF from fonts.gstatic.com and feeds it through
// loadFontFile() — the same path a manual upload takes — so parsing,
// validation and the axis sliders behave identically for both.
// There is deliberately no offline fallback: when Google can't be
// reached the picker says so and offers "Try again".
export const fontPicker = document.getElementById('font-picker');
const fontSearch = document.getElementById('font-search');
const fontDropdown = document.getElementById('font-dropdown');
const fontResults = document.getElementById('font-results');
const fontFilters = document.getElementById('font-filters');
const fontNotice = document.getElementById('font-notice');
const fontNoticeTitle = document.getElementById('font-notice-title');
const fontNoticeDetail = document.getElementById('font-notice-detail');

const fontError = document.getElementById('font-error'); // the upload error, shared with app.js

// app.js's loadFontFile(file, { label }): applies a font, resolves to success.
let loadFontFile = null;
export function initFontPicker(hooks) {
  loadFontFile = hooks.loadFontFile;
}

const FONTS_API_URL = 'https://www.googleapis.com/webfonts/v1/webfonts';
// Browser key for the Web Fonts Developer API. Anyone who opens the page
// can read it, so restrict it in Google Cloud (HTTP referrers + this one
// API only).
const FONTS_API_KEY = 'AIzaSyCeRx3OXm03drGHVpV-0hW-PVqpxLPryz0';
// How long to wait for Google to start answering (the body can take longer).
const REQUEST_TIMEOUT_MS = 20000;
const FONT_PREVIEW_CSS = 'https://fonts.googleapis.com/css2';
// Preview faces are renamed with this prefix so a preview of, say, Inter
// (a few glyphs only) can never override the UI's own Inter.
const FONT_PREVIEW_PREFIX = 'wp-preview ';
const MAX_FONT_RESULTS = 60;
const MAX_SCRIPT_LABELS = 4;

let fontIndex = null;        // { rows } once the API answered
let fontIndexPromise = null;
let committedLabel = '';     // what the field shows when it isn't being edited
let searchQuery = '';
let shownRows = [];          // rows currently rendered as options
let activeIdx = -1;
let isOpen = false;
let justFocused = false;
let pickToken = 0;           // invalidates an in-flight Google download
let failedRow = null;        // the pick the "Try again" button repeats

const normalizeName = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const cssString = (s) => s.replace(/["\\]/g, '\\$&');

// ---- Talking to Google ----------------------------------------------
class GoogleFontsError extends Error {
  constructor(kind, status) {
    super(kind);
    this.kind = kind;        // 'offline' | 'network' | 'http'
    this.status = status;
  }
}
async function fetchGoogle(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(url, { signal: ctrl.signal });
  } catch {
    throw new GoogleFontsError(navigator.onLine === false ? 'offline' : 'network');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new GoogleFontsError('http', res.status);
  return res;
}
// A heading plus a one-line explanation, shared by both error spots.
function describeFontError(err) {
  const upload = 'You can still upload your own font file.';
  if (err?.kind === 'offline') {
    return { title: 'You’re offline', detail: `Reconnect to use Google Fonts. ${upload}` };
  }
  if (err?.kind === 'http') {
    return { title: 'Google Fonts returned an error', detail: `It answered with status ${err.status}. Try again in a moment. ${upload}` };
  }
  return { title: 'Can’t reach Google Fonts', detail: `Check your connection. ${upload}` };
}

// Subsets that name a script. "menu" is only the font-picker preview
// subset, and "*-ext" are extra glyph ranges of a script already listed,
// so a font counts as Cyrillic only when it has the plain cyrillic set.
function scriptsFor(subsets = []) {
  let slugs = [...new Set(subsets)].filter((s) => s !== 'menu' && !s.endsWith('-ext'));
  if (!slugs.length) slugs = [...new Set(subsets.filter((s) => s.endsWith('-ext')).map((s) => s.slice(0, -4)))];
  const rank = (s) => (s === 'latin' ? 0 : s === 'cyrillic' ? 1 : 2);
  slugs.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return slugs.map((slug) => ({
    slug,
    label: slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
  }));
}

function loadFontIndex() {
  if (!fontIndexPromise) {
    const params = new URLSearchParams({
      key: FONTS_API_KEY,
      sort: 'popularity',
      capability: 'VF',            // variable fonts come as one variable file
      fields: 'items(family,category,subsets,axes,files)',
    });
    fontIndexPromise = fetchGoogle(`${FONTS_API_URL}?${params}`)
      .then((res) => res.json())
      .then(({ items }) => {
        const rows = [];
        for (const f of items || []) {
          const files = f.files || {};
          const url = files.regular || Object.values(files)[0];
          if (!url) continue;
          const key = normalizeName(f.family);
          const scripts = scriptsFor(f.subsets);
          rows.push({
            name: f.family,
            key,
            compact: key.replace(/ /g, ''),
            url: url.replace(/^http:/, 'https:'),
            variable: Array.isArray(f.axes) && f.axes.length > 0,
            category: f.category || '',
            scripts,
            scriptSet: new Set(scripts.map((s) => s.slug)),
          });
        }
        if (!rows.length) throw new GoogleFontsError('network');
        return { rows };
      })
      .catch((err) => { fontIndexPromise = null; throw err; });
  }
  return fontIndexPromise;
}

// A query names a script when it is that script's name ("arabic") or,
// from 3 letters on, the start of it ("ara", "chinese" matches all
// three Chinese subsets). Two letters would pull in every Latin font as
// soon as someone types "la".
function matchesScript(row, q) {
  return row.scripts.some(({ slug }) => {
    const name = normalizeName(slug);
    return name === q || (q.length >= 3 && name.startsWith(q));
  });
}

// Rank: exact, prefix, word-prefix, all-words-anywhere, ignoring spaces,
// then fonts that only match by a supported script's name.
// Array.sort is stable, so ties keep Google's popularity order.
function searchFonts(query, rows) {
  const q = normalizeName(query);
  const tokens = q.split(' ');
  const qc = tokens.join('');
  const hits = [];
  for (const row of rows) {
    let score;
    if (row.key === q) score = 0;
    else if (row.compact.startsWith(qc)) score = 1;
    else if (tokens.every((t) => row.key.includes(t))) {
      score = row.key.split(' ').some((w) => w.startsWith(tokens[0])) ? 2 : 3;
    } else if (row.compact.includes(qc)) score = 4;
    else if (matchesScript(row, q)) score = 5;
    else continue;
    hits.push({ row, score });
  }
  // Script-only matches stay in popularity order; shorter names first
  // only makes sense when the name itself matched.
  hits.sort((a, b) => a.score - b.score
    || (a.score < 5 ? a.row.name.length - b.row.name.length : 0));
  return hits.map((h) => h.row);
}

// ---- Fonts uploaded this session ("Local") ----------------------------
// Every file uploaded or dropped is remembered in memory (newest first)
// so it can be picked again without re-uploading. Nothing is persisted:
// a page reload clears the list.
const localFonts = [];
// A script counts as covered when the font has its basic letters.
const SCRIPT_PROBES = [
  ['latin', [0x41, 0x61]], ['cyrillic', [0x410, 0x430]], ['greek', [0x391, 0x3B1]],
  ['armenian', [0x531, 0x561]], ['georgian', [0x10D0]], ['hebrew', [0x5D0]],
  ['arabic', [0x627]], ['devanagari', [0x905]], ['thai', [0xE01]],
  ['vietnamese', [0x1EA0, 0x1A1]], ['japanese', [0x3042]], ['korean', [0xAC00]],
];
function detectScripts(parsed) {
  const has = (cp) => { try { return parsed.hasGlyphForCodePoint(cp); } catch (err) { return false; } };
  const found = SCRIPT_PROBES.filter(([, cps]) => cps.every(has)).map(([slug]) => slug);
  if (has(0x4E00) && !found.includes('japanese') && !found.includes('korean')) found.push('chinese');
  return found;
}
export function registerLocalFont(file, parsed, name) {
  const id = `${file.name}|${file.size}|${file.lastModified}`;
  if (localFonts.some((r) => r.id === id)) return;
  const key = normalizeName(name);
  const scripts = scriptsFor(detectScripts(parsed));
  localFonts.unshift({
    id, file, name, key,
    compact: key.replace(/ /g, ''),
    variable: !!(parsed.variationAxes && Object.keys(parsed.variationAxes).length),
    category: '',                      // unknown for a file: category chips don't hide it
    scripts,
    scriptSet: new Set(scripts.map((s) => s.slug)),
  });
}

// ---- Filters (remembered between visits) --------------------------------
const FILTER_STORAGE_KEY = 'woodpile.fontFilters';
const SCRIPT_FILTERS = ['latin', 'cyrillic'];
const CATEGORY_FILTERS = ['sans-serif', 'serif', 'monospace', 'display', 'handwriting'];
const FILTER_LABELS = {
  latin: 'Latin', cyrillic: 'Cyrillic',
  'sans-serif': 'Sans', serif: 'Serif', monospace: 'Mono',
  display: 'Display', handwriting: 'Handwriting',
};
// Scripts combine with AND (a font must cover every chosen script);
// categories combine with OR (any chosen category).
const fontFilter = { scripts: new Set(), categories: new Set(), variable: false };

function loadFilterState() {
  try {
    const saved = JSON.parse(localStorage.getItem(FILTER_STORAGE_KEY) || 'null');
    if (!saved || typeof saved !== 'object') return;
    for (const s of saved.scripts || []) if (SCRIPT_FILTERS.includes(s)) fontFilter.scripts.add(s);
    for (const c of saved.categories || []) if (CATEGORY_FILTERS.includes(c)) fontFilter.categories.add(c);
    fontFilter.variable = saved.variable === true;
  } catch (err) { /* storage blocked or corrupt: start unfiltered */ }
}
function saveFilterState() {
  try {
    localStorage.setItem(FILTER_STORAGE_KEY, JSON.stringify({
      scripts: [...fontFilter.scripts],
      categories: [...fontFilter.categories],
      variable: fontFilter.variable,
    }));
  } catch (err) { /* storage blocked: the filters just won't persist */ }
}
const filtersActive = () =>
  fontFilter.scripts.size > 0 || fontFilter.categories.size > 0 || fontFilter.variable;
function clearFilters() {
  fontFilter.scripts.clear();
  fontFilter.categories.clear();
  fontFilter.variable = false;
  saveFilterState();
  syncFilterChips();
}
function syncFilterChips() {
  fontFilters.querySelectorAll('.font-chip').forEach((chip) => {
    const { group, value } = chip.dataset;
    const on = group === 'variable' ? fontFilter.variable : fontFilter[group].has(value);
    chip.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  orderChips();
}
const fontFilterRow = document.getElementById('font-filter-row');
// Selected chips go first (then the original order), so with the row
// collapsed the active filters are always the ones you can see.
function orderChips() {
  const on = (c) => c.getAttribute('aria-pressed') === 'true';
  [...fontFilterRow.querySelectorAll('.font-chip')]
    .sort((x, y) => on(y) - on(x) || Number(x.dataset.order) - Number(y.dataset.order))
    .forEach((c) => fontFilterRow.append(c));
}
fontFilterRow.querySelectorAll('.font-chip').forEach((c, i) => { c.dataset.order = i; });
const fontFiltersToggle = document.getElementById('font-filters-toggle');
// Collapsed row height in px, read from the CSS variable (single source).
const CHIP_ROW_COLLAPSED = parseFloat(
  getComputedStyle(fontFilterRow).getPropertyValue('--font-chip-height')
);
function setFiltersExpanded(open) {
  fontFilters.classList.toggle('is-expanded', open);
  fontFilterRow.style.maxHeight = `${open ? fontFilterRow.scrollHeight : CHIP_ROW_COLLAPSED}px`;
  const label = open ? 'Show fewer filters' : 'Show all filters';
  fontFiltersToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  fontFiltersToggle.setAttribute('aria-label', label);
  fontFiltersToggle.title = label;
}
fontFiltersToggle.addEventListener('click', () => {
  setFiltersExpanded(!fontFilters.classList.contains('is-expanded'));
});
// Scrolling the list means you're browsing, so fold the filters away.
// (A re-render resets scrollTop to 0, which must not count.)
fontResults.addEventListener('scroll', () => {
  if (fontResults.scrollTop > 0 && fontFilters.classList.contains('is-expanded')) {
    setFiltersExpanded(false);
  }
}, { passive: true });

function passesFilters(row) {
  for (const s of fontFilter.scripts) if (!row.scriptSet.has(s)) return false;
  if (fontFilter.categories.size && row.category && !fontFilter.categories.has(row.category)) return false;
  return !fontFilter.variable || row.variable;
}
function describeFilters() {
  const parts = [];
  if (fontFilter.scripts.size) parts.push([...fontFilter.scripts].map((s) => FILTER_LABELS[s]).join(' + '));
  if (fontFilter.categories.size) parts.push([...fontFilter.categories].map((c) => FILTER_LABELS[c]).join(' or '));
  if (fontFilter.variable) parts.push('Variable');
  return parts.join(', ');
}

// ---- Previews: each option renders in its own typeface -----------
// Google's css2 endpoint with &text= serves a tiny subset containing just
// the family name's glyphs, so a screenful of previews costs a few KB.
const previewRequested = new Set();
let previewStyle = null;
function loadPreview(name) {
  if (previewRequested.has(name)) return;
  previewRequested.add(name);
  const family = encodeURIComponent(name).replace(/%20/g, '+');
  const url = `${FONT_PREVIEW_CSS}?family=${family}&text=${encodeURIComponent(name)}&display=swap`;
  fetch(url)
    .then((res) => (res.ok ? res.text() : Promise.reject(new Error(`HTTP ${res.status}`))))
    .then((css) => {
      if (!previewStyle) {
        previewStyle = document.createElement('style');
        previewStyle.id = 'font-previews';
        document.head.appendChild(previewStyle);
      }
      previewStyle.appendChild(document.createTextNode(
        css.replace(/font-family:\s*'([^']*)'/g, `font-family: '${FONT_PREVIEW_PREFIX}$1'`)
      ));
    })
    .catch(() => { /* no preview: the row just keeps the UI font */ });
}
// Only fetch previews for rows that actually scroll into view.
const previewObserver = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    loadPreview(en.target.dataset.name);
    previewObserver.unobserve(en.target);
  }
}, { root: fontResults, rootMargin: '80px' });

// ---- Dropdown rendering -------------------------------------------
function openResults() {
  isOpen = true;
  fontDropdown.hidden = false;
  fontSearch.setAttribute('aria-expanded', 'true');
}
function closeResults() {
  isOpen = false;
  fontDropdown.hidden = true;
  fontSearch.setAttribute('aria-expanded', 'false');
  fontSearch.removeAttribute('aria-activedescendant');
  activeIdx = -1;
}
// A non-option row. `action` adds a button under the text:
// { id: 'retry-list' | 'clear-filters', label }.
function makeNote(className, text, action) {
  const li = document.createElement('li');
  li.className = className;
  li.setAttribute('role', 'presentation');
  li.textContent = text;
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'action secondary font-note-action';
    btn.dataset.action = action.id;
    btn.textContent = action.label;
    li.append(btn);
  }
  return li;
}
// The same heading / subcaption / button block, inside the dropdown.
function makeErrorNote({ title, detail }, action) {
  const li = document.createElement('li');
  li.className = 'font-empty font-error';
  li.setAttribute('role', 'presentation');
  const t = document.createElement('div');
  t.className = 'font-error-title';
  t.textContent = title;
  const d = document.createElement('div');
  d.className = 'font-error-detail';
  d.textContent = detail;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'action secondary font-note-action';
  btn.dataset.action = action.id;
  btn.textContent = action.label;
  li.append(t, d, btn);
  return li;
}
function setActive(idx, scroll = true) {
  const prev = fontResults.querySelector('[aria-selected="true"]');
  if (prev) prev.removeAttribute('aria-selected');
  activeIdx = idx;
  const el = idx >= 0 ? document.getElementById(`font-opt-${idx}`) : null;
  if (el) {
    el.setAttribute('aria-selected', 'true');
    fontSearch.setAttribute('aria-activedescendant', el.id);
    if (scroll) el.scrollIntoView({ block: 'nearest' });
  } else {
    fontSearch.removeAttribute('aria-activedescendant');
  }
}

function buildOption(row, i) {
  const li = document.createElement('li');
  li.className = 'font-option';
  li.id = `font-opt-${i}`;
  li.setAttribute('role', 'option');
  li.dataset.index = i;

  const main = document.createElement('span');
  main.className = 'font-option-main';
  const name = document.createElement('span');
  name.className = 'font-option-name';
  name.textContent = row.name;
  if (!row.file) {
    // Google rows preview in their own typeface; uploaded ones keep the UI font.
    li.dataset.name = row.name;
    name.style.fontFamily = `"${FONT_PREVIEW_PREFIX}${cssString(row.name)}", 'Inter', sans-serif`;
  }
  main.append(name);

  const tags = [];
  if (row.variable) tags.push({ text: 'Variable' });
  else if (row.file) tags.push({ text: 'Static' });
  if (tags.length) {
    const wrap = document.createElement('span');
    wrap.className = 'font-option-tags';
    for (const t of tags) {
      const tag = document.createElement('span');
      tag.className = 'font-option-tag';
      tag.textContent = t.text;
      wrap.append(tag);
    }
    main.append(wrap);
  }
  li.append(main);

  if (row.scripts.length) {
    const labels = row.scripts.map((s) => s.label);
    const meta = document.createElement('span');
    meta.className = 'font-option-meta';
    meta.textContent = labels.slice(0, MAX_SCRIPT_LABELS).join(' · ') +
      (labels.length > MAX_SCRIPT_LABELS ? ` +${labels.length - MAX_SCRIPT_LABELS}` : '');
    meta.title = labels.join(', ');
    li.append(meta);
  }
  return li;
}
// Uploaded fonts sit under their own heading, ahead of the Google list.
function renderUploaded(items, rows) {
  if (!rows.length) return;
  items.push(makeNote('font-group-label', 'Uploaded'));
  renderOptionRows(items, rows);
}
function renderOptionRows(items, rows) {
  for (const row of rows) {
    items.push(buildOption(row, shownRows.length));
    shownRows.push(row);
  }
}
function finishRender(items) {
  fontResults.replaceChildren(...items);
  fontResults.scrollTop = 0;
  fontResults.querySelectorAll('.font-option[data-name]').forEach((li) => previewObserver.observe(li));
  setActive(shownRows.length ? 0 : -1, false);
}

async function updateResults() {
  openResults();
  const typed = () => normalizeName(searchQuery) !== '';
  // Uploaded fonts always come first, and keep working while the Google
  // list is loading or unreachable.
  const currentLocals = () =>
    (typed() ? searchFonts(searchQuery, localFonts) : localFonts).filter(passesFilters);

  if (!fontIndex) {
    shownRows = [];
    const pending = [];
    renderUploaded(pending, currentLocals());
    pending.push(makeNote('font-empty', 'Loading fonts…'));
    finishRender(pending);
    try {
      fontIndex = await loadFontIndex();
    } catch (err) {
      if (!isOpen) return;
      shownRows = [];
      const failed = [];
      renderUploaded(failed, currentLocals());
      failed.push(makeErrorNote(describeFontError(err), { id: 'retry-list', label: 'Try again' }));
      finishRender(failed);
      return;
    }
    if (!isOpen) return; // the field lost focus while the list was loading
  }

  const isTyped = typed();
  const locals = currentLocals();
  const googleMatches = (isTyped ? searchFonts(searchQuery, fontIndex.rows) : fontIndex.rows)
    .filter(passesFilters);

  shownRows = [];
  const items = [];
  renderUploaded(items, locals);
  if (googleMatches.length) {
    const heading = !isTyped
      ? (filtersActive() ? `${googleMatches.length} fonts · ${describeFilters()}` : 'Popular')
      : (locals.length ? 'Google Fonts' : '');
    if (heading) items.push(makeNote('font-group-label', heading));
  }
  if (!locals.length && !googleMatches.length) {
    const q = searchQuery.trim();
    if (filtersActive()) {
      items.push(makeNote('font-empty',
        `${q ? `No fonts match “${q}”` : 'No fonts'} with ${describeFilters()}`,
        { id: 'clear-filters', label: 'Clear filters' }));
    } else {
      items.push(makeNote('font-empty', `No fonts match “${q}”`));
    }
  }
  renderOptionRows(items, googleMatches.slice(0, MAX_FONT_RESULTS));
  if (googleMatches.length > MAX_FONT_RESULTS) {
    items.push(makeNote('font-empty',
      `Showing ${MAX_FONT_RESULTS} of ${googleMatches.length}. Keep typing to narrow it down.`));
  }
  finishRender(items);
}

// ---- Choosing a font -----------------------------------------------
export function setFontLabel(name) {
  committedLabel = name;
  fontSearch.value = name;
  fontSearch.title = name;
}
// The spinner sits in the field while a download runs.
function setPickLoading(on) {
  fontPicker.classList.toggle('is-loading', on);
  fontSearch.setAttribute('aria-busy', on ? 'true' : 'false');
}
export function cancelPendingPick() {
  pickToken++;
  setPickLoading(false);
}
function showNotice(message, row) {
  failedRow = row || null;
  fontNoticeTitle.textContent = message.title;
  fontNoticeDetail.textContent = message.detail;
  fontNotice.hidden = false;
  fontPicker.classList.add('has-error');
}
function hideNotice() {
  failedRow = null;
  fontNotice.hidden = true;
  fontPicker.classList.remove('has-error');
}
async function downloadFont(row) {
  const res = await fetchGoogle(row.url);
  try {
    return await res.blob();
  } catch (err) {
    throw new GoogleFontsError(navigator.onLine === false ? 'offline' : 'network');
  }
}
async function pickLocalFont(row) {
  closeResults();
  hideNotice();
  cancelPendingPick();
  fontError.hidden = true;
  const ok = await loadFontFile(row.file, { label: row.name });
  if (!ok) fontSearch.value = committedLabel;
}
const pickRow = (row) => (row.file ? pickLocalFont(row) : pickGoogleFont(row));
async function pickGoogleFont(row) {
  closeResults();
  hideNotice();
  const token = ++pickToken;
  fontError.hidden = true;
  fontSearch.value = row.name;             // show the choice right away
  setPickLoading(true);
  try {
    const blob = await downloadFont(row);
    if (token !== pickToken) return;       // superseded by a newer pick / upload
    const file = new File([blob], `${row.name}.ttf`, { type: 'font/ttf' });
    const ok = await loadFontFile(file, { label: row.name });
    if (token === pickToken && !ok) fontSearch.value = committedLabel;
  } catch (err) {
    if (token === pickToken) {
      showNotice(describeFontError(err), row);
      fontSearch.value = committedLabel;
    }
  } finally {
    if (token === pickToken) setPickLoading(false);
  }
}

// ---- Field + list events ---------------------------------------------
// Warm the font list as soon as the pointer gets near the field.
fontPicker.addEventListener('pointerenter', () => {
  loadFontIndex().then((idx) => { fontIndex = idx; }).catch(() => {});
}, { once: true });

function startSearch() {
  searchQuery = '';
  hideNotice();
  fontSearch.select();       // typing replaces the current font's name
  updateResults();
}
fontSearch.addEventListener('focus', () => {
  justFocused = true;
  startSearch();
});
// Picking a font closes the list but leaves the field focused, so the next
// click brings no 'focus' event: open the list from the click itself.
fontSearch.addEventListener('click', () => {
  if (!isOpen) startSearch();
});
// A mouse click would otherwise drop the selection again on mouseup.
fontSearch.addEventListener('mouseup', (e) => {
  if (justFocused) { e.preventDefault(); justFocused = false; }
});
fontSearch.addEventListener('input', () => {
  searchQuery = fontSearch.value;
  updateResults();
});
fontSearch.addEventListener('blur', () => {
  justFocused = false;
  closeResults();
  if (!fontPicker.classList.contains('is-loading')) fontSearch.value = committedLabel;
});
fontSearch.addEventListener('keydown', (e) => {
  if (e.isComposing) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!isOpen) { updateResults(); return; }
    const n = shownRows.length;
    // From no highlight, Down starts at the first option and Up at the last.
    const from = activeIdx < 0 && e.key === 'ArrowUp' ? 0 : activeIdx;
    if (n) setActive((from + (e.key === 'ArrowDown' ? 1 : -1) + n) % n);
  } else if (e.key === 'Enter') {
    if (isOpen && activeIdx >= 0) {
      e.preventDefault();
      pickRow(shownRows[activeIdx]);
    }
  } else if (e.key === 'Escape') {
    if (isOpen) { e.preventDefault(); fontSearch.blur(); }
  }
});

// Keep the field focused while the list or chips are clicked, so blur
// doesn't close the dropdown before the click lands.
fontDropdown.addEventListener('mousedown', (e) => e.preventDefault());
fontResults.addEventListener('click', (e) => {
  const action = e.target.closest('.font-note-action');
  if (action) {
    if (action.dataset.action === 'clear-filters') clearFilters();
    updateResults();         // for 'retry-list' this refetches the list
    return;
  }
  const li = e.target.closest('.font-option');
  if (li) pickRow(shownRows[Number(li.dataset.index)]);
});
fontResults.addEventListener('mousemove', (e) => {
  const li = e.target.closest('.font-option');
  if (li && Number(li.dataset.index) !== activeIdx) setActive(Number(li.dataset.index), false);
});
// The highlight follows the cursor, so it goes when the cursor leaves the list.
fontResults.addEventListener('mouseleave', () => {
  if (activeIdx >= 0) setActive(-1, false);
});
fontFilters.addEventListener('click', (e) => {
  const chip = e.target.closest('.font-chip');
  if (!chip) return;
  const { group, value } = chip.dataset;
  if (group === 'variable') fontFilter.variable = !fontFilter.variable;
  else if (fontFilter[group].has(value)) fontFilter[group].delete(value);
  else fontFilter[group].add(value);
  saveFilterState();
  syncFilterChips();
  updateResults();
});
document.getElementById('font-retry').addEventListener('click', () => {
  const row = failedRow;
  if (row) pickGoogleFont(row);
});

loadFilterState();
syncFilterChips();
