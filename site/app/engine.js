/* Audio and video work in the browser: FFmpeg compiled to WebAssembly (vendor/ffmpeg), run in a worker.
   The files never leave the computer. The engine (about 35 MB) is loaded the first time it is needed. */
import { FFmpeg } from '../vendor/ffmpeg/index.js';
import { AUDIO_EXT, VIDEO_EXT } from './util.js';

const BASE = new URL('../vendor/ffmpeg/', import.meta.url).href;
const WASM_SIZE = 34716119; // ffmpeg-core.wasm, for the download bar when the server sends it compressed
let ff = null, loading = null, logSink = null, progSink = null, mounts = 0, wasmBlobURL = null;
const loadListeners = new Set();

// A crash or terminate() leaves the instance unusable (loaded = false): start a new one next time.
export const isLoaded = () => !!(ff && ff.loaded);

// onLoad(fraction) is told how the first download of the engine goes.
export const onLoadProgress = fn => (loadListeners.add(fn), () => loadListeners.delete(fn));

// Download the wasm ourselves, to show progress (the browser cache keeps it for next time).
async function fetchWasm() {
  if (wasmBlobURL) return wasmBlobURL;
  const r = await fetch(BASE + 'ffmpeg-core.wasm');
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const len = Number(r.headers.get('Content-Length')) || 0;
  const total = r.headers.get('Content-Encoding') || !len ? WASM_SIZE : len;
  let data;
  if (r.body && r.body.getReader) {
    const reader = r.body.getReader(), parts = [];
    let got = 0;
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      loadListeners.forEach(f => f(Math.min(0.99, got / Math.max(total, got))));
    }
    data = new Blob(parts, {type:'application/wasm'});
  } else data = new Blob([await r.arrayBuffer()], {type:'application/wasm'});
  loadListeners.forEach(f => f(1));
  return wasmBlobURL = URL.createObjectURL(data);
}

export async function engine() {
  if (isLoaded()) return ff;
  ff = null;
  loading ||= (async () => {
    const f = new FFmpeg();
    f.on('log', ({message}) => logSink && logSink(message));
    f.on('progress', p => progSink && progSink(p));
    try {
      await f.load({coreURL:BASE + 'ffmpeg-core.js', wasmURL:await fetchWasm()});
    } catch (e) {
      f.terminate();
      throw new Error('Инструментът за аудио и видео не можа да се зареди. Проверете интернет връзката и презаредете страницата. (' + (e.message || e) + ')');
    }
    ff = f;
    return f;
  })().finally(() => { loading = null; });
  return loading;
}

// Stops whatever is running (there is no other way to interrupt FFmpeg without shared memory).
export function stop() {
  if (ff) ff.terminate();
  ff = null;
}

async function exec(args, {duration = 0, onProgress} = {}) {
  const f = await engine();
  const log = [];
  logSink = m => log.push(m);
  progSink = p => {
    // time is in microseconds of output written
    if (onProgress && duration > 0 && p && p.time > 0) onProgress(Math.min(1, p.time / 1e6 / duration));
  };
  try {
    const ret = await f.exec(args);
    return {ret, log:log.join('\n')};
  } finally {
    logSink = progSink = null;
  }
}

// Gives FFmpeg the file without copying it into memory (WORKERFS reads it in place), if possible.
async function withInput(blob, ext, fn) {
  const f = await engine();
  const dir = `/in${++mounts}`, path = `${dir}/input${ext || ''}`;
  await f.createDir(dir);
  let mounted = false;
  try { mounted = await f.mount('WORKERFS', {blobs:[{name:`input${ext || ''}`, data:blob}]}, dir); } catch (e) { mounted = false; }
  if (!mounted) await f.writeFile(path, new Uint8Array(await blob.arrayBuffer()));
  try {
    return await fn(path);
  } finally {
    if (ff === f && f.loaded) { // not stopped or crashed meanwhile
      try { if (mounted) await f.unmount(dir); else await f.deleteFile(path); await f.deleteDir(dir); } catch (e) { /* ignore */ }
    }
  }
}

const lastLines = log => log.split('\n').filter(l => l.trim()).slice(-4).join(' / ');

/* ---------- what is this file ---------- */

// Fast, no engine: what the browser itself can play. null if it can't.
export function probeInBrowser(blob, ext) {
  return new Promise(resolve => {
    const v = document.createElement('video'), url = URL.createObjectURL(blob);
    let done = false;
    const finish = r => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      v.removeAttribute('src');
      v.load();
      URL.revokeObjectURL(url);
      resolve(r);
    };
    const timer = setTimeout(() => finish(null), 20000);
    v.preload = 'metadata';
    v.muted = true;
    v.onloadedmetadata = () => {
      const d = v.duration;
      if (!isFinite(d) || d <= 0) return finish(null);
      finish({duration:d, kind:AUDIO_EXT.has(ext) || !v.videoWidth ? 'audio' : 'video'});
    };
    v.onerror = () => finish(null);
    v.src = url;
  });
}

// Thorough, with the engine: works for formats the browser can't play.
export async function probeWithEngine(blob, ext) {
  return withInput(blob, ext, async input => {
    const f = await engine();
    const out = `/probe${mounts}.json`;
    await f.ffprobe(['-v', 'error', '-show_entries', 'stream=codec_type:stream_disposition=attached_pic:format=duration',
      '-of', 'json', input, '-o', out]);
    let j;
    try { j = JSON.parse(await f.readFile(out, 'utf8')); } catch (e) { return null; }
    finally { try { await f.deleteFile(out); } catch (e) { /* none written */ } }
    const streams = j.streams || [];
    const video = streams.some(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
    const audio = streams.some(s => s.codec_type === 'audio');
    const duration = parseFloat(j.format && j.format.duration);
    if (!(duration > 0) || !(video || audio)) return null;
    return {duration, kind:video ? 'video' : 'audio'};
  });
}

// What a new media file is, and whether the browser can play it as it is.
export async function probe(blob, ext) {
  const quick = await probeInBrowser(blob, ext);
  // A video whose picture the browser can't decode plays as sound only: check it properly.
  if (quick && !(quick.kind === 'audio' && VIDEO_EXT.has(ext))) return {...quick, playable:true};
  const full = await probeWithEngine(blob, ext);
  if (!full) return null;
  return {...full, playable:!!quick && full.kind === quick.kind};
}

/* ---------- making clips ---------- */

// Measured with ffmpeg.wasm (one thread): picture scaling and encoding are the slow parts. "area" scaling and the
// ultrafast preset cut a 10 s clip from 1080p in about 30 s instead of 65 s; the file is about twice as big.
const SCALE = "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=area";
const VIDEO_OUT = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'];

// Two-pass loudness normalisation (EBU R128, -16 LUFS), like the hand-made quiz. Returns the filter,
// null for silence, or false if the clip has no sound at all.
async function loudness(cut) {
  const a = await exec(['-hide_banner', '-nostats', ...cut, '-vn', '-sn', '-dn',
    '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-']);
  if (a.ret !== 0) return false;
  const m = /\{[^{}]*"input_i"[^{}]*\}/.exec(a.log);
  if (!m) return false;
  const j = JSON.parse(m[0]);
  if (!isFinite(+j.input_i) || +j.input_i < -70) return null;
  return `loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${j.input_i}:measured_TP=${j.input_tp}:measured_LRA=${j.input_lra}` +
    `:measured_thresh=${j.input_thresh}:offset=${j.target_offset}:linear=true`;
}

// The clip start..end (seconds): audio -> MP3, video -> MP4 (H.264/AAC, at most 1280x720). Plays everywhere.
export async function cutClip(blob, ext, start, end, kind, onProgress) {
  const len = Math.round((end - start) * 1000) / 1000;
  return withInput(blob, ext, async input => {
    const cut = ['-ss', String(start), '-t', String(len), '-i', input];
    onProgress && onProgress(0);
    const af = await loudness(cut);
    const out = kind === 'video' ? `/clip${mounts}.mp4` : `/clip${mounts}.mp3`;
    const args = ['-hide_banner', '-nostats', ...cut, '-sn', '-dn'];
    if (kind === 'video') {
      args.push('-vf', SCALE, ...VIDEO_OUT);
      if (af === false) args.push('-an');
      else args.push(...(af ? ['-af', af] : []), '-ar', '48000', '-c:a', 'aac', '-b:a', '160k');
    } else {
      if (af === false) throw new Error('Във файла няма звук.');
      args.push('-vn', ...(af ? ['-af', af] : []), '-ar', '44100', '-c:a', 'libmp3lame', '-q:a', '2');
    }
    args.push(out);
    const r = await exec(args, {duration:len, onProgress});
    if (r.ret !== 0) throw new Error('Изрязването не успя: ' + lastLines(r.log));
    const f = await engine();
    const data = await f.readFile(out);
    await f.deleteFile(out);
    return new Blob([data], {type:kind === 'video' ? 'video/mp4' : 'audio/mpeg'});
  });
}

/* ---------- pictures ---------- */

// Pictures wider than 1920 px are scaled down (JPEG; PNG stays PNG). Others are used as they are.
export async function prepareImage(blob) {
  let bmp;
  try { bmp = await createImageBitmap(blob); } catch (e) { return blob; }
  if (bmp.width <= 1920) { bmp.close(); return blob; }
  const w = 1920, hgt = Math.round(bmp.height * w / bmp.width);
  const c = document.createElement('canvas');
  c.width = w;
  c.height = hgt;
  c.getContext('2d').drawImage(bmp, 0, 0, w, hgt);
  bmp.close();
  const png = blob.type === 'image/png';
  return new Promise(res => c.toBlob(b => res(b || blob), png ? 'image/png' : 'image/jpeg', 0.88));
}
