/* Problems that block generating, each pointing at what to fix: {msg, at: tree item, q: question index}. */
import { blank, num, fmtClock } from './util.js';

export function problems(P) {
  const out = [], add = (msg, at, q = null) => out.push({msg, at, q});
  if (!P.rounds.length) add('Добавете поне един кръг.', 'add-round');
  P.rounds.forEach((r, i) => {
    const where = `Кръг ${i + 1}`, at = `r:${i}`;
    if (blank(r.name)) add(`${where}: липсва име на кръга.`, at);
    if (!r.questions.length) add(`${where}: няма въпроси.`, at);
    r.questions.forEach((q, j) => {
      const w = `${where}, въпрос ${j + 1}`;
      const need = (key, label) => blank(q[key]) && add(`${w}: липсва ${label}.`, at, j);
      if (r.type === 'tf' || r.type === 'choice' || r.type === 'open') need('text', 'текст на въпроса');
      if (r.type === 'tf' && q.answer !== true && q.answer !== false) add(`${w}: изберете „Вярно“ или „Грешно“.`, at, j);
      if (r.type === 'choice') {
        if (q.options.some(blank)) add(`${w}: попълнете и четирите отговора.`, at, j);
        if (![0, 1, 2, 3].includes(q.correct)) add(`${w}: изберете верния отговор.`, at, j);
      }
      if (r.type === 'images') {
        need('title', 'заглавие');
        if (!q.images[0]) add(`${w}: липсва лявото изображение.`, at, j);
        if (!q.images[1]) add(`${w}: липсва дясното изображение.`, at, j);
      }
      if (r.type === 'media') {
        if (!q.file) add(`${w}: липсва аудио или видео файл.`, at, j);
        else {
          const s = num(q.start) ?? 0, e = num(q.end), d = num(q.duration);
          if (e === null || e <= s) add(`${w}: краят на откъса трябва да е след началото.`, at, j);
          else if (d && e > d + 0.05) add(`${w}: краят е след края на файла (${fmtClock(d)}).`, at, j);
        }
        need('prompt', 'подкана (напр. „Познай песента“)');
      }
      if (r.type === 'open' || r.type === 'images' || r.type === 'media') need('answer', 'отговор');
    });
  });
  const f = P.final;
  if (f.enabled) {
    if (blank(f.text) && blank(f.question)) add('Финал: липсва въпрос.', 'final');
    if (blank(f.answer)) add('Финал: липсва отговор.', 'final');
  }
  const tb = P.tiebreak;
  if (tb.enabled) {
    if (!tb.questions.length) add('Резервни въпроси: добавете поне един въпрос или ги изключете.', 'tiebreak');
    tb.questions.forEach((q, j) => (blank(q.text) || blank(q.answer)) &&
      add(`Резервен въпрос ${j + 1}: попълнете въпроса и отговора.`, 'tiebreak', j));
  }
  return out;
}

// Fill in anything an older or hand-edited project may lack, so the editor can rely on it.
export function normalize(p) {
  p.rounds = Array.isArray(p.rounds) ? p.rounds : [];
  for (const r of p.rounds) {
    r.questions = Array.isArray(r.questions) ? r.questions : [];
    if (r.type === 'choice') for (const q of r.questions) q.options = [0, 1, 2, 3].map(k => (q.options || [])[k] ?? '');
    if (r.type === 'images') for (const q of r.questions) q.images = [0, 1].map(k => (q.images || [])[k] ?? null);
  }
  p.tagline = [0, 1].map(k => (p.tagline || [])[k] ?? '');
  p.rules = p.rules || [];
  p.jokers = p.jokers || [];
  p.fonts = Object.assign({regular:null, bold:null}, p.fonts);
  p.final = Object.assign({enabled:false, name:'Финално предизвикателство', head:'Черната кутия', accent:'#F18C73',
    points:5, time:180, text:'', question:'', answer:''}, p.final);
  p.tiebreak = Object.assign({enabled:false, title:'Бонус въпрос при равен резултат', sub:'Печели най-близкият числов отговор.',
    meta:'Числов отговор', time:30, accent:'#F6BD60', questions:[]}, p.tiebreak);
  return p;
}

export function blankProject(name) {
  return normalize({
    version:1, created:Date.now().toString(36), name, brand:'КУИЗ', accent:'#65D9B7', tagline:['', ''], footer:name,
    rulesTitle:'Правила на играта',
    rules:['Отбори от 4 ученици.', 'Без телефони и подсказване между отборите.',
      'Записвайте отговорите по номера на въпроса.', 'При равенство: бонус въпрос с числов отговор.'],
    jokersTitle:'Жокери', jokers:[],
    endText:'Предайте листовете с отговорите.',
    thanksText:'Благодарим\nза участието!', thanksSub:name,
    rounds:[],
  });
}

// Every file a project points at (sources/...).
export function usedFiles(P) {
  const out = new Set();
  for (const r of P.rounds) for (const q of r.questions) {
    if (r.type === 'media' && q.file) out.add(q.file);
    if (r.type === 'images') q.images.forEach(f => f && out.add(f));
  }
  if (P.fonts.regular) out.add(P.fonts.regular);
  if (P.fonts.bold) out.add(P.fonts.bold);
  return out;
}
