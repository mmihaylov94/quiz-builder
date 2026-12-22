/* Quiz generator editor. The project (P) holds content only: settings, rounds, questions, files.
   The slides themselves come from buildSlides() in the player template, which the preview runs,
   so the structure (start slide, questions, end slide, answers) can't be broken from here.
   Everything stays in this browser: projects and files in IndexedDB, clips cut by ffmpeg.wasm. */
import { $, h, fill, num, blank, plural, fmtClock, parseClock, fmtSec, fmtSize, clipLen, timeOf, toast,
  AUDIO_EXT, VIDEO_EXT, IMAGE_EXT, FONT_EXT, extOf, fileName, safeName, download } from './util.js';
import * as store from './store.js';
import * as engine from './engine.js';
import { problems as findProblems, normalize, blankProject, usedFiles } from './check.js';
import { buildQuiz, BuildError, prepareClip, exportProject, importProject, defaultFont } from './build.js';

/* ------------------------------------------------------------------ constants */
const TYPES = {
  tf:     {label:'Вярно или грешно', name:'Вярно или грешно', points:1, time:20,
           hint:'Твърдения, на които отборите отговарят с „Вярно“ или „Грешно“.'},
  choice: {label:'Избор от 4 отговора', name:'Избери правилния отговор', points:1, time:30,
           hint:'Въпрос с четири възможни отговора – А, Б, В и Г.'},
  open:   {label:'Свободен отговор', name:'Свободни отговори', points:2, time:40,
           hint:'Въпрос, на който отборите сами пишат отговора.'},
  images: {label:'Две изображения', name:'Две изображения – една асоциация', points:1, time:30,
           hint:'Две картинки – отборите търсят какво ги свързва.'},
  media:  {label:'Аудио и видео', name:'Аудио-видео предизвикателство', points:2, extra:10,
           hint:'Откъс от песен, запис или видео. Вие избирате от коя до коя секунда.'},
};
const PALETTE = ['#65D9B7', '#F6BD60', '#7DB5FF', '#AFA4FF', '#EB91C3', '#F18C73'];
const LETTERS = 'АБВГ';
const TEMPLATE = 'template/quiz.html?preview';

const blankQuestion = type => ({
  tf: {text:'', answer:null},
  choice: {text:'', options:['', '', '', ''], correct:null, note:''},
  open: {text:'', answer:''},
  images: {title:'', images:[null, null], answer:''},
  media: {file:null, start:0, end:null, kind:null, duration:null, head:'', prompt:'', sub:'', answer:''},
}[type]);

/* ------------------------------------------------------------------ state */
let id = null, P = null;
let sel = 'settings';   // tree item: settings, rules, jokers, r:<i>, final, tiebreak, thanks
let pkey = 'title';     // the slide shown in the preview
let selQ = null;        // selected question card (index) in the current form
let picking = false;    // round type picker open
const urls = new Map(); // file path in the project -> blob: URL, for the editor and the preview

const srcURL = rel => rel ? urls.get(rel) || null : null;

async function loadFiles() {
  for (const u of urls.values()) URL.revokeObjectURL(u);
  urls.clear();
  const used = usedFiles(P);
  for (const f of await store.listFiles(id)) {
    if (used.has(f.path)) urls.set(f.path, URL.createObjectURL(f.blob));
    else await store.deleteFile(id, f.path).catch(() => {}); // replaced or removed earlier
  }
}

// Keep a file the user picked in the project (the browser's storage), and return its path.
async function addSource(file) {
  const rec = await store.addFile(id, file.name, file);
  const stored = await store.getFile(id, rec.path); // the browser's own copy, not the file on disk
  urls.set(rec.path, URL.createObjectURL(stored.blob));
  return rec.path;
}

// Messages while the audio/video tool is downloaded the first time (about 12–35 MB).
function engineNote(show) {
  if (engine.isLoaded()) return () => {};
  return engine.onLoadProgress(f => show(`Зареждане на инструмента за аудио и видео… ${Math.round(f * 100)}% (само първия път)`));
}

/* ------------------------------------------------------------------ saving */
let saveT = 0, dirty = false, saving = Promise.resolve();
function setStatus(text, err = false) {
  const s = $('#save-status');
  s.textContent = text;
  s.classList.toggle('err', err);
}
function scheduleSave() {
  dirty = true;
  setStatus('Записване…');
  clearTimeout(saveT);
  saveT = setTimeout(save, 500);
}
function save() {
  clearTimeout(saveT);
  if (!dirty || !id) return saving;
  dirty = false;
  const data = JSON.parse(JSON.stringify(P)), at = id;
  saving = saving.then(() => store.saveProject(at, data))
    .then(() => { if (!dirty) setStatus('Всичко е запазено'); })
    .catch(e => { dirty = true; setStatus('Не е запазено: ' + e.message, true); });
  return saving;
}
addEventListener('beforeunload', e => {
  if (dirty) save();
  if (dirty || building) {
    e.preventDefault();
    e.returnValue = '';
  }
});
addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') save(); });

// Every edit: save, refresh the preview, the tree (names, problem marks) and the problems list.
function changed({tree = true} = {}) {
  scheduleSave();
  schedulePreview();
  if (tree) renderTree();
  renderProblems();
  if (result && !result.stale) { result.stale = true; showResult(); }
}

/* A second tab with the same project would overwrite this one's changes: say so. */
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('quiz-builder') : null;
if (channel) channel.onmessage = e => {
  const m = e.data || {};
  if (m.id !== id || !id) return;
  if (m.type === 'open') channel.postMessage({type:'here', id});
  if (m.type === 'open' || m.type === 'here') $('#twice').hidden = false;
};

/* ------------------------------------------------------------------ validation */
const problems = () => findProblems(P);

function renderProblems() {
  const list = problems(), box = $('#problems');
  fill(box,
    h('h3', null, list.length ? `За оправяне: ${list.length}` : h('span', {class:'ok'}, '✓ Куизът е готов за генериране')),
    list.length ? h('ul', null, list.slice(0, 60).map(p => h('li', {onclick:() => jumpTo(p)}, p.msg))) : null,
    list.length > 60 ? h('p', {class:'hint'}, `… и още ${list.length - 60}`) : null);
  return list;
}

function jumpTo(p) {
  if (p.at === 'add-round') {
    sel = 'settings';
    picking = true;
    renderTree();
    $('#tree .add-round')?.scrollIntoView({block:'center'});
    return;
  }
  select(p.at, p.q);
  const card = p.q !== null && document.querySelector(`.qcard[data-q="${p.q}"]`);
  const target = card || $('#form');
  target.scrollIntoView({block:'start', behavior:'smooth'});
  if (card) {
    card.classList.remove('flash');
    void card.offsetWidth;
    card.classList.add('flash');
    const empty = [...card.querySelectorAll('input[type=text],textarea')].find(x => blank(x.value));
    if (empty) setTimeout(() => empty.focus({preventScroll:true}), 300);
  }
}

/* ------------------------------------------------------------------ preview
   The real player (template) in an iframe. On a change a new frame is loaded behind the current one
   and swapped in once it has drawn, so typing doesn't make the preview flicker. */
const pv = {frame:null, next:null, timer:0};

function previewData() {
  const d = JSON.parse(JSON.stringify(P));
  d.slug = id;
  d.rounds.forEach(r => r.questions.forEach(q => {
    if (r.type === 'media' && q.file && q.playable !== false) Object.assign(q, {src:srcURL(q.file), from:num(q.start) || 0, to:num(q.end) || 0});
    if (r.type === 'images') q.imgs = q.images.map(srcURL);
  }));
  return d;
}
// The project's own font, or the default one (as in the generated quiz: a bold file alone is not used).
const previewFonts = () => P.fonts.regular
  ? [[P.fonts.regular, 400], [P.fonts.bold, 700]].filter(([f]) => f && urls.has(f)).map(([f, weight]) => ({url:urls.get(f), weight}))
  : [defaultFont];

function schedulePreview(now = false) {
  clearTimeout(pv.timer);
  pv.timer = setTimeout(loadPreview, now ? 0 : 400);
}
function loadPreview() {
  if (pv.next) pv.next.remove();
  pv.next = h('iframe', {class:'loading', src:TEMPLATE, title:'Преглед на слайда', tabindex:'0'});
  $('#pv-box').append(pv.next);
}
function showInPreview(key) {
  pkey = key;
  if (pv.frame) pv.frame.contentWindow.postMessage({type:'quiz-show', key}, location.origin);
  renderTree();
}
addEventListener('message', e => {
  if (e.origin !== location.origin || !e.data) return;
  const frame = [pv.frame, pv.next].find(f => f && f.contentWindow === e.source);
  if (!frame) return;
  if (e.data.type === 'quiz-preview-ready') {
    frame.contentWindow.postMessage({type:'quiz-preview', quiz:previewData(), key:pkey, fonts:previewFonts()}, location.origin);
  } else if (e.data.type === 'quiz-preview-pos') {
    $('#pv-pos').textContent = `слайд ${e.data.index + 1} от ${e.data.total}`;
    if (frame === pv.next) {
      setTimeout(() => {          // let the new frame fit its text before it's shown
        if (frame !== pv.next) return;
        if (pv.frame) pv.frame.remove();
        pv.frame = frame;
        pv.next = null;
        frame.classList.remove('loading');
        if (e.data.key !== pkey) frame.contentWindow.postMessage({type:'quiz-show', key:pkey}, location.origin);
      }, 150);
    } else {
      pkey = e.data.key;          // moved inside the preview (arrows): follow it in the tree
      renderTree();
    }
  }
});
$('#pv-prev').onclick = () => pv.frame && pv.frame.contentWindow.postMessage({type:'quiz-go', delta:-1}, location.origin);
$('#pv-next').onclick = () => pv.frame && pv.frame.contentWindow.postMessage({type:'quiz-go', delta:1}, location.origin);

/* ------------------------------------------------------------------ tree */
function defaultKey(item) {
  if (item.startsWith('r:')) return `r${item.slice(2)}-intro`;
  return {settings:'title', rules:'rules', jokers:'jokers', final:'final-q', tiebreak:'tb-intro', thanks:'thanks'}[item] || 'title';
}

function select(item, q = null, key = null) {
  const same = item === sel;
  sel = item;
  selQ = q;
  picking = false;
  if (!same) renderForm(); else markCard();
  let k = key;
  if (!k && q !== null && item.startsWith('r:')) k = `r${item.slice(2)}-q${q}`;
  if (!k && q !== null && item === 'tiebreak') k = `tb-q${q}`;
  showInPreview(k || defaultKey(item));
  if (!same) $('#form').scrollTop = 0;
}

function renderTree() {
  const tree = $('#tree');
  const bad = new Set(problems().map(p => p.at));
  const item = (key, label, {swatch, extra, acts, cls = ''} = {}) =>
    h('div', {class:`t-item ${cls}${sel === key ? ' sel' : ''}`, onclick:() => select(key)},
      swatch ? h('span', {class:'sw', style:`background:${swatch}`}) : null,
      extra, h('span', {class:'nm', title:label}, label),
      bad.has(key) ? h('span', {class:'bad', title:'Има неща за оправяне'}, '!') : null,
      acts ? h('span', {class:'acts', onclick:e => e.stopPropagation()}, acts) : null);
  const subs = (list, off = false) => h('div', {class:'t-sub' + (off ? ' off' : '')},
    list.map(([label, key, target, match]) => h('div', {class:pkey === key || (match && match.test(pkey)) ? 'on' : '', title:'Задължителен слайд – добавя се автоматично',
      onclick:() => select(target, null, key)}, label)));

  const nodes = [
    h('div', {class:'t-group'}, 'Начало'),
    item('settings', 'Начален слайд и настройки', {swatch:P.accent}),
    item('rules', P.rules.length ? 'Правила' : 'Правила (няма слайд)'),
    item('jokers', P.jokers.length ? 'Жокери' : 'Жокери (няма слайд)'),
    h('div', {class:'t-group'}, 'Кръгове'),
  ];
  P.rounds.forEach((r, i) => {
    const key = `r:${i}`;
    nodes.push(item(key, r.name || 'Кръг без име', {cls:'t-round', swatch:r.accent,
      extra:h('span', {class:'num'}, String(i + 1)),
      acts:[
        h('button', {class:'icon-btn', title:'Нагоре', disabled:i === 0, onclick:() => moveRound(i, -1)}, '↑'),
        h('button', {class:'icon-btn', title:'Надолу', disabled:i === P.rounds.length - 1, onclick:() => moveRound(i, 1)}, '↓'),
        h('button', {class:'icon-btn del', title:'Изтрий кръга', onclick:() => deleteRound(i)}, '✕')]}));
    nodes.push(subs([
      ['Начален слайд', `r${i}-intro`, key],
      [`Въпроси (${r.questions.length})`, `r${i}-q0`, key, new RegExp(`^r${i}-q\\d+$`)],
      ['Край на кръга', `r${i}-end`, key],
      ['Отговори', `r${i}-answers`, key]]));
  });
  nodes.push(h('button', {class:'add-round', onclick:() => { picking = !picking; renderTree(); }}, picking ? 'Отказ' : '+ Добави кръг'));
  if (picking) nodes.push(h('div', {class:'type-pick'}, Object.entries(TYPES).map(([t, d]) =>
    h('button', {onclick:() => addRound(t)}, h('b', null, d.label), h('small', null, d.hint)))));

  const toggle = (obj, label) => h('input', {type:'checkbox', checked:obj.enabled, title:label,
    onclick:e => e.stopPropagation(), onchange:e => { obj.enabled = e.target.checked; changed(); if (sel === (obj === P.final ? 'final' : 'tiebreak')) renderForm(); }});
  nodes.push(h('div', {class:'t-group'}, 'Финал и край'));
  nodes.push(item('final', P.final.name || 'Финал', {swatch:P.final.enabled ? P.final.accent : null, extra:toggle(P.final, 'Включи финала')}));
  if (P.final.enabled) nodes.push(subs([['Начален слайд', 'final-intro', 'final'], ['Въпрос', 'final-q', 'final'], ['Отговор', 'final-answer', 'final']]));
  nodes.push(item('tiebreak', 'Резервни въпроси', {swatch:P.tiebreak.enabled ? P.tiebreak.accent : null, extra:toggle(P.tiebreak, 'Включи резервните въпроси')}));
  if (P.tiebreak.enabled) nodes.push(subs([['Начален слайд', 'tb-intro', 'tiebreak'],
    ...P.tiebreak.questions.flatMap((q, j) => [[`Бонус ${j + 1}`, `tb-q${j}`, 'tiebreak'], [`Отговор ${j + 1}`, `tb-a${j}`, 'tiebreak']])]));
  nodes.push(item('thanks', 'Благодарим (последен слайд)'));
  fill(tree, nodes);
}

function addRound(type) {
  const d = TYPES[type];
  const r = {type, name:d.name, accent:PALETTE[P.rounds.length % PALETTE.length], points:d.points,
    time:d.time ?? null, questions:[blankQuestion(type)]};
  if (type === 'media') { r.extra = d.extra; delete r.time; }
  P.rounds.push(r);
  picking = false;
  changed();
  select(`r:${P.rounds.length - 1}`);
}
function moveRound(i, d) {
  const j = i + d;
  if (j < 0 || j >= P.rounds.length) return;
  [P.rounds[i], P.rounds[j]] = [P.rounds[j], P.rounds[i]];
  if (sel === `r:${i}`) sel = `r:${j}`;
  else if (sel === `r:${j}`) sel = `r:${i}`;
  changed();
  renderForm();
  showInPreview(sel.startsWith('r:') ? defaultKey(sel) : pkey);
}
function deleteRound(i) {
  const r = P.rounds[i];
  if (!confirm(`Да се изтрие ли кръг ${i + 1} „${r.name}“ с всичките му въпроси (${r.questions.length})?`)) return;
  P.rounds.splice(i, 1);
  changed();
  sel = 'x';
  select(P.rounds.length ? `r:${Math.min(i, P.rounds.length - 1)}` : 'settings');
}

/* ------------------------------------------------------------------ form fields */
const field = (label, control, hint) => h('label', {class:'field'}, h('span', {class:'lbl'}, label), control, hint ? h('small', {class:'hint'}, hint) : null);

function text(obj, key, {placeholder = '', rows = 0, maxlength = 600, after} = {}) {
  const tag = rows ? 'textarea' : 'input';
  return h(tag, {type:rows ? null : 'text', rows:rows || null, value:obj[key] ?? '', placeholder, maxlength,
    oninput:e => { obj[key] = e.target.value; changed(); after && after(); }});
}
// Number box for a value with a default: empty = the default.
function number(obj, key, {placeholder = '', min = 0, max = 3600, step = 1, after} = {}) {
  return h('input', {type:'number', value:obj[key] ?? '', placeholder, min, max, step,
    oninput:e => { obj[key] = e.target.value === '' ? null : Number(e.target.value); changed(); after && after(); }});
}
function color(obj, key) {
  return h('input', {type:'color', value:obj[key] || '#65D9B7', oninput:e => { obj[key] = e.target.value; changed(); }});
}
// A list (rules, jokers) edited as lines of text.
function lines(obj, key, placeholder) {
  return h('textarea', {rows:6, value:(obj[key] || []).join('\n'), placeholder,
    oninput:e => { obj[key] = e.target.value.split('\n').map(s => s.trim()).filter(Boolean); changed(); }});
}

function renderForm() {
  const f = $('#form');
  let content;
  if (sel === 'settings') content = settingsForm();
  else if (sel === 'rules') content = listForm('rules', 'rulesTitle', 'Правила', 'Правила на играта', 'Отбори от 4 ученици.\nБез телефони…');
  else if (sel === 'jokers') content = listForm('jokers', 'jokersTitle', 'Жокери', 'Жокери', 'Помощ от класа.\nПомощ от учител.');
  else if (sel.startsWith('r:')) content = roundForm(+sel.slice(2));
  else if (sel === 'final') content = finalForm();
  else if (sel === 'tiebreak') content = tiebreakForm();
  else content = thanksForm();
  fill(f, content);
  markCard();
}

function settingsForm() {
  return [
    h('div', {class:'f-head'}, h('h2', null, 'Начален слайд и настройки')),
    h('p', {class:'f-intro'}, 'Броят на кръговете, въпросите и точките на началния слайд се изчисляват автоматично.'),
    field('Име на куиза', text(P, 'name', {placeholder:'напр. Куиз за 10 клас', maxlength:120,
      after:() => { $('#crumbs b').textContent = P.name || id; }}), 'Показва се в заглавието на прозореца и на таблото за резултати.'),
    h('div', {class:'grid'},
      field('Голям надпис на началния слайд', text(P, 'brand', {maxlength:40})),
      field('Основен цвят', color(P, 'accent'))),
    field('Подзаглавие – ред 1', text(P.tagline, 0, {placeholder:'напр. Знаеш ли, или само си мислиш, че знаеш?'})),
    field('Подзаглавие – ред 2', text(P.tagline, 1, {placeholder:'по желание'})),
    field('Надпис долу на всеки слайд', text(P, 'footer', {placeholder:'напр. 10 клас  •  Отборен куиз', maxlength:120})),
    field('Текст на слайда „Край на кръга“', text(P, 'endText', {maxlength:200}),
      'Показва се след последния въпрос на всеки кръг, докато се събират листовете – преди отговорите.'),
    h('h3', {class:'sec'}, 'Шрифт'),
    h('p', {class:'hint'}, 'Ако не изберете шрифт, куизът е с Rubik – свободен шрифт с кирилица, който се вгражда в куиза ',
      'и изглежда еднакво на всеки компютър. Свой шрифт също се вгражда, затова изберете само такъв, който може ',
      'да се разпространява свободно – напр. шрифтовете с кирилица от Google Fonts.'),
    h('div', {class:'grid fonts'}, fontSlot('regular', 'Обикновен'), fontSlot('bold', 'Удебелен (по желание)')),
  ];
}

function fontSlot(key, label) {
  const slot = h('div', {class:'field'}, h('span', {class:'lbl'}, label));
  const redraw = () => slot.replaceWith(fontSlot(key, label));
  const pick = async (file, zone) => {
    if (!FONT_EXT.has(extOf(file.name))) return toast('Изберете файл на шрифт (.ttf, .otf, .woff или .woff2).', true, 4000);
    zone.replaceChildren('Проверка…');
    const test = URL.createObjectURL(file);
    try { await new FontFace('QuizFontTest', `url(${test})`).load(); }
    catch (e) { URL.revokeObjectURL(test); toast('Файлът не е шрифт или е повреден.', true, 4000); return redraw(); }
    URL.revokeObjectURL(test);
    try {
      P.fonts[key] = await addSource(file);
      if (key === 'bold' && !P.fonts.regular) toast('Добавете и обикновения шрифт – без него удебеленият не се използва.', false, 5000);
      changed();
    } catch (e) { toast(e.message, true, 5000); }
    redraw();
  };
  if (P.fonts[key]) {
    slot.append(h('div', {class:'font-file'}, h('b', {title:fileName(P.fonts[key])}, fileName(P.fonts[key])),
      h('button', {class:'link', onclick:e => { e.preventDefault(); P.fonts[key] = null; changed(); redraw(); }}, 'премахни')));
  } else slot.append(dropZone('Кликнете или пуснете файл на шрифт тук', '.ttf,.otf,.woff,.woff2', pick));
  return slot;
}

function listForm(key, titleKey, heading, defTitle, placeholder) {
  return [
    h('div', {class:'f-head'}, h('h2', null, heading)),
    h('p', {class:'f-intro'}, 'По един ред за всяка точка. Оставете празно, ако не искате такъв слайд.'),
    field('Заглавие на слайда', text(P, titleKey, {placeholder:defTitle, maxlength:80})),
    h('div', {class:'list-ed'}, field('Точки (по една на ред)', lines(P, key, placeholder))),
  ];
}

function thanksForm() {
  return [
    h('div', {class:'f-head'}, h('h2', null, 'Последен слайд')),
    h('p', {class:'f-intro'}, 'Показва се накрая, след финала и резервните въпроси.'),
    field('Текст', text(P, 'thanksText', {rows:2, maxlength:120}), 'Нов ред = нов ред на слайда.'),
    field('Долен надпис', text(P, 'thanksSub', {maxlength:120})),
  ];
}

function structure(r) {
  const n = r.questions.length;
  return h('div', {class:'structure'}, 'Слайдове на кръга:',
    h('span', null, 'Начален слайд'), '→', h('span', {class:'q'}, n === 1 ? '1 въпрос' : `${n} въпроса`),
    '→', h('span', null, 'Край на кръга'), '→', h('span', null, 'Отговори'));
}

function roundForm(i) {
  const r = P.rounds[i], d = TYPES[r.type];
  const timing = r.type === 'media'
    ? field('Секунди след откъса', number(r, 'extra', {placeholder:'10', max:600, after:rerenderTimes}),
        'Таймерът = дължината на откъса + тези секунди.')
    : field('Време за въпрос (сек.)', number(r, 'time', {placeholder:'30', min:1, after:rerenderTimes}));
  return [
    h('div', {class:'f-head'}, h('h2', null, `Кръг ${i + 1}`), h('span', {class:'badge', title:d.hint}, d.label)),
    h('p', {class:'f-intro'}, d.hint),
    h('div', {class:'grid'},
      field('Име на кръга', text(r, 'name', {maxlength:80})),
      field('Цвят', color(r, 'accent'))),
    h('div', {class:'grid'},
      field('Точки за верен отговор', number(r, 'points', {placeholder:'1', max:100, step:0.5})),
      timing),
    structure(r),
    h('div', {id:'qlist'}, r.questions.map((q, j) => questionCard(r, i, q, j))),
    h('button', {class:'add-q', onclick:() => {
      r.questions.push(blankQuestion(r.type));
      changed();
      renderForm();
      const j = r.questions.length - 1;
      select(sel, j);
      document.querySelector(`.qcard[data-q="${j}"]`)?.scrollIntoView({block:'center', behavior:'smooth'});
      document.querySelector(`.qcard[data-q="${j}"] textarea, .qcard[data-q="${j}"] input[type=text]`)?.focus({preventScroll:true});
    }}, '+ Добави въпрос'),
  ];
  function rerenderTimes() { // defaults shown in the cards follow the round's settings
    document.querySelectorAll('.qcard').forEach(c => {
      const j = +c.dataset.q, t = c.querySelector('.q-time'), p = c.querySelector('.q-points');
      if (t) t.placeholder = `${timeOf(r, {...r.questions[j], time:null})} (по подразбиране)`;
      if (p) p.placeholder = `${num(r.points) ?? 0} (по подразбиране)`;
      const tl = c.querySelector('.timer-len');
      if (tl) tl.textContent = timerText(r, r.questions[j]);
    });
  }
}

const timerText = (r, q) => `Таймер: ${fmtSec(timeOf(r, q))}` + (num(q.time) === null && r.type === 'media' && q.file
  ? ` (откъс ${fmtSec(Math.round(clipLen(q) * 10) / 10)} + ${num(r.extra) ?? 10} сек.)` : '');

function markCard() {
  document.querySelectorAll('.qcard').forEach(c => c.classList.toggle('sel', +c.dataset.q === selQ));
}

function questionCard(r, i, q, j) {
  const list = r.questions, n = list.length;
  const move = d => {
    const k = j + d;
    if (k < 0 || k >= n) return;
    [list[j], list[k]] = [list[k], list[j]];
    changed();
    renderForm();
    select(sel, k);
  };
  const del = () => {
    if (!confirm(`Да се изтрие ли въпрос ${j + 1}?`)) return;
    list.splice(j, 1);
    changed();
    renderForm();
    showInPreview(`r${i}-intro`);
  };
  const card = h('div', {class:'qcard', 'data-q':j,
    onfocusin:() => { if (selQ !== j) { selQ = j; markCard(); showInPreview(`r${i}-q${j}`); } },
    onclick:() => { if (selQ !== j) { selQ = j; markCard(); showInPreview(`r${i}-q${j}`); } }},
    h('div', {class:'q-top'}, h('b', null, `Въпрос ${j + 1}`),
      h('button', {class:'icon-btn', title:'Нагоре', disabled:j === 0, onclick:() => move(-1)}, '↑'),
      h('button', {class:'icon-btn', title:'Надолу', disabled:j === n - 1, onclick:() => move(1)}, '↓'),
      h('button', {class:'icon-btn del', title:'Изтрий въпроса', onclick:del}, '✕')),
    BODY[r.type](r, q, j, i),
    h('details', {class:'more', open:num(q.points) !== null || num(q.time) !== null || null},
      h('summary', null, 'Точки и време само за този въпрос'),
      h('div', {class:'grid'},
        field('Точки', h('input', {type:'number', class:'q-points', min:0, max:100, step:0.5, value:q.points ?? '',
          placeholder:`${num(r.points) ?? 0} (по подразбиране)`,
          oninput:e => { q.points = e.target.value === '' ? null : Number(e.target.value); changed(); }})),
        field('Време (сек.)', h('input', {type:'number', class:'q-time', min:1, max:3600, value:q.time ?? '',
          placeholder:`${timeOf(r, {...q, time:null})} (по подразбиране)`,
          oninput:e => { q.time = e.target.value === '' ? null : Number(e.target.value); changed();
            card.querySelector('.timer-len') && (card.querySelector('.timer-len').textContent = timerText(r, q)); }})))));
  return card;
}

/* ------------------------------------------------------------------ question bodies per round type */
const BODY = {
  tf: (r, q, j) => [
    field('Твърдение', text(q, 'text', {rows:2, placeholder:'напр. Октоподът има три сърца.'})),
    h('div', {class:'field'}, h('span', {class:'lbl'}, 'Верен отговор'),
      h('div', {class:'radios'}, [[true, 'Вярно'], [false, 'Грешно']].map(([v, label]) =>
        h('label', null, h('input', {type:'radio', name:`tf-${j}`, checked:q.answer === v,
          onchange:() => { q.answer = v; changed(); }}), label)))),
  ],
  choice: (r, q, j) => [
    field('Въпрос', text(q, 'text', {rows:2})),
    h('div', {class:'field'}, h('span', {class:'lbl'}, 'Отговори – отбележете верния'),
      q.options.map((o, k) => h('div', {class:'opt'},
        h('input', {type:'radio', name:`ch-${j}`, checked:q.correct === k, title:'Верен отговор',
          onchange:() => { q.correct = k; changed(); }}),
        h('span', {class:'let'}, LETTERS[k] + ')'),
        text(q.options, k, {maxlength:200})))),
    field('Допълнение към верния отговор (по желание)', text(q, 'note', {maxlength:200, placeholder:'напр. (1903 г.)'}),
      'Показва се след верния отговор на слайда „Отговори“.'),
  ],
  open: (r, q) => [
    field('Въпрос', text(q, 'text', {rows:3}), 'Нов ред в текста = нов абзац на слайда.'),
    field('Отговор', text(q, 'answer', {maxlength:200})),
  ],
  images: (r, q) => [
    field('Заглавие', text(q, 'title', {placeholder:'напр. Познай историческата личност', maxlength:160})),
    h('div', {class:'imgs'}, [0, 1].map(k => imageSlot(q, k, k ? 'Дясно изображение' : 'Ляво изображение'))),
    field('Отговор', text(q, 'answer', {maxlength:200})),
  ],
  media: (r, q, j) => [
    mediaEditor(r, q, j),
    field('Заглавие горе', text(q, 'head', {placeholder:r.name, maxlength:80}),
      'Празно = името на кръга. Напр. „Музикално предизвикателство“.'),
    field('Подкана', text(q, 'prompt', {placeholder:'напр. Познай изпълнителя и песента', maxlength:120})),
    field('Пояснение (по желание)', text(q, 'sub', {placeholder:'напр. Чуйте откъс.', maxlength:160})),
    field('Отговор', text(q, 'answer', {maxlength:200})),
    h('p', {class:'hint timer-len'}, timerText(r, q)),
  ],
};

// A click-or-drop area for choosing a file. accept: e.g. "image/*".
function dropZone(label, accept, onFile) {
  const input = h('input', {type:'file', accept, hidden:true, onchange:e => e.target.files[0] && onFile(e.target.files[0], zone)});
  const zone = h('div', {class:'drop', tabindex:'0', role:'button',
    onclick:e => { e.preventDefault(); input.click(); },
    onkeydown:e => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), input.click()),
    ondragover:e => { e.preventDefault(); zone.classList.add('over'); },
    ondragleave:() => zone.classList.remove('over'),
    ondrop:e => { e.preventDefault(); zone.classList.remove('over'); e.dataTransfer.files[0] && onFile(e.dataTransfer.files[0], zone); }},
    label, input);
  return zone;
}
// Shows what is happening inside a drop zone (or any box); returns a function to update it.
function busy(zone, first) {
  const msg = h('div', null, first), bar = h('i');
  zone.replaceChildren(msg, h('div', {class:'bar'}, bar));
  zone.classList.add('busy');
  return (text, f) => {
    if (text) msg.textContent = text;
    bar.style.width = f === undefined ? '' : Math.round(f * 100) + '%';
    bar.classList.toggle('indef', f === undefined);
  };
}

function imageSlot(q, k, label) {
  const slot = h('div', {class:'img-slot'}, h('span', {class:'lbl'}, label));
  const pick = async (file, zone) => {
    if (!/^image\//.test(file.type) && !IMAGE_EXT.has(extOf(file.name))) return toast('Изберете изображение (JPG, PNG, WEBP, GIF).', true);
    busy(zone, 'Запазване…');
    try {
      try { (await createImageBitmap(file)).close(); }
      catch (e) { throw new Error('Този вид изображение не се поддържа от браузъра. Запазете го като JPG или PNG.'); }
      q.images[k] = await addSource(file);
      changed();
    } catch (e) { toast(e.message, true, 5000); }
    slot.replaceWith(imageSlot(q, k, label));
  };
  slot.append(dropZone(q.images[k] ? h('img', {src:srcURL(q.images[k]), alt:''}) : 'Кликнете или пуснете изображение тук', 'image/*', pick));
  if (q.images[k]) slot.append(h('small', {class:'hint'}, fileName(q.images[k]), ' · ',
    h('button', {class:'link', onclick:() => { q.images[k] = null; changed(); slot.replaceWith(imageSlot(q, k, label)); }}, 'премахни')));
  return slot;
}

/* The clip editor: add a file, listen, set start and end (typed, or taken from the player), play only the clip.
   A file the browser can't play itself (WMA, AVI…) has no player: the clip is cut first and then played. */
function mediaEditor(r, q, j) {
  const box = h('div', {class:'media-ed'});
  const redraw = () => { const nb = mediaEditor(r, q, j); box.replaceWith(nb); return nb; };
  const pick = async (file, zone) => {
    const ext = extOf(file.name);
    if (!AUDIO_EXT.has(ext) && !VIDEO_EXT.has(ext) && !/^(audio|video)\//.test(file.type))
      return toast('Изберете аудио или видео файл (MP3, M4A, WAV, MP4, MOV…).', true, 5000);
    const show = busy(zone, 'Проверка на файла…');
    const off = engineNote(t => show(t));
    try {
      let info;
      try { info = await engine.probe(file, ext); }
      catch (e) { throw new Error(e.message.startsWith('Инструментът') ? e.message : 'Файлът не може да се прочете.'); }
      if (!info) throw new Error('Файлът не е аудио или видео, или е повреден.');
      show('Запазване…');
      const d = Math.floor(info.duration * 10) / 10;
      Object.assign(q, {file:await addSource(file), kind:info.kind, duration:d, playable:info.playable});
      if (!(num(q.end) > (num(q.start) || 0)) || num(q.end) > d) { q.start = 0; q.end = Math.min(d, 20); }
      q.start = Math.round(num(q.start) * 10) / 10;
      q.end = Math.floor(q.end * 10) / 10;
      changed();
    } catch (e) { toast(e.message, true, 7000); }
    finally { off(); }
    redraw();
    box.closest('.qcard')?.querySelector('.timer-len')?.replaceChildren(timerText(r, q));
  };
  if (!q.file) {
    box.append(dropZone(h('div', null, h('b', null, 'Добавете аудио или видео файл'), h('br'),
      h('small', null, 'MP3, M4A, WAV, MP4, MOV… Кликнете или пуснете файла тук.')), 'audio/*,video/*,.m4a,.mkv,.wma,.wmv,.avi', pick));
    return box;
  }
  const url = srcURL(q.file), dur = num(q.duration) || 0, canPlay = q.playable !== false && url;
  let player = null;
  if (canPlay) player = q.kind === 'video'
    ? h('video', {src:url, controls:true, preload:'metadata', playsinline:true})
    : h('audio', {src:url, controls:true, preload:'metadata'});
  const seg = h('div', {class:'seg'}), head = h('div', {class:'head'});
  const track = h('div', {class:'track' + (player ? '' : ' still'), title:player ? 'Кликнете, за да прескочите до това място' : '',
    onclick:e => { if (!player) return; const b = track.getBoundingClientRect(); player.currentTime = (e.clientX - b.left) / b.width * (dur || player.duration || 0); }},
    seg, player ? head : null);
  const len = h('span', {class:'len'});
  const paint = () => {
    const d = dur || (player && player.duration) || 1, s = num(q.start) || 0, e = num(q.end) ?? s;
    seg.style.left = (s / d * 100) + '%';
    seg.style.width = (Math.max(0, e - s) / d * 100) + '%';
    if (player) head.style.left = (player.currentTime / d * 100) + '%';
    len.textContent = clipLen(q) > 0 ? `Дължина на откъса: ${fmtSec(Math.round(clipLen(q) * 10) / 10)}` : '';
    const tl = box.closest('.qcard')?.querySelector('.timer-len');
    if (tl) tl.textContent = timerText(r, q);
  };
  if (player) {
    player.addEventListener('timeupdate', paint);
    player.addEventListener('loadedmetadata', paint);
  }

  const timeBox = key => {
    const inp = h('input', {type:'text', value:fmtClock(num(q[key]) ?? null), placeholder:'м:сс.с', inputmode:'decimal',
      oninput:e => {
        const v = parseClock(e.target.value);
        e.target.classList.toggle('invalid', v === null || (dur && v > dur + 0.05));
        if (v !== null) { q[key] = v; changed(); paint(); }
      },
      onchange:e => { if (parseClock(e.target.value) !== null) e.target.value = fmtClock(q[key]); }});
    const take = player && h('button', {class:'btn small', onclick:() => {
      q[key] = Math.round(player.currentTime * 10) / 10;
      inp.value = fmtClock(q[key]);
      inp.classList.remove('invalid');
      changed();
      paint();
    }}, 'Вземи от плейъра');
    return [inp, take || h('span')];
  };

  // Play only start..end; a rAF loop stops it at the end more precisely than timeupdate.
  let raf = 0;
  const playClip = () => {
    const s = num(q.start) || 0, e = num(q.end);
    player.currentTime = s;
    player.play().catch(err => toast('Не може да се пусне: ' + err.message, true));
    cancelAnimationFrame(raf);
    const watch = () => {
      if (e !== null && player.currentTime >= e) { player.pause(); return; }
      if (!player.paused) raf = requestAnimationFrame(watch);
    };
    raf = requestAnimationFrame(watch);
  };
  if (player) player.addEventListener('pause', () => cancelAnimationFrame(raf));

  // No player: cut the clip (as the generator will) and play the result.
  const cutBox = h('div', {class:'cut-result'});
  const listen = async () => {
    if (!(clipLen(q) > 0)) return toast('Краят на откъса трябва да е след началото.', true);
    const show = busy(cutBox, 'Изрязване…');
    const off = engineNote(t => show(t));
    try {
      const rec = await store.getFile(id, q.file);
      if (!rec) throw new Error('Файлът липсва в проекта. Добавете го отново.');
      const clip = await prepareClip(id, q, rec, f => show(`Изрязване… ${Math.round(f * 100)}%`, f));
      const u = URL.createObjectURL(clip);
      const el = q.kind === 'video' ? h('video', {src:u, controls:true, autoplay:true, playsinline:true}) : h('audio', {src:u, controls:true, autoplay:true});
      cutBox.classList.remove('busy');
      cutBox.replaceChildren(el);
    } catch (e) {
      cutBox.classList.remove('busy');
      cutBox.replaceChildren();
      toast(e.message, true, 7000);
    } finally { off(); }
  };

  const replace = h('input', {type:'file', accept:'audio/*,video/*,.m4a,.mkv,.wma,.wmv,.avi', hidden:true,
    onchange:e => e.target.files[0] && pick(e.target.files[0], box)});
  fill(box,
    h('div', {class:'file'}, h('span', null, q.kind === 'video' ? '🎬' : '🎵'),
      h('b', {title:fileName(q.file)}, fileName(q.file)),
      h('span', {class:'hint', style:'margin:0'}, dur ? `${fmtClock(dur)} общо` : ''),
      h('button', {class:'btn small', onclick:() => replace.click()}, 'Смени файла'), replace),
    player || h('p', {class:'warn-box small'}, 'Браузърът не може да пусне този файл директно. ',
      'Напишете началото и края и натиснете „Изрежи и чуй“ – откъсът ще бъде изрязан и пуснат.'),
    track,
    h('div', {class:'track-lbl'}, h('span', null, '0:00'), h('span', null, dur ? fmtClock(dur) : '')),
    h('div', {class:'cut'},
      h('span', {class:'lbl'}, 'Начало'), ...timeBox('start'),
      h('span', {class:'lbl'}, 'Край'), ...timeBox('end')),
    h('div', {class:'cut-actions'},
      player ? [h('button', {class:'btn', onclick:playClip}, '▶ Пусни откъса'),
        h('button', {class:'btn', onclick:() => player.pause()}, '❚❚ Спри')]
        : h('button', {class:'btn', onclick:listen}, '▶ Изрежи и чуй'),
      len),
    player ? null : cutBox,
    h('p', {class:'hint'}, player
      ? 'Пуснете файла, спрете на желаното място и натиснете „Вземи от плейъра“ – или напишете времето (напр. 0:11 или 1:05.5). '
      : 'Напишете времето, напр. 0:11 или 1:05.5. ',
      'При генериране откъсът се изрязва и силата на звука се изравнява.'));
  paint();
  return box;
}

/* ------------------------------------------------------------------ final & tie-breaks */
function finalForm() {
  const f = P.final;
  const on = h('label', {class:'toggle'}, h('input', {type:'checkbox', checked:f.enabled,
    onchange:e => { f.enabled = e.target.checked; changed(); renderForm(); }}), 'Включи финален кръг');
  if (!f.enabled) return [h('div', {class:'f-head'}, h('h2', null, 'Финал')), on,
    h('p', {class:'off-note'}, 'Финалът е един въпрос за повече точки (напр. „Черната кутия“). Слайдовете му са: начален слайд → въпрос → отговор.')];
  return [
    h('div', {class:'f-head'}, h('h2', null, 'Финал')), on,
    h('div', {class:'structure'}, 'Слайдове:', h('span', null, 'Начален слайд'), '→', h('span', {class:'q'}, 'Въпрос'), '→', h('span', null, 'Отговор')),
    h('div', {class:'grid'},
      field('Име на кръга', text(f, 'name', {maxlength:80})),
      field('Цвят', color(f, 'accent'))),
    h('div', {class:'grid'},
      field('Заглавие горе', text(f, 'head', {maxlength:80})),
      field('Точки', number(f, 'points', {placeholder:'5', step:0.5})),
      field('Време (сек.)', number(f, 'time', {placeholder:'180', min:1}))),
    field('Описание / подсказки', text(f, 'text', {rows:4}), 'Показва се над въпроса. Нов ред = нов абзац.'),
    field('Въпрос', text(f, 'question', {placeholder:'напр. Какво има в черната кутия?'})),
    field('Отговор', text(f, 'answer', {maxlength:200})),
  ];
}

function tiebreakForm() {
  const tb = P.tiebreak;
  const on = h('label', {class:'toggle'}, h('input', {type:'checkbox', checked:tb.enabled,
    onchange:e => { tb.enabled = e.target.checked; if (tb.enabled && !tb.questions.length) tb.questions.push({text:'', answer:''});
      changed(); renderForm(); }}), 'Включи резервни въпроси');
  const headEl = [h('div', {class:'f-head'}, h('h2', null, 'Резервни въпроси')), on];
  if (!tb.enabled) return [...headEl, h('p', {class:'off-note'},
    'Използват се само при равен резултат. Не носят точки – печели най-близкият отговор. Всеки въпрос е последван веднага от отговора си.')];
  return [...headEl,
    h('div', {class:'grid'},
      field('Заглавие на началния слайд', text(tb, 'title', {maxlength:100})),
      field('Цвят', color(tb, 'accent'))),
    field('Пояснение', text(tb, 'sub', {maxlength:160})),
    h('div', {class:'grid'},
      field('Надпис до таймера', text(tb, 'meta', {maxlength:60})),
      field('Време (сек.)', number(tb, 'time', {placeholder:'30', min:1}))),
    h('div', null, tb.questions.map((q, j) => {
      const n = tb.questions.length;
      const move = d => { const k = j + d; [tb.questions[j], tb.questions[k]] = [tb.questions[k], tb.questions[j]]; changed(); renderForm(); select('tiebreak', k); };
      return h('div', {class:'qcard', 'data-q':j,
        onfocusin:() => { if (selQ !== j) { selQ = j; markCard(); showInPreview(`tb-q${j}`); } },
        onclick:() => { if (selQ !== j) { selQ = j; markCard(); showInPreview(`tb-q${j}`); } }},
        h('div', {class:'q-top'}, h('b', null, `Бонус въпрос ${j + 1}`),
          h('button', {class:'icon-btn', title:'Нагоре', disabled:j === 0, onclick:() => move(-1)}, '↑'),
          h('button', {class:'icon-btn', title:'Надолу', disabled:j === n - 1, onclick:() => move(1)}, '↓'),
          h('button', {class:'icon-btn del', title:'Изтрий', onclick:() => {
            if (!confirm(`Да се изтрие ли бонус въпрос ${j + 1}?`)) return;
            tb.questions.splice(j, 1); changed(); renderForm(); showInPreview('tb-intro'); }}, '✕')),
        field('Въпрос', text(q, 'text', {rows:2})),
        field('Отговор', text(q, 'answer', {maxlength:120, placeholder:'напр. 378 км'})));
    })),
    h('button', {class:'add-q', onclick:() => { tb.questions.push({text:'', answer:''}); changed(); renderForm(); select('tiebreak', tb.questions.length - 1); }}, '+ Добави бонус въпрос'),
  ];
}

/* ------------------------------------------------------------------ build */
let building = null;  // AbortController while generating
let result = null;    // the last generated quiz: {quiz, board, folder(), name, size, urls, stale}

function bar(cls, ...kids) {
  const b = $('#build-bar');
  b.hidden = false;
  b.className = cls;
  fill(b, kids);
}
const closeBtn = () => h('button', {class:'icon-btn', title:'Затвори', onclick:() => $('#build-bar').hidden = true}, '✕');

async function build() {
  if (building) return;
  const list = renderProblems();
  if (list.length) {
    toast(`Има ${plural(list.length, 'нещо', 'неща')} за оправяне – вижте списъка вдясно.`, true, 4000);
    const box = $('#problems');
    box.classList.remove('flash'); void box.offsetWidth; box.classList.add('flash');
    box.scrollIntoView({behavior:'smooth'});
    return;
  }
  await save();
  if (dirty) return toast('Проектът не е запазен – генерирането е спряно.', true);
  const ctl = building = new AbortController();
  $('#build').disabled = true;
  const fillEl = h('i'), stepEl = h('span', {class:'step'});
  const stopBtn = h('button', {class:'btn', onclick:() => { ctl.abort(); engine.stop(); }}, 'Спри');
  bar('', h('b', null, 'Генериране…'), h('div', {class:'progress'}, fillEl), stepEl, h('div', {class:'grow'}), stopBtn);
  let lastFrac = 0;
  const onStep = (text, f) => { stepEl.textContent = text; fillEl.style.width = Math.round((lastFrac = f) * 100) + '%'; };
  const off = engine.onLoadProgress(f => onStep(`Зареждане на инструмента за аудио и видео… ${Math.round(f * 100)}% (само първия път)`, lastFrac));
  const at = id, data = JSON.parse(JSON.stringify(P));
  let ok = false;
  try {
    const res = await buildQuiz(at, data, {onStep, signal:ctl.signal});
    if (id !== at) return;
    if (result) result.urls.forEach(URL.revokeObjectURL);
    result = {...res, urls:[URL.createObjectURL(res.quiz), URL.createObjectURL(res.board)], stale:false};
    ok = true;
  } catch (e) {
    if (id !== at) return;
    if (ctl.signal.aborted) bar('', h('b', null, 'Генерирането е спряно.'), h('div', {class:'grow'}), closeBtn());
    else bar('err', h('div', null, h('b', null, 'Куизът не е генериран:'),
      h('ul', null, (e instanceof BuildError ? e.problems : [e.message]).map(p => h('li', null, p)))),
      h('div', {class:'grow'}), closeBtn());
  } finally {
    off();
    building = null;
    $('#build').disabled = false;
  }
  if (ok) showResult();
}
$('#build').onclick = build;

function showResult() {
  if (!result || building) return;
  const name = safeName(result.name);
  const big = result.size > 250e6;
  const zipBtn = h('button', {class:'btn', onclick:async () => {
    zipBtn.disabled = true;
    zipBtn.textContent = 'Подготвяне…';
    try { download(await result.folder(), `${name}.zip`); }
    catch (e) { toast(e.message, true, 5000); }
    zipBtn.disabled = false;
    zipBtn.textContent = 'папка (.zip)';
  }}, 'папка (.zip)');
  bar('ok',
    h('b', null, '✓ Куизът е готов'),
    h('button', {class:'primary', onclick:() => window.open(result.urls[0], '_blank')}, '▶ Пусни куиза'),
    h('button', {class:'btn', onclick:() => window.open(result.urls[1], '_blank')}, 'Табло за резултати'),
    h('span', {class:'sep'}),
    h('span', {class:'lbl'}, 'Изтегли:'),
    h('button', {class:'btn', onclick:() => download(result.quiz, `${name}.html`)}, `куиза (${fmtSize(result.size)})`),
    h('button', {class:'btn', onclick:() => download(result.board, `${name} – табло.html`)}, 'таблото'),
    zipBtn,
    h('div', {class:'grow'}), closeBtn(),
    h('p', {class:'note'}, result.stale
      ? h('span', {class:'stale'}, 'Има промени след генерирането – натиснете „Генерирай куиза“ отново.')
      : [big ? h('span', {class:'stale'}, 'Куизът е много голям за един файл – по-сигурно е да го изтеглите като папка. ') : null,
        'Куизът и таблото са обикновени файлове: отварят се с двоен клик, и без интернет. Можете да ги копирате на флашка или да ги изпратите.']));
}

/* ------------------------------------------------------------------ screens */
async function showHome() {
  id = null;
  P = null;
  $('#editor').hidden = true;
  $('#home').hidden = false;
  $('#build').hidden = true;
  $('#build-bar').hidden = true;
  $('#twice').hidden = true;
  $('#crumbs').replaceChildren();
  setStatus('');
  document.title = 'Генератор на куизове';
  const listEl = $('#project-list');
  try {
    const list = await store.listProjects();
    fill(listEl, list.length ? list.map(p => h('div', {class:'proj', onclick:() => location.hash = p.id},
      h('div', {class:'grow'}, h('b', null, p.name), h('small', null, 'Последна промяна: ' + new Date(p.modified).toLocaleString('bg-BG'))),
      h('span', {class:'acts', onclick:e => e.stopPropagation()},
        h('button', {class:'btn small', title:'Запази целия проект (с файловете) като един файл – за копие или за друг компютър',
          onclick:e => exportOne(p, e.target)}, 'Запази като файл'),
        h('button', {class:'btn small danger', onclick:() => deleteOne(p)}, 'Изтрий')),
      h('span', {class:'btn small'}, 'Отвори'))) : h('p', {class:'hint'}, 'Още няма куизове. Създайте първия вдясно.'));
  } catch (e) { fill(listEl, h('p', {class:'warn-box'}, e.message)); }
  showSpace();
}

async function exportOne(p, btn) {
  btn.disabled = true;
  btn.textContent = 'Подготвяне…';
  try {
    const data = normalize(await store.getProject(p.id));
    download(await exportProject(p.id, data), `${safeName(p.name)} (проект).zip`);
  } catch (e) { toast(e.message, true, 5000); }
  btn.disabled = false;
  btn.textContent = 'Запази като файл';
}

async function deleteOne(p) {
  if (!confirm(`Да се изтрие ли „${p.name}“ с всичките му файлове?\n\nТова не може да се отмени. Ако искате копие, първо натиснете „Запази като файл“.`)) return;
  try {
    await store.deleteProject(p.id);
    toast('Проектът е изтрит.');
  } catch (e) { toast(e.message, true); }
  showHome();
}

async function showSpace() {
  const box = $('#space');
  const s = await store.space().catch(() => null);
  if (!s || s.used === null) return fill(box);
  fill(box, h('p', null, `Заето място: ${fmtSize(s.used)}` + (s.quota ? ` от ${fmtSize(s.quota)} на разположение.` : '.')),
    s.persisted ? h('p', {class:'hint'}, '✓ Браузърът няма да изтрие проектите сам.')
      : h('p', {class:'hint'}, 'Ако дискът се напълни, браузърът може сам да изтрие данни на сайтове. ',
        h('button', {class:'link', onclick:async () => { await store.keep(); showSpace(); }}, 'Помолете го да пази проектите'), '.'));
}

$('#new-form').onsubmit = async e => {
  e.preventDefault();
  const name = $('#new-name').value.trim();
  if (!name) return;
  try {
    const pid = await store.createProject(name, blankProject(name));
    $('#new-name').value = '';
    store.keep();
    location.hash = pid;
  } catch (err) { toast(err.message, true); }
};

$('#import').onchange = async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const label = $('#import-label'), old = label.textContent;
  label.textContent = 'Отваряне…';
  try {
    const {id:pid, missing} = await importProject(file, t => label.textContent = t);
    store.keep();
    if (missing.length) toast(`Някои файлове липсват в архива (${missing.length}) – добавете ги отново.`, true, 7000);
    location.hash = pid;
  } catch (err) { toast(err.message, true, 6000); }
  label.textContent = old;
};

async function openProject(pid) {
  try {
    P = normalize(await store.getProject(pid));
  } catch (e) {
    toast(e.message, true);
    location.hash = '';
    return;
  }
  id = pid;
  sel = 'settings'; selQ = null; pkey = 'title'; picking = false;
  if (result) { result.urls.forEach(URL.revokeObjectURL); result = null; }
  await loadFiles();
  $('#home').hidden = true;
  $('#editor').hidden = false;
  $('#build').hidden = false;
  $('#build-bar').hidden = true;
  $('#twice').hidden = true;
  $('#crumbs').replaceChildren(h('a', {href:'#'}, '← Всички куизове'), h('span', {class:'hint', style:'margin:0'}, '/'), h('b', null, P.name || pid));
  document.title = `${P.name || pid} – Генератор на куизове`;
  setStatus('Всичко е запазено');
  pv.frame?.remove(); pv.next?.remove(); pv.frame = pv.next = null;
  renderTree();
  renderForm();
  renderProblems();
  schedulePreview(true);
  if (channel) channel.postMessage({type:'open', id:pid});
}

async function route() {
  if (building) { building.abort(); engine.stop(); }
  if (dirty) await save();
  const pid = decodeURIComponent(location.hash.slice(1));
  if (pid) openProject(pid); else showHome();
}
addEventListener('hashchange', route);

// The page only gets here in a browser new enough to run it (module scripts).
$('#old-browser')?.remove();
if (!window.indexedDB || typeof WebAssembly !== 'object') {
  $('#env-warn').append(h('div', {class:'warn-box'}, 'Този браузър не поддържа всичко, което генераторът използва. ',
    'Използвайте последната версия на Chrome, Edge, Firefox или Safari (не в режим „инкогнито“).'));
}
route();
