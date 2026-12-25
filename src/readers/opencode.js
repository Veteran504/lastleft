/** Reads OpenCode's local database. The database also holds sign-in details, so it is opened read-only
 *  and only the tables below may ever be read; SQLite itself refuses everything else where Node supports it. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { plain as strip, sha } from '../util.js';
import { redact } from '../redact.js';

export const app = 'opencode';
export const label = 'OpenCode';
export const TABLES = Object.freeze(['session_v2', 'session_message', 'session_part', 'session', 'message', 'part']);
const TAIL = 16000;
/** Hidden before anything is cut short: half a key no longer looks like one. */
const plain = (s) => redact(strip(s));

let sqlite;
async function driver() {
  if (sqlite !== undefined) return sqlite;
  const emit = process.emitWarning;
  process.emitWarning = (w, ...a) => (/SQLite/.test(String(w?.message ?? w)) ? undefined : emit.call(process, w, ...a));
  try { sqlite = await import('node:sqlite'); } catch { sqlite = null; } finally { process.emitWarning = emit; }
  return sqlite;
}
/** Loads the database driver. Returns false when this Node has none. */
export const ready = async () => Boolean(await driver());

export const home = (env) => path.join(env.XDG_DATA_HOME || path.join(env.LASTLEFT_HOME || os.homedir(), '.local', 'share'), 'opencode');
export const currentId = (env) => env.OPENCODE_SESSION_ID || null;
const databases = (env) => {
  try { return fs.readdirSync(home(env)).filter((f) => /^opencode(?:-[\w.]+)?\.db$/.test(f)).map((f) => path.join(home(env), f)); } catch { return []; }
};

export class Database {
  constructor(file) {
    // Without a WAL file nothing is waiting to be merged, and "immutable" keeps SQLite from creating side files.
    let live = false;
    try { live = fs.statSync(`${file}-wal`).size > 0; } catch { /* no WAL */ }
    // A WAL without its index means a crash. Reading it would make SQLite create a file next to OpenCode's own.
    if (live && !fs.existsSync(`${file}-shm`)) throw new Error('OpenCode did not close it properly; start OpenCode once, then try again');
    this.file = file; this.live = live;
    // While OpenCode is using it, not even the shared index beside the database is written to. Where that can't be done, SQLite reads it its usual way.
    try { this.#open(true); this.rows('session_v2', { id: '' }); } catch (e) { if (!live) { this.close(); throw e; } this.#open(false); }
  }
  #open(quiet) {
    this.close();
    const url = pathToFileURL(this.file), k = sqlite.constants;
    url.searchParams.set(...(this.live ? ['readonly_shm', '1'] : ['immutable', '1']));
    this.quiet = quiet && this.live;
    this.db = new sqlite.DatabaseSync(quiet ? url : this.file, { readOnly: true, timeout: 5000 });
    if (this.db.setAuthorizer && k?.SQLITE_READ !== undefined) {
      this.db.setAuthorizer((action, table) => (action === k.SQLITE_SELECT || action === k.SQLITE_FUNCTION || (action === k.SQLITE_READ && TABLES.includes(table)) ? k.SQLITE_OK : k.SQLITE_DENY));
    }
  }
  /** The only way this file talks to the database: whole rows of one listed table, matched on plain columns. */
  rows(table, where = {}, order = []) {
    if (!TABLES.includes(table)) throw new Error(`lastleft does not read the table "${table}"`);
    const cols = Object.keys(where);
    if (![...cols, ...order].every((c) => /^[a-z_]+$/.test(c))) throw new Error('bad column name');
    const sql = `SELECT * FROM ${table}${cols.length ? ` WHERE ${cols.map((c) => `${c} = ?`).join(' AND ')}` : ''}${order.length ? ` ORDER BY ${order.join(', ')}` : ''}`;
    const get = () => this.db.prepare(sql).all(...cols.map((c) => where[c]));
    try { return get(); } catch (e) {
      if (/no such (?:table|column)/.test(e.message)) return null;
      if (!this.quiet) throw e;
      // OpenCode was just rewriting its log.
      this.#open(false);
      return get();
    }
  }
  close() { this.db?.close(); this.db = null; }
}
const using = (file, fn) => { const db = new Database(file); try { return fn(db); } finally { db.close(); } };
const json = (s) => { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : null; } catch { return null; } };

export function find({ accepts, env, problems = [], since = 0 }) {
  if (!sqlite) { if (databases(env).length) problems.push('OpenCode sessions were not read: this Node version has no built-in SQLite'); return []; }
  const out = [];
  for (const file of databases(env)) {
    try {
      using(file, (db) => {
        let any = false;
        for (const table of ['session_v2', 'session']) {
          for (const r of db.rows(table) ?? []) {
            any = true;
            if (r.parent_id || typeof r.directory !== 'string' || Number(r.time_updated) < since || !accepts(r.directory)) continue;
            out.push({ app, id: r.id, cwd: r.directory, updated: Number(r.time_updated) || 0, file, table });
          }
        }
        if (!any && db.rows('session_v2') === null && db.rows('session') === null) problems.push("OpenCode's database has no session table this version knows; its format may have changed");
      });
    } catch (e) { problems.push(`OpenCode's database could not be read (${e.message})`); }
  }
  const newest = new Map();
  for (const s of out) if (!newest.has(s.id) || newest.get(s.id).updated < s.updated) newest.set(s.id, s);
  return [...newest.values()].sort((a, b) => b.updated - a.updated);
}
export function open(id, env) {
  if (!sqlite || !/^ses_\w+$/.test(id)) return null;
  for (const file of databases(env)) {
    const hit = using(file, (db) => ['session_v2', 'session'].map((table) => { const r = db.rows(table, { id })?.[0]; return r && { app, id, cwd: r.directory, updated: Number(r.time_updated), file, table }; }).find(Boolean));
    if (hit) return hit;
  }
  return null;
}

/** Ids of the messages the user has undone. They stay in the database until the session goes on. */
function undone(db, table, id, messages) {
  const at = json(db.rows(table, { id })?.[0]?.revert)?.messageID, cut = at ? messages.findIndex((m) => m.id === at) : -1;
  return new Set(cut < 0 ? [] : messages.slice(cut).map((m) => m.id));
}
const stamp = (row) => sha(`${row.type ?? ''}\n${row.data}`);
export function read(ref) {
  const s = { app, label, id: ref.id, cwd: ref.cwd, file: ref.file, start: null, end: null, events: [], problems: [] };
  let bad = 0, odd = 0, last = 0;
  const away = new Map();
  using(ref.file, (db) => {
    const v2 = ref.table === 'session_v2';
    let messages = db.rows(v2 ? 'session_message' : 'message', { session_id: ref.id }, v2 ? ['seq'] : ['time_created', 'id']) ?? [];
    const gone = undone(db, ref.table, ref.id, messages).size;
    if (gone) { s.problems.push(`${gone} message${gone > 1 ? 's' : ''} at the end of the OpenCode session had been undone and ${gone > 1 ? 'are' : 'is'} left out`); messages = messages.slice(0, -gone); }
    const parts = db.rows(v2 ? 'session_part' : 'part', { session_id: ref.id }, v2 ? ['ordinal'] : ['id']) ?? [];
    const byMessage = new Map();
    for (const p of parts) { if (!byMessage.has(p.message_id)) byMessage.set(p.message_id, []); byMessage.get(p.message_id).push(p); }
    for (const m of messages) {
      const d = json(m.data);
      if (!d) { bad++; continue; }
      const kind = v2 ? m.type : d.role, at = Number(m.time_created) || d.time?.created || null;
      const mine = (byMessage.get(m.id) ?? []).map((row) => ({ row, p: json(row.data) }));
      bad += mine.filter((x) => !x.p).length;
      const src = (table, row, extra) => ({ app, file: ref.file, table, key: extra, sha: stamp(row) });
      const mSrc = src(v2 ? 'session_message' : 'message', m, { id: m.id });
      const pSrc = (row) => (v2 ? src('session_part', row, { message_id: row.message_id, ordinal: row.ordinal }) : src('part', row, { id: row.id }));
      if (at) { s.start ??= at; if (kind === 'user' || kind === 'assistant') s.end = Math.max(s.end ?? 0, at, d.time?.completed || 0); }
      if (kind === 'user') {
        last = v2 ? m.seq : at;
        const texts = v2 ? [{ t: d.text, src: mSrc }] : mine.filter((x) => x.p?.type === 'text' && !x.p.synthetic && !x.p.ignored).map((x) => ({ t: x.p.text, src: pSrc(x.row) }));
        const t = plain(texts.map((x) => x.t ?? '').join('\n')).trim();
        if (t) s.last = 'request';
        if (t) s.events.push({ type: 'request', text: t, time: at, src: texts[0].src });
        continue;
      }
      if (kind === 'compaction' && typeof d.summary === 'string' && d.summary.trim()) { s.events.push({ type: 'summary', text: plain(d.summary).trim(), time: at, src: mSrc }); continue; }
      // A command in the background reports back in a message of its own.
      if (kind === 'synthetic' && d.metadata?.source === 'shell' && away.has(d.metadata.shellID)) {
        const e = away.get(d.metadata.shellID), out = String(d.text ?? '').replace(/\s*<\/background-result>\s*$/, ''), n = Number(d.metadata.outputLength) || 0;
        away.delete(d.metadata.shellID);
        if (typeof d.metadata.exit === 'number') Object.assign(e, { state: 'done', away: true, exit: d.metadata.exit, why: null, ended: at || e.ended, output: plain(n ? out.slice(-n) : '').slice(-TAIL), src: mSrc });
        continue;
      }
      // A command the user ran there.
      if (kind === 'shell' && typeof d.command === 'string') {
        const out = typeof d.output === 'string' ? d.output : [].concat(d.output?.text ?? d.output?.content ?? []).map((x) => x?.text ?? x).join('\n'), done = typeof d.exit === 'number';
        s.events.push({ type: 'command', command: d.command, user: true, cwd: path.resolve(ref.cwd), shell: shellOf(d.command), state: done ? 'done' : 'open', exit: done ? d.exit : null, why: done ? null : 'no result was recorded', output: plain(out).slice(-TAIL), time: at, ended: d.time?.completed || at, src: mSrc });
        continue;
      }
      if (kind === 'idle' && d.error) { s.last = 'stop'; s.events.push({ type: 'stop', text: plain(d.error.message || d.error.type), limit: d.error.status === 429 || /limit/i.test(d.error.type || ''), time: at, src: mSrc }); continue; }
      if (kind !== 'assistant') continue;
      if (!v2 && d.summary === true) { const x = mine.find((m) => m.p?.type === 'text' && typeof m.p.text === 'string' && m.p.text.trim()); if (x) s.events.push({ type: 'summary', text: plain(x.p.text).trim(), time: at, src: pSrc(x.row) }); continue; }
      for (const { row, p } of mine) {
        if (!p) continue;
        const time = p.time?.completed || p.state?.time?.end || Number(row.time_updated) || at;
        if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) s.events.push({ type: 'say', text: plain(p.text), time, src: pSrc(row) });
        if (p.type === 'text' && p.text) s.last = 'say'; else if (p.type === 'tool') { s.last = 'tool'; s.tools = (s.tools ?? 0) + 1; if (/\.lastleft[\\/](?:HANDOFF\.md|handoff\.json)$/i.test(p.state?.input?.path ?? p.state?.input?.filePath ?? '')) s.readHandoff = time || s.readHandoff; }
        if (p.type === 'tool') { try { tool(s, p, time, pSrc(row), ref, away); } catch (e) { if (!(e instanceof TypeError)) throw e; odd++; } }
        if (time) s.end = Math.max(s.end ?? 0, time);
      }
      if (!v2 && d.error) s.last = 'stop';
      if (!v2 && d.error) s.events.push({ type: 'stop', text: plain(d.error.data?.message || d.error.name || 'error'), limit: d.error.data?.statusCode === 429, time: at, src: mSrc });
    }
  });
  s.mark = { file: ref.file, table: ref.table, id: ref.id, after: last, end: s.end };
  if (bad) s.problems.push(`${bad} damaged record${bad > 1 ? 's' : ''} in OpenCode's database could not be read`);
  if (odd) s.problems.push(`${odd} record${odd > 1 ? 's' : ''} in OpenCode's database had an unexpected shape and may be missing here`);
  if (!s.events.length) s.problems.push('the OpenCode session has no records this version understands');
  return s;
}

const str = (x) => (typeof x === 'string' ? x : null);
/** OpenCode doesn't record the shell. On Windows it takes PowerShell, unless it is told otherwise. */
const shellOf = (c) => (process.platform !== 'win32' || /<<-?\s*['"]?\w|\/dev\/null|(?:^|[\s;&|])(?:export\s+\w+=|source\s|\[\[|fi(?=\s|;|$)|done(?=\s|;|$))|(?:^|&&|;)\s*\w+=\S*\s+\w/.test(c) ? 'bash' : 'powershell');
/** Subagents that only look around. */
const LOOKS = /^(?:explore|plan|scout)$/i;
function tool(s, p, time, src, ref, away) {
  const name = p.name ?? p.tool, st = p.state ?? {}, i = st.input ?? {}, meta = st.metadata ?? {};
  const cwd = path.resolve(ref.cwd, i.workdir || '.');
  const ok = st.status === 'completed';
  if ((name === 'shell' || name === 'bash') && typeof i.command === 'string') {
    const e = { type: 'command', command: i.command, cwd, shell: shellOf(i.command), state: 'open', exit: null, why: 'the session stopped before a result was recorded', time: p.time?.ran || p.time?.created || st.time?.start || time, src };
    e.output = plain(Array.isArray(st.content) ? st.content.map((c) => c?.text ?? '').join('\n') : st.output ?? '').slice(-TAIL);
    const exit = typeof meta.exit === 'number' ? meta.exit : null;
    if (ok || st.status === 'error') {
      e.ended = time;
      if (exit !== null) { e.state = 'done'; e.exit = exit; e.why = null; }
      else if (meta.status === 'running') { e.state = 'background'; e.output = ''; e.why = 'it was sent to the background and its result is not in this record'; if (meta.shellID) away.set(meta.shellID, e); }
      else { e.state = ok ? 'cut' : 'refused'; e.why = ok ? 'the record has no exit code' : /reject|denied/i.test(st.error?.type ?? '') ? 'it was refused, so it did not run' : 'it did not run or gave no exit code'; }
    }
    s.events.push(e);
    return;
  }
  if (st.status !== 'error') if (name === 'execute' || (name === 'subagent' && !LOOKS.test(i.agent ?? ''))) s.worked = true;
  if (!ok) {
    const asks = name === 'question' && Array.isArray(i.questions) ? i.questions.map((q) => plain(q?.question)).filter(Boolean).join('\n') : '';
    if (asks || (name === 'subagent' && st.status !== 'error')) s.events.push({ type: 'open', what: asks ? 'question' : 'subagent', text: asks || plain(i.description ?? i.prompt ?? '').slice(0, 600), time, src });
    return;
  }
  if (name === 'question' && Array.isArray(i.questions) && Array.isArray(meta.answers)) {
    const pairs = i.questions.map((q, n) => ({ q: plain(q?.question), a: plain([].concat(meta.answers[n] ?? []).join(', ')), choices: (Array.isArray(q?.options) ? q.options : []).map((x) => String(x?.label ?? '')) })).filter((x) => x.a);
    if (pairs.length) s.events.push({ type: 'answer', pairs, time, src });
    return;
  }
  const file = i.path ?? i.filePath;
  if ((name === 'edit' || name === 'write') && typeof file === 'string') s.events.push({ type: 'edit', file: path.resolve(cwd, file), text: str(name === 'write' ? i.content : i.newString), by: 'the agent', time, src });
  else if (name === 'multiedit' && typeof file === 'string') s.events.push({ type: 'edit', file: path.resolve(cwd, file), text: (i.edits ?? []).map((x) => x.newString ?? '').join('\n'), by: 'the agent', time, src });
  else if (name === 'patch' || name === 'apply_patch') {
    let cur = null;
    const files = [];
    for (const l of String(i.patchText ?? i.patch ?? i.input ?? '').split('\n')) {
      const m = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(l), mv = /^\*\*\* Move to: (.+)$/.exec(l);
      if (m) files.push(cur = { file: m[2].trim(), lines: m[1] === 'Delete' ? null : [] });
      else if (mv && cur) cur.file = mv[1].trim();
      else if (cur?.lines && l.startsWith('+')) cur.lines.push(l.slice(1));
    }
    for (const f of files) s.events.push({ type: 'edit', file: path.resolve(cwd, f.file), text: f.lines?.join('\n') ?? null, by: 'the agent', ...(!f.lines && { deleted: 'deleted' }), time, src });
  } else if (name === 'todowrite' && Array.isArray(i.todos)) s.events.push({ type: 'todo', all: i.todos.map((x) => ({ text: plain(x?.content), done: ['completed', 'cancelled'].includes(x?.status) })), time, src });
}

export const title = (ref) => read(ref).events.find((e) => e.type === 'request')?.text ?? null;
export function recheck(src) {
  if (!sqlite || !fs.existsSync(src.file)) return 'missing';
  try { return using(src.file, (db) => { const r = db.rows(src.table, src.key)?.[0]; return !r ? 'missing' : stamp(r) === src.sha ? 'same' : 'different'; }); } catch { return 'missing'; }
}
export function since(mark) {
  if (!sqlite || !fs.existsSync(mark.file)) return null;
  try {
    return using(mark.file, (db) => {
      const v2 = mark.table === 'session_v2';
      if (!db.rows(mark.table, { id: mark.id })?.length) return null;
      const all = db.rows(v2 ? 'session_message' : 'message', { session_id: mark.id }, v2 ? ['seq'] : ['time_created', 'id']) ?? [], gone = undone(db, mark.table, mark.id, all);
      const messages = all.filter((m) => !gone.has(m.id)), parts = (db.rows(v2 ? 'session_part' : 'part', { session_id: mark.id }) ?? []).filter((p) => !gone.has(p.message_id));
      const requests = messages.filter((m) => (v2 ? m.type === 'user' && m.seq > mark.after : json(m.data)?.role === 'user' && m.time_created > mark.after)).length;
      return { requests, activity: requests + parts.filter((p) => p.time_created > mark.end).length };
    });
  } catch { return null; }
}
export const where = (src) => `${label} database, ${src.table} ${src.key.id ?? `${src.key.message_id} #${src.key.ordinal}`}`;
