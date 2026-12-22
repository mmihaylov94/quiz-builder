/* Projects and their files, kept in the browser (IndexedDB) on this computer.
   projects: {id, name, modified, data}          data = the project (content only)
   files:    {key: id/path, project, path, blob}  path = "sources/<name>", as in project data
   cache:    {key, project, blob}                 prepared clips, so a rebuild doesn't cut them again */
import { slugify, safeName, extOf } from './util.js';

let dbp = null;
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

function db() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('quiz-builder', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('projects', {keyPath:'id'});
      d.createObjectStore('files', {keyPath:'key'}).createIndex('project', 'project');
      d.createObjectStore('cache', {keyPath:'key'}).createIndex('project', 'project');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => { dbp = null; rej(new Error('Браузърът не позволява да се пазят данни (IndexedDB). В режим „инкогнито“ ли сте?')); };
    r.onblocked = () => rej(new Error('Генераторът е отворен в друг раздел с по-стара версия. Затворете другите раздели.'));
  });
}

async function run(stores, mode, fn) {
  const t = (await db()).transaction(stores, mode);
  const done = new Promise((res, rej) => {
    t.oncomplete = res;
    t.onabort = t.onerror = () => rej(quota(t.error));
  });
  const out = await fn(...[].concat(stores).map(s => t.objectStore(s)));
  await done;
  return out;
}
const quota = e => e && e.name === 'QuotaExceededError'
  ? new Error('В браузъра няма достатъчно място. Изтрийте стари проекти или освободете място на диска.') : e;

/* ---------- projects ---------- */
export async function listProjects() {
  const all = await run('projects', 'readonly', s => req(s.getAll()));
  return all.map(({id, name, modified}) => ({id, name, modified})).sort((a, b) => b.modified - a.modified);
}
export async function getProject(id) {
  const p = await run('projects', 'readonly', s => req(s.get(id)));
  if (!p) throw new Error('Няма такъв проект.');
  return p.data;
}
export const saveProject = (id, data) =>
  run('projects', 'readwrite', s => req(s.put({id, name:data.name || id, modified:Date.now(), data})));

export async function createProject(name, data) {
  const ids = new Set((await listProjects()).map(p => p.id));
  const base = slugify(name);
  let id = base, n = 2;
  while (ids.has(id)) id = `${base}-${n++}`;
  await saveProject(id, data);
  return id;
}

export async function deleteProject(id) {
  await run(['projects', 'files', 'cache'], 'readwrite', async (p, f, c) => {
    p.delete(id);
    for (const s of [f, c]) {
      const keys = await req(s.index('project').getAllKeys(id));
      keys.forEach(k => s.delete(k));
    }
  });
}

/* ---------- files ---------- */
export const listFiles = id => run('files', 'readonly', s => req(s.index('project').getAll(id)));
export const getFile = (id, path) => run('files', 'readonly', s => req(s.get(`${id}/${path}`)));

// Store a file under sources/, with a unique name ("песен (2).mp3"). Returns its record.
export async function addFile(id, name, blob) {
  const taken = new Set((await listFiles(id)).map(f => f.path));
  const clean = safeName(name), ext = extOf(clean), stem = ext ? clean.slice(0, -ext.length) : clean;
  let path = `sources/${clean}`, n = 2;
  while (taken.has(path)) path = `sources/${stem} (${n++})${ext}`;
  return putFile(id, path, blob);
}
export async function putFile(id, path, blob) {
  const rec = {key:`${id}/${path}`, project:id, path, blob, size:blob.size, type:blob.type, added:Date.now()};
  await run('files', 'readwrite', s => req(s.put(rec)));
  return rec;
}
export const deleteFile = (id, path) => run('files', 'readwrite', s => req(s.delete(`${id}/${path}`)));

/* ---------- prepared clips ---------- */
export const getCache = key => run('cache', 'readonly', s => req(s.get(key))).then(r => r && r.blob);
export const putCache = (key, project, blob) => run('cache', 'readwrite', s => req(s.put({key, project, blob})));
// Remove the project's prepared clips that are not in keep (old cut points, replaced files).
export const pruneCache = (id, keep) => run('cache', 'readwrite', async s => {
  const keys = await req(s.index('project').getAllKeys(id));
  keys.filter(k => !keep.has(k)).forEach(k => s.delete(k));
});

/* ---------- space ---------- */
export async function space() {
  const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate().catch(() => null) : null;
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted().catch(() => false) : false;
  return {used:est ? est.usage : null, quota:est ? est.quota : null, persisted};
}
// Ask the browser not to clear our data when the disk gets full (Chrome decides by itself, Firefox asks).
export const keep = () => navigator.storage && navigator.storage.persist ? navigator.storage.persist().catch(() => false) : false;
