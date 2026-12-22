/* Generating the quiz, in the browser:
   - cut every clip (cached, so a rebuild only cuts what changed) and prepare the pictures;
   - a single-file quiz: quiz.html with the clips, pictures and font inside (double-click and it plays);
   - a single-file scoreboard;
   - on request, the same as a folder in a .zip (quiz.html + assets/), like the hand-made quiz. */
import { problems, normalize, usedFiles } from './check.js';
import * as store from './store.js';
import * as engine from './engine.js';
import { makeZip, readZip } from './zip.js';
import { extOf, safeName } from './util.js';

const CACHE_VERSION = 'clip-v2';   // change when the clip settings change, so old clips are cut again

export class BuildError extends Error {
  constructor(problems) {
    super(problems.join('\n'));
    this.problems = problems;
  }
}

/* The finished clip of a media question: from the cache, or cut now and kept for next time.
   rec = the source file's record from the store. Also used by the editor to listen to a clip
   of a file the browser can't play itself. */
export const clipKey = (id, q, rec) =>
  [id, q.file, rec.size, rec.added, Number(q.start) || 0, Number(q.end), q.kind, CACHE_VERSION].join('|');

export async function prepareClip(id, q, rec, onProgress) {
  const start = Number(q.start) || 0, end = Number(q.end), key = clipKey(id, q, rec);
  let clip = await store.getCache(key);
  if (!clip) {
    clip = await engine.cutClip(rec.blob, extOf(q.file), start, end, q.kind, onProgress);
    await store.putCache(key, id, clip);
  }
  return clip;
}

// A file of the site itself (the templates, the default font), fetched once.
const siteFiles = {};
function siteFile(path, as = 'text') {
  if (!siteFiles[path]) {
    siteFiles[path] = fetch(new URL(`../${path}`, import.meta.url)).then(r => {
      if (r.status === 401) throw new Error('Входът в сайта е изтекъл: презаредете страницата и влезте отново.');
      if (!r.ok) throw new Error(`Липсва ${path} (${r.status}).`);
      return as === 'blob' ? r.blob() : r.text();
    }).catch(e => { delete siteFiles[path]; throw e; });
  }
  return siteFiles[path];
}
const template = name => siteFile(`template/${name}`);

/* The quiz's font when the project has none of its own: Rubik, a free font with Cyrillic (SIL Open Font
   License, site/fonts/OFL.txt). One variable file has every weight. Its licence goes with it: in the
   font file's own metadata, and as OFL.txt next to it in the folder version. */
const DEFAULT_FONT_FILE = 'Rubik-VariableFont_wght.ttf';
export const defaultFont = {url:new URL(`../fonts/${DEFAULT_FONT_FILE}`, import.meta.url).href, weight:'300 900'};

const dataURL = blob => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(r.result);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(blob);
});

// Replace each placeholder with text or with a list of Blob parts (big data stays out of one huge string).
function fillTemplate(text, values) {
  let parts = [text];
  for (const [mark, value] of Object.entries(values)) {
    parts = parts.flatMap(p => {
      if (typeof p !== 'string' || !p.includes(mark)) return [p];
      const i = p.indexOf(mark);
      return [p.slice(0, i), ...[].concat(value), p.slice(i + mark.length)];
    });
  }
  return new Blob(parts, {type:'text/html'});
}
const json = data => JSON.stringify(data).replace(/</g, '\\u003c'); // no "</script>" inside the data
const TYPES = {'.mp3':'audio/mpeg', '.mp4':'video/mp4', '.jpg':'image/jpeg', '.png':'image/png', '.webp':'image/webp', '.gif':'image/gif', '.bmp':'image/bmp'};
const typeOf = name => TYPES[extOf(name)] || 'application/octet-stream';

const FONT_FORMAT = {'.ttf':'truetype', '.otf':'opentype', '.woff':'woff', '.woff2':'woff2'};
const fontCss = list => list.length ? list.map(f =>
  `@font-face{font-family:"QuizFont";src:url(${f.url}) format("${FONT_FORMAT[f.ext] || 'truetype'}");font-weight:${f.weight};font-display:block}`)
  .join('\n') + '\n:root{--font-main:"QuizFont"}' : '';

/**
 * id, P: the project. onStep(text, fraction 0..1). signal: AbortSignal (Stop button).
 * Returns {name, quiz: Blob, board: Blob, folder(): Promise<Blob>, size}.
 */
export async function buildQuiz(id, P, {onStep = () => {}, signal} = {}) {
  const list = problems(P);
  if (list.length) throw new BuildError(list.map(p => p.msg));
  const files = new Map((await store.listFiles(id)).map(f => [f.path, f]));
  const missing = [];
  const need = (rel, where) => { if (rel && !files.has(rel)) missing.push(`${where}: файлът „${rel.split('/').pop()}“ липсва в проекта. Качете го отново.`); };
  P.rounds.forEach((r, i) => r.questions.forEach((q, j) => {
    if (r.type === 'media') need(q.file, `Кръг ${i + 1}, въпрос ${j + 1}`);
    if (r.type === 'images') q.images.forEach(f => need(f, `Кръг ${i + 1}, въпрос ${j + 1}`));
  }));
  need(P.fonts.regular, 'Шрифт');
  if (missing.length) throw new BuildError(missing);

  const data = JSON.parse(JSON.stringify(P));
  data.slug = P.created ? `${id}-${P.created}` : id; // the scoreboard keeps its scores under this name
  const assets = new Map();   // path inside the quiz -> Blob
  const keep = new Set();     // the clips this quiz uses: older ones are removed from the cache afterwards

  // Work list, with weights for the progress bar: cutting video takes far longer than anything else.
  const jobs = [];
  data.rounds.forEach((r, i) => r.questions.forEach((q, j) => {
    if (r.type === 'media') jobs.push({kind:'media', r, q, i, j, weight:q.kind === 'video' ? 10 : 1});
    if (r.type === 'images') jobs.push({kind:'image', r, q, i, j, weight:0.2});
  }));
  const total = jobs.reduce((a, b) => a + b.weight, 0) + 1;
  let done = 0;
  const step = (text, part = 0, w = 0) => onStep(text, Math.min(1, (done + part * w) / total));

  for (const job of jobs) {
    if (signal && signal.aborted) throw new DOMException('Спряно.', 'AbortError');
    const {q, i, j} = job, where = `кръг ${i + 1}, въпрос ${j + 1}`;
    if (job.kind === 'media') {
      step(`Изрязване: ${where}`);
      let clip;
      keep.add(clipKey(id, q, files.get(q.file)));
      try {
        clip = await prepareClip(id, q, files.get(q.file),
          f => step(`Изрязване: ${where} – ${Math.round(f * 100)}%`, f, job.weight));
      } catch (e) {
        if (signal && signal.aborted) throw new DOMException('Спряно.', 'AbortError');
        throw new BuildError([`Кръг ${i + 1}, въпрос ${j + 1}: ${e.message}`]);
      }
      const name = `assets/media/r${i + 1}-q${j + 1}${q.kind === 'video' ? '.mp4' : '.mp3'}`;
      assets.set(name, clip);
      q.src = name;
      for (const k of ['file', 'duration', 'playable']) delete q[k];
    } else {
      step(`Изображения: ${where}`);
      q.imgs = [];
      for (let k = 0; k < 2; k++) {
        const rec = files.get(q.images[k]);
        const pic = await engine.prepareImage(rec.blob);
        const ext = pic === rec.blob ? (extOf(q.images[k]) === '.jpeg' ? '.jpg' : extOf(q.images[k])) : (pic.type === 'image/png' ? '.png' : '.jpg');
        const name = `assets/img/r${i + 1}-q${j + 1}-${k + 1}${ext}`;
        assets.set(name, pic);
        q.imgs.push(name);
      }
      delete q.images;
    }
    done += job.weight;
  }
  delete data.fonts;
  await store.pruneCache(id, keep).catch(() => {});

  step('Сглобяване на куиза');
  let fontFiles;
  if (P.fonts.regular) {
    const own = [{weight:400, rec:files.get(P.fonts.regular)}];
    if (P.fonts.bold && files.has(P.fonts.bold)) own.push({weight:700, rec:files.get(P.fonts.bold)});
    fontFiles = own.map(f => ({weight:f.weight, blob:f.rec.blob, ext:extOf(f.rec.path),
      file:`QuizFont-${f.weight === 700 ? 'Bold' : 'Regular'}${extOf(f.rec.path)}`}));
  } else {
    fontFiles = [{weight:defaultFont.weight, blob:await siteFile(`fonts/${DEFAULT_FONT_FILE}`, 'blob'), ext:'.ttf', file:DEFAULT_FONT_FILE}];
  }
  const embeddedFonts = await Promise.all(fontFiles.map(async f => ({...f, url:await dataURL(f.blob)})));

  const [quizTpl, boardTpl] = await Promise.all([template('quiz.html'), template('quiz_scoreboard.html')]);

  // Single file: every asset as a base64 block (base64 can't contain "</script").
  const assetParts = [];
  for (const [name, blob] of assets) {
    const url = await dataURL(blob), comma = url.indexOf(',');
    assetParts.push(`<script type="text/plain" data-asset="${name}" data-type="${blob.type || typeOf(name)}">`,
      url.slice(comma + 1), '</script>\n');
  }
  const quiz = fillTemplate(quizTpl, {'/*FONTS*/':fontCss(embeddedFonts), '/*QUIZ_DATA*/':json(data), '<!--QUIZ_ASSETS-->':assetParts});
  const board = fillTemplate(boardTpl, {'/*FONTS*/':fontCss(embeddedFonts), '/*QUIZ_DATA*/':json(data)});

  // Folder version: plain files next to quiz.html.
  const folder = async () => {
    const linked = fontFiles.map(f => ({...f, url:`assets/fonts/${f.file}`}));
    const root = safeName(P.name || id);
    const entries = [
      {name:`${root}/quiz.html`, data:fillTemplate(quizTpl, {'/*FONTS*/':fontCss(linked), '/*QUIZ_DATA*/':json(data), '<!--QUIZ_ASSETS-->':''})},
      {name:`${root}/quiz_scoreboard.html`, data:fillTemplate(boardTpl, {'/*FONTS*/':fontCss(linked), '/*QUIZ_DATA*/':json(data)})},
      ...[...assets].map(([name, blob]) => ({name:`${root}/${name}`, data:blob})),
      ...fontFiles.map(f => ({name:`${root}/assets/fonts/${f.file}`, data:f.blob})),
    ];
    if (!P.fonts.regular) entries.push({name:`${root}/assets/fonts/OFL.txt`, data:await siteFile('fonts/OFL.txt', 'blob')});
    return makeZip(entries);
  };

  onStep('Готово', 1);
  return {name:P.name || id, quiz, board, folder, size:quiz.size};
}

/* ---------- project files (to move a project to another computer or keep a copy) ---------- */

// A project file (.zip with project.json and sources/) becomes a new project. Returns its id.
export async function importProject(file, onStep = () => {}) {
  const entries = await readZip(file);
  const pj = entries.find(e => !e.dir && /(^|\/)project\.json$/.test(e.name) && e.name.split('/').length <= 2);
  if (!pj) throw new Error('В архива няма project.json – това не е файл на проект от генератора.');
  const root = pj.name.slice(0, -'project.json'.length);
  let P;
  try { P = normalize(JSON.parse(await (await pj.blob()).text())); }
  catch (e) { throw new Error('Файлът project.json е повреден.'); }
  if (!Array.isArray(P.rounds)) throw new Error('Файлът project.json не е от генератора на куизове.');
  const wanted = usedFiles(P);
  const sources = entries.filter(e => !e.dir && wanted.has(e.name.slice(root.length)));
  const id = await store.createProject(P.name || file.name.replace(/\.zip$/i, ''), P);
  try {
    let n = 0;
    for (const e of sources) {
      onStep(`Файлове: ${++n} от ${sources.length}`, n / sources.length);
      await store.putFile(id, e.name.slice(root.length), await e.blob());
    }
  } catch (e) {
    await store.deleteProject(id).catch(() => {});
    throw e;
  }
  const missing = [...wanted].filter(f => !sources.some(e => e.name.slice(root.length) === f));
  return {id, missing};
}

export async function exportProject(id, P) {
  const used = usedFiles(P);
  const files = (await store.listFiles(id)).filter(f => used.has(f.path));
  return makeZip([
    {name:'project.json', data:JSON.stringify(P, null, 1)},
    ...files.map(f => ({name:f.path, data:f.blob})),
  ]);
}
