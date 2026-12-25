/** Session formats change without notice. Whatever a record looks like, lastleft must answer, never crash, and the hook must stay polite. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { claude, fs, HAS_SQLITE, opencode, path, world } from './helpers.js';
import { READERS, prepare } from '../src/readers/index.js';
import { build } from '../src/build.js';
import { check } from '../src/check.js';
import { briefing, checkText, handoffText } from '../src/render.js';
import { cutOff } from '../src/auto.js';
import { main } from '../src/cli.js';

const SECONDS = Number(process.env.FUZZ_SECONDS ?? 4);
const JUNK = [null, 0, -1, 1e20, '', 'x', [], {}, true, '\u0000', '../../..', 'C:\\', '${x}', '`````', { text: null }, [null], [[]], 'a\nb', '2026-99-99', '__proto__', '\ud800'];
function scrambler(seed) {
  let s = seed;
  const rnd = (n) => (s = (s * 48271) % 2147483647) % n;
  const spots = (o, list = []) => { if (o && typeof o === 'object') for (const k of Object.keys(o)) { list.push([o, k]); spots(o[k], list); } return list; };
  return { rnd, change(o) { const all = spots(o); if (!all.length) return; const [at, k] = all[rnd(all.length)]; if (rnd(4) === 0) delete at[k]; else at[k] = structuredClone(JUNK[rnd(JUNK.length)]); } };
}
function everything(ref, project) {
  const session = READERS[ref.app].read(ref);
  const h = JSON.parse(JSON.stringify(build({ project, session }))), r = check(h, project);
  handoffText(h); checkText(h, r, true); cutOff(session);
  assert.ok(briefing(h, r, [], { limit: 3000 }).length <= 3000);
  const failed = r.find((x) => /check itself failed/.test(x.evidence)); assert.ok(!failed, failed?.evidence);
}

test('scrambled Claude Code sessions', async () => {
  await prepare();
  const w = world({ git: false }), { rnd, change } = scrambler(7), project = { root: w.root, git: false, why: 'x' };
  w.write('a.js', 'one\n');
  const s = claude(w).ask('do it').say('Next, I will:\n- a').bash('cd x && npm test | tail', { exit: 1, output: '# fail 1', bashEditDiff: { changedFiles: [path.join(w.root, 'a.js')], files: [{ filePath: path.join(w.root, 'a.js') }] } }).edit('a.js', 'one', 'two');
  s.use('TodoWrite', { todos: [{ content: 'x', status: 'pending' }] }); s.result(s.use('TaskCreate', { subject: 'q' }), 'Task #4', { result: { task: { id: 4 } } }); s.use('TaskUpdate', { taskId: 4, status: 'completed' }); s.use('Read', { file_path: 'x' });
  s.rec('attachment', { attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'q' } }); 
  s.result(s.use('AskUserQuestion', { questions: [{ question: 'a?' }] }), '"a?"="b"', { result: { answers: { 'a?': 'b' }, annotations: { 'a?': { notes: 'n' } } } }).result(s.use('ExitPlanMode', { plan: '1. a' }), 'ok').say('a or b?').ask('b'); s.rec('user', { isCompactSummary: true, message: { role: 'user', content: '## Pending\n- x' } });
  const bg = s.use('Bash', { command: 'rm -rf b && npm test' }); s.result(bg, 'bg', { result: { backgroundTaskId: 'b' } }); s.rec('user', { message: { role: 'user', content: '<bash-input>npm test</bash-input>' } }); s.rec('user', { message: { role: 'user', content: '<bash-stdout>ok</bash-stdout>' } }); s.use('Task', { description: 'a' }); s.use('AskUserQuestion', { questions: [{ question: 'a?' }] }); s.rec('queue-operation', { content: `<task-notification><tool-use-id>${bg}</tool-use-id><summary>Background command "x" completed (exit code 0)</summary>` }); s.limit().save();
  const clean = [...s.lines], end = Date.now() + SECONDS * 1000; let n = 0;
  while (Date.now() < end) {
    const recs = clean.map((l) => JSON.parse(l)); for (let i = 1 + rnd(4); i > 0; i--) change(recs);
    let text = recs.map((r) => JSON.stringify(r)).join('\n') + '\n'; if (rnd(6) === 0) text = text.slice(0, rnd(text.length));
    fs.writeFileSync(s.file, text);
    try { everything({ app: 'claude-code', id: s.id, cwd: w.root, file: s.file }, project); } catch (e) { e.message += `\nafter ${n} rounds, with:\n${text.slice(0, 3000)}`; throw e; }
    if (n++ % 20 === 0) {
      let out = ''; const code = await main(['hook'], { env: w.env, out: (x) => { out += x; }, err: () => {}, input: () => JSON.stringify({ session_id: 'n', cwd: w.root, hook_event_name: 'SessionStart', source: 'startup' }) });
      assert.equal(code, 0); if (out) assert.ok(JSON.parse(out).hookSpecificOutput.additionalContext.length < 10000);
    }
  }
  assert.ok(n > 20, `only ${n} rounds`);
});

for (const v of [1, 2]) test(`scrambled OpenCode databases, layout v${v}`, { skip: !HAS_SQLITE }, async () => {
  await prepare();
  const w = world({ git: false }), { rnd, change } = scrambler(11 * v), project = { root: w.root, git: false, why: 'x' }, tables = v === 2 ? ['session_message', 'session_part'] : ['message', 'part'];
  w.write('a.js', 'one\n');
  const s = await opencode(w, { v }); s.ask('do it').say('Next I will test').shell('npm test', 0, '# fail 0').edit('a.js', 'one', 'two');
  if (v === 2) { s.tool('question', { questions: [{ question: 'a?' }] }, { status: 'completed', metadata: { answers: [['b']] } }); s.tool('shell', { command: 'npm test' }, { status: 'completed', metadata: { status: 'running', shellID: 'q' } }); s.message('synthetic', { metadata: { source: 'shell', shellID: 'q', exit: 0, outputLength: 3 }, text: 'abc' }); s.message('compaction', { summary: '## Next Move\n- x' }); s.message('shell', { command: 'npm test', exit: 1, output: 'x' }); s.tool('subagent', { agent: 'a', description: 'b' }, { status: 'running' }); s.tool('question', { questions: [{ question: 'a?' }] }, { status: 'running' }); }
  const rows = tables.flatMap((t) => s.db.prepare(`SELECT rowid AS r, data FROM ${t}`).all().map((x) => ({ t, ...x }))), put = Object.fromEntries(tables.map((t) => [t, s.db.prepare(`UPDATE ${t} SET data=? WHERE rowid=?`)]));
  const end = Date.now() + SECONDS * 1000; let n = 0;
  while (Date.now() < end) {
    s.db.exec('BEGIN'); for (const x of rows) { const d = JSON.parse(x.data); if (rnd(3) === 0) change(d); put[x.t].run(rnd(40) === 0 ? '{"cut' : JSON.stringify(d), x.r); } s.db.exec('COMMIT');
    try { everything({ app: 'opencode', id: s.id, cwd: w.root, file: s.file, table: v === 2 ? 'session_v2' : 'session' }, project); } catch (e) { e.message += `\nafter ${n} rounds`; s.close(); throw e; }
    n++;
  }
  s.close(); assert.ok(n > 10, `only ${n} rounds`);
});
