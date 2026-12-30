// =============================================================
// recording.js
// "Record video" (Step 2): films the canvas into an MP4 and downloads it.
//
// app.js calls captureFrame() from draw(), after the bodies and before the
// brush ring, so the ring never gets into the video (the system cursor isn't
// part of the canvas anyway). Each frame is copied and compressed right away
// by the browser's own H.264 encoder (WebCodecs); Mediabunny packs the
// result into an .mp4. Mediabunny is loaded on the first visit to Step 2.
// =============================================================
import { state } from './state.js';

const MAX_SECONDS = 10;
const FPS = 60;             // p5 draws at most this often
const MIN_SAVING_MS = 500;  // keep "Saving…" readable, don't flash it
const NOTICE_MS = 3000;     // how long an error stays on the button
const MAX_QUEUE = 8;        // frames waiting for the encoder; above that, skip
// H.264 limits at 60 fps (level 5.2). A bigger canvas is scaled down to fit.
const MAX_SIDE = 4096;
const MAX_PIXELS = 34560 * 256;

const btn = document.getElementById('record-btn');
const label = document.getElementById('record-label');
const timer = document.getElementById('record-timer');

let library = null;  // promise of the Mediabunny module
let rec = null;      // the recording in progress, null when idle
let available = false; // Step 2 is open

// The button's look, one of: idle | recording | saving | error.
function setButton(mode, text) {
  btn.dataset.state = mode;
  btn.disabled = mode === 'saving' || mode === 'error';
  label.textContent = text;
  timer.hidden = mode !== 'recording';
}
const setIdle = () => setButton('idle', 'Record video');

function showNotice(text) {
  setButton('error', text);
  setTimeout(() => { if (btn.dataset.state === 'error') setIdle(); }, NOTICE_MS);
}

function setTimer(seconds) {
  const text = `0:${String(Math.floor(seconds)).padStart(2, '0')}`;
  if (timer.textContent !== text) timer.textContent = text;
}

function loadLibrary() {
  library ??= import('../vendor/mediabunny/mediabunny.mjs').catch((err) => {
    library = null; // let the next click try again
    throw err;
  });
  return library;
}

// Step 2 opened / closed. Leaving Step 2 mid-recording saves what's there.
export function setRecordingAvailable(on) {
  available = on;
  btn.hidden = !on;
  if (on) loadLibrary().catch(() => {}); // a failure is reported on click
  else stop();
}

// The video's size: the canvas in real screen pixels (sharp on Retina),
// scaled down if H.264 can't take it. Both sides must be even.
function videoSize(canvas) {
  const scale = Math.min(
    1,
    MAX_SIDE / Math.max(canvas.width, canvas.height),
    Math.sqrt(MAX_PIXELS / (canvas.width * canvas.height)),
  );
  const even = (n) => Math.max(2, Math.floor((n * scale) / 2) * 2);
  return { scale, width: even(canvas.width), height: even(canvas.height) };
}

async function start(source) {
  const run = { stopped: false, ready: false, lastIndex: -1, queued: 0, error: null };
  rec = run;
  setTimer(0);
  setButton('recording', 'Stop');

  try {
    const { Output, Mp4OutputFormat, BufferTarget, CanvasSource, canEncodeVideo } =
      await loadLibrary();
    const { scale, width, height } = videoSize(source);
    const bitrate = Math.round(Math.min(40e6, Math.max(6e6, width * height * FPS * 0.1)));
    if (!(await canEncodeVideo('avc', { width, height, bitrate }))) {
      rec = null;
      showNotice('Not supported');
      return;
    }
    run.scale = scale;
    run.canvas = document.createElement('canvas');
    run.canvas.width = width;
    run.canvas.height = height;
    run.ctx = run.canvas.getContext('2d', { alpha: false });
    run.output = new Output({
      format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
      target: new BufferTarget(),
    });
    run.video = new CanvasSource(run.canvas, { codec: 'avc', bitrate });
    run.output.addVideoTrack(run.video, { frameRate: FPS });
    await run.output.start();
    run.ready = true;
    if (run.stopped) await finish(run); // stopped before the first frame
  } catch (err) {
    fail(run, err);
  }
}

// Called on every drawn frame of Step 2.
export function captureFrame(source) {
  const run = rec;
  if (!run?.ready || run.stopped) return;

  // Real time on a 1/60 s grid, so the video plays at the speed seen on
  // screen even if the computer couldn't keep up and frames are missing.
  const now = performance.now();
  run.startTime ??= now;
  const slot = ((now - run.startTime) / 1000) * FPS;
  setTimer(Math.min(slot / FPS, MAX_SECONDS));
  if (slot >= MAX_SECONDS * FPS - 0.5) { stop(); return; }
  const index = Math.max(run.lastIndex + 1, Math.round(slot));
  if (index - slot > 1.5) return;      // ahead of the clock
  if (run.queued >= MAX_QUEUE) return; // the encoder is behind

  // The background goes first: the video keeps its size, so if the window
  // was made larger or smaller meanwhile, the rest stays solid.
  const { ctx, canvas, scale } = run;
  ctx.fillStyle = state.bgColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, source.width * scale, source.height * scale);

  run.lastIndex = index;
  run.queued++;
  run.video.add(index / FPS, 1 / FPS)
    .then(() => { run.queued--; }, (err) => fail(run, err));
}

function stop() {
  const run = rec;
  if (!run || run.stopped) return;
  run.stopped = true;
  setButton('saving', 'Saving…');
  if (run.ready) finish(run).catch((err) => fail(run, err));
}

async function finish(run) {
  if (run.lastIndex < 0) { // nothing was filmed
    await run.output.cancel();
    rec = null;
    setIdle();
    return;
  }
  const shown = new Promise((resolve) => setTimeout(resolve, MIN_SAVING_MS));
  await run.output.finalize();
  await shown;
  if (run.error) return;
  download(new Blob([run.output.target.buffer], { type: 'video/mp4' }));
  rec = null;
  setIdle();
}

function fail(run, err) {
  if (run.error) return; // already reported
  run.error = err;
  run.stopped = true;
  console.error('Video recording failed:', err);
  run.output?.cancel().catch(() => {});
  if (rec === run) rec = null;
  showNotice('Recording failed');
}

function download(blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'pattern.mp4';
  a.click();
  // Not at once: the browser may still be reading a large file.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// getCanvas: returns the canvas to film.
export function initRecording(getCanvas) {
  btn.addEventListener('click', () => {
    if (rec) stop();
    else if (available) start(getCanvas());
  });
  // p5 listens on the window: without this, pressing the button would count
  // as a push of the letters under it (and as an undo step).
  btn.addEventListener('mousedown', (e) => e.stopPropagation());
  // Browsers don't draw hidden tabs, so there is nothing to film there.
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); });
}
