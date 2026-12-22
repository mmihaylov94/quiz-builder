/* Small helpers shared by the editor, the checks and the build. */

export const $ = (s, r = document) => r.querySelector(s);

export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value' || k === 'checked') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
}
// replaceChildren would print null/false as text: drop them (and flatten nested lists) first.
export const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter(k => k !== null && k !== undefined && k !== false));

export const num = v => (v === null || v === undefined || v === '' || isNaN(Number(v))) ? null : Number(v);
export const blank = s => !String(s ?? '').trim();
export const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
export const sum = a => a.reduce((x, y) => x + y, 0);

// Clip times are shown as m:ss.s ("1:05.5"); "65.5", "65,5" and "1:05" are accepted too.
export function fmtClock(s) {
  if (s === null || s === undefined || isNaN(s)) return '';
  const t = Math.round(s * 10) / 10, m = Math.floor(t / 60), r = t - m * 60;
  return `${m}:${r < 10 ? '0' : ''}${r.toFixed(1)}`;
}
export function parseClock(text) {
  const m = String(text).trim().replace(',', '.').match(/^(?:(\d+):)?(\d+(?:\.\d*)?)$/);
  if (!m) return null;
  const v = (m[1] ? Number(m[1]) * 60 : 0) + Number(m[2]);
  return Math.round(v * 10) / 10;
}
export const fmtSec = t => t >= 120 && t % 60 === 0 ? `${t / 60} минути` : `${t} сек.`;
export const fmtSize = b => b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`;

// Same rules as the player template (points and timer defaults).
export const ptsOf = (r, q) => num(q.points) ?? num(r.points) ?? 0;
export const clipLen = q => Math.max(0, (num(q.end) || 0) - (num(q.start) || 0));
export const timeOf = (r, q) => num(q.time) ?? (r.type === 'media' ? Math.ceil(clipLen(q) + (num(r.extra) ?? 10)) : num(r.time) ?? 30);

export function toast(msg, err = false, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'on' + (err ? ' err' : '');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.className = '', ms);
}

export const AUDIO_EXT = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.oga', '.opus', '.aac', '.flac', '.wma']);
export const VIDEO_EXT = new Set(['.mp4', '.m4v', '.mov', '.mkv', '.webm', '.avi', '.wmv', '.mpg', '.mpeg', '.3gp']);
export const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp']);
export const FONT_EXT = new Set(['.ttf', '.otf', '.woff', '.woff2']);
export const extOf = name => (/\.[^./\\]+$/.exec(name || '') || [''])[0].toLowerCase();
export const fileName = rel => rel ? rel.split('/').pop() : '';

const BG = Object.fromEntries([...'абвгдежзийклмнопрстуфхцчшщъьюя'].map((c, i) =>
  [c, 'a b v g d e zh z i y k l m n o p r s t u f h ts ch sh sht a y yu ya'.split(' ')[i]]));
export const slugify = name => [...String(name).toLowerCase()].map(c => BG[c] ?? c).join('')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '') || 'quiz';
// A file name that is safe on every system; keeps Cyrillic and spaces.
export const safeName = name => String(name).split(/[\\/]/).pop().replace(/[<>:"|?*\x00-\x1f]/g, '_')
  .replace(/^[ .]+|[ .]+$/g, '').slice(0, 150) || 'file';

export function download(blob, name) {
  const a = h('a', {href:URL.createObjectURL(blob), download:name, hidden:true});
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 120000);
}
