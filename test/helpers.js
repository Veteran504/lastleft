import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { after } from 'node:test';
import { main } from '../src/cli.js';

const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }); });
export const HAS_SQLITE = await import('node:sqlite').then(() => true, () => false);

/** A throwaway project (folder name with a space and an apostrophe) and a throwaway home for the app data. */
export function world({ git = true, commit = true } = {}) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "lastleft it's ")));
  made.push(base);
  const root = path.join(base, 'my project'), home = path.join(base, 'home');
  fs.mkdirSync(root); fs.mkdirSync(home);
  const w = {
    base, root, home, env: { LASTLEFT_HOME: home },
    write(f, text) { const p = path.join(root, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; },
    age(f, ms) { const t = new Date(ms); fs.utimesSync(path.join(root, f), t, t); },
    git: (...a) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    async run(...argv) {
      let out = '', err = '';
      const code = await main([...argv, '--dir', w.dir ?? root], { env: w.env, out: (s) => { out += s + '\n'; }, err: (s) => { err += s + '\n'; } });
      return { code, out, err, json: () => JSON.parse(out) };
    },
    /** Runs check and returns {id: {...}} plus a finder by kind and text. */
    async check(...a) { const r = await w.run('check', '--json', ...a), j = r.json(); return { ...j, code: r.code, get: (kind, re = /./) => j.statements.find((s) => s.kind === kind && re.test(`${s.text} ${s.command ?? ''} ${s.quote ?? ''}`)) }; },
    handoff: () => JSON.parse(fs.readFileSync(path.join(root, '.lastleft', 'handoff.json'), 'utf8')),
    /** Dates the handoff back, as if it had been made then. */
    made(ms) { const f = path.join(root, '.lastleft', 'handoff.json'), h = JSON.parse(fs.readFileSync(f, 'utf8')); fs.writeFileSync(f, JSON.stringify({ ...h, created: ms })); },
    markdown: () => fs.readFileSync(path.join(root, '.lastleft', 'HANDOFF.md'), 'utf8'),
  };
  if (git) {
    w.git('init', '-q', '-b', 'main'); w.git('config', 'core.autocrlf', 'false');
    if (commit) { w.write('src/sum.js', 'export const sum = (a, b) => a - b;\n'); w.write('README.md', '# Demo\n'); w.git('add', '.');
      const then = new Date(Date.now() - 2 * 864e5).toISOString();
      execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'First version'], { cwd: root, env: { ...process.env, GIT_AUTHOR_DATE: then, GIT_COMMITTER_DATE: then } }); }
  }
  return w;
}

/** Writes made-up Claude Code session files with the real structure. */
export function claude(w, { id = '11111111-2222-3333-4444-555555555555', cwd = w.root, start = Date.now() - 3600e3 } = {}) {
  let t = start, n = 0;
  const lines = [];
  const rec = (type, extra) => { t += 1000; const o = { parentUuid: null, isSidechain: false, type, uuid: `u${++n}`, timestamp: new Date(t).toISOString(), cwd, sessionId: id, version: '2.1.0', gitBranch: 'main', ...extra }; lines.push(JSON.stringify(o)); return o; };
  const dir = path.join(w.home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  const s = {
    id, dir, file: path.join(dir, `${id}.jsonl`), lines, rec,
    get now() { return t; },
    ask: (text, extra) => (rec('user', { message: { role: 'user', content: text }, origin: { kind: 'human' }, ...extra }), s),
    say: (text) => (rec('assistant', { message: { role: 'assistant', content: [{ type: 'text', text }] } }), s),
    use: (name, input) => { const tid = `toolu_${++n}`; rec('assistant', { message: { role: 'assistant', content: [{ type: 'tool_use', id: tid, name, input }] } }); return tid; },
    result: (tid, content, { error = false, result = {} } = {}) => (rec('user', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content, is_error: error }] }, toolUseResult: result }), s),
    bash(command, { exit = 0, output = '', ...result } = {}) {
      return s.result(s.use('Bash', { command }), exit ? `Exit code ${exit}\n${output}` : output, { error: exit > 0, result: { stdout: output, stderr: '', interrupted: false, ...result } });
    },
    edit(file, oldText, newText) {
      const p = path.join(w.root, file);
      fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(oldText, () => newText));
      s.result(s.use('Edit', { file_path: p, old_string: oldText, new_string: newText }), 'ok', { result: { filePath: p } });
      w.age(file, t);
      return s;
    },
    create(file, text) { const p = w.write(file, text); s.result(s.use('Write', { file_path: p, content: text }), 'ok', { result: { filePath: p } }); w.age(file, t); return s; },
    limit: () => (rec('assistant', { isApiErrorMessage: true, error: 'rate_limit', message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 4:50am" }] } }), s),
    save(tail = '') { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(s.file, lines.join('\n') + '\n' + tail); const d = new Date(t); fs.utimesSync(s.file, d, d); return s; },
  };
  return s;
}

/** Makes every file in the project older than any made-up session. */
export function old(w) {
  const t = Date.now() - 86400e3;
  for (const f of fs.readdirSync(w.root, { recursive: true })) if (!/^\.git([\\/]|$)/.test(String(f)) && fs.statSync(path.join(w.root, String(f))).isFile()) w.age(String(f), t);
}

/** A made-up OpenCode database, in the current (v2) or the earlier (v1) layout, with secret tables that must never be read. */
export async function opencode(w, { v = 2, id = 'ses_made0up1', cwd = w.root, start = Date.now() - 3600e3, wal = false } = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = path.join(w.home, '.local', 'share', 'opencode');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'opencode.db'), db = new DatabaseSync(file);
  if (wal) db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
  const S = v === 2 ? 'session_v2' : 'session';
  db.exec(`CREATE TABLE IF NOT EXISTS credential(id TEXT, value TEXT); CREATE TABLE IF NOT EXISTS account(id TEXT, access_token TEXT); CREATE TABLE IF NOT EXISTS env_secret(name TEXT, value TEXT);
    INSERT INTO credential VALUES('a','MUST-NOT-BE-READ'); INSERT INTO account VALUES('a','MUST-NOT-BE-READ'); INSERT INTO env_secret VALUES('a','MUST-NOT-BE-READ');
    CREATE TABLE IF NOT EXISTS ${S}(id TEXT PRIMARY KEY, project_id TEXT, parent_id TEXT, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER);`);
  if (v === 2) db.exec('CREATE TABLE IF NOT EXISTS session_message(id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT); CREATE TABLE IF NOT EXISTS session_part(message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
  else db.exec('CREATE TABLE IF NOT EXISTS message(id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT); CREATE TABLE IF NOT EXISTS part(id TEXT, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)');
  db.prepare(`INSERT INTO ${S} VALUES(?,?,?,?,?,?,?)`).run(id, 'p', null, cwd, 'made up', start, start);
  let t = start, seq = 0, n = 0;
  const message = (type, data) => {
    t += 1000; const mid = `msg_${String(++n).padStart(4, '0')}`;
    if (v === 2) db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)').run(mid, id, type, ++seq, t, t, JSON.stringify({ time: { created: t }, ...data }));
    else db.prepare('INSERT INTO message VALUES(?,?,?,?,?)').run(mid, id, t, t, JSON.stringify({ role: type, time: { created: t }, ...data }));
    db.prepare(`UPDATE ${S} SET time_updated=? WHERE id=?`).run(t, id);
    return mid;
  };
  const part = (mid, ord, p) => (v === 2 ? db.prepare('INSERT INTO session_part VALUES(?,?,?,?,?,?,?,?)').run(mid, id, ord, p.type, null, t, t, JSON.stringify(p))
    : db.prepare('INSERT INTO part VALUES(?,?,?,?,?,?)').run(`prt_${String(++n).padStart(4, '0')}`, mid, id, t, t, JSON.stringify(p)));
  const tool = (name, input, state) => { const mid = message('assistant', {}); part(mid, 0, v === 2 ? { type: 'tool', id: 'c', name, state: { input, ...state }, time: { created: t, ran: t, completed: t } } : { type: 'tool', callID: 'c', tool: name, state: { input, ...state, time: { start: t, end: t } } }); };
  const s = {
    id, file, db, message, tool, get now() { return t; },
    ask(text) { if (v === 2) message('user', { text }); else part(message('user', {}), 0, { type: 'text', text }); return s; },
    say(text) { part(message('assistant', {}), 0, { type: 'text', text }); return s; },
    shell(command, exit, output) { tool(v === 2 ? 'shell' : 'bash', { command }, { status: 'completed', metadata: { exit }, ...(v === 2 ? { content: [{ type: 'text', text: output }] } : { output }) }); return s; },
    edit(f, a, b) { const p = path.join(w.root, f); fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(a, () => b)); tool('edit', { [v === 2 ? 'path' : 'filePath']: p, oldString: a, newString: b }, { status: 'completed', metadata: {} }); w.age(f, t); return s; },
    close() { db.close(); return s; },
  };
  return s;
}
export { fs, path };
