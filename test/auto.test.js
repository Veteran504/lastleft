import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claude, fs, HAS_SQLITE, old, opencode, path, world } from './helpers.js';
import { main } from '../src/cli.js';

const FIX = 'export const sum = (a, b) => a + b;';
const work = (w, o) => claude(w, o).ask('Fix sum()').edit('src/sum.js', 'export const sum = (a, b) => a - b;', FIX).bash('npm test', { output: '# fail 0' });
/** What Claude Code would get when a session starts: null when lastleft stays silent. */
async function start(w, d = {}) {
  let out = '', err = '';
  const code = await main(['hook'], { env: w.env, out: (s) => { out += s; }, err: (s) => { err += s; }, input: () => (typeof d === 'string' ? d : JSON.stringify({ session_id: 'new-session', cwd: w.root, hook_event_name: 'SessionStart', source: 'startup', ...d })) });
  assert.equal(code, 0); assert.equal(err, '');
  return out ? JSON.parse(out) : null;
}
const text = (r) => r.hookSpecificOutput.additionalContext;

test('hook: a session cut off by the limit is briefed, with a change since then on top', async () => {
  const w = world(); old(w); work(w).limit().save(); w.write('src/sum.js', 'broken\n');
  const r = await start(w);
  assert.match(r.systemMessage, /cut off: it reached the usage limit/); assert.equal(r.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(text(r), /Changed since then[\s\S]*src\/sum\.js[\s\S]*What was asked, word for word[\s\S]*Fix sum\(\)/);
  assert.ok(fs.existsSync(path.join(w.root, '.lastleft', 'HANDOFF.md')));
});
test('hook: silent when the last session finished, was long ago, is still open, or there is none', async () => {
  const none = world(); assert.equal(await start(none), null); assert.ok(!fs.existsSync(path.join(none.root, '.lastleft')));
  const done = world(); old(done); work(done).say('All done.').save(); assert.equal(await start(done), null);
  const stale = world(); old(stale); work(stale, { start: Date.now() - 9 * 864e5 }).limit().save(); assert.equal(await start(stale), null);
  const open = world(); old(open); const s = work(open).save(); const dir = path.join(open.home, '.claude', 'sessions'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: s.id })); assert.equal(await start(open), null);
  fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: 2 ** 30, sessionId: s.id })); assert.match((await start(open)).systemMessage, /middle of a step/);
});
test('hook: every way of being cut off is named', async () => {
  for (const [end, re] of [[(s) => s.ask('And now?'), /last request got no answer/], [(s) => { s.use('Bash', { command: 'npm run build' }); }, /a command was still running/], [(s) => s.rec('assistant', { isApiErrorMessage: true, error: 'server_error', message: { content: [{ type: 'text', text: 'overloaded' }] } }), /ended with an error/]]) {
    const w = world(), s = work(w); end(s); s.save(); assert.match((await start(w)).systemMessage, re);
  }
});
test('hook: a session handed over with save is briefed, with its notes', async () => {
  const w = world(); old(w); const s = work(w).say('All done for today.').save(); w.env.CLAUDE_CODE_SESSION_ID = s.id;
  await w.run('save', '--next', 'Write the docs'); delete w.env.CLAUDE_CODE_SESSION_ID;
  const r = await start(w); assert.match(r.systemMessage, /handed over on purpose/); assert.match(text(r), /Write the docs/);
});
test('what changed between the end of the session and the handoff comes first: files, commits and the branch', async () => {
  const w = world(); old(w); work(w).limit().save();
  let c = await (await w.run('rescue'), w.check()); assert.equal(c.counts.changed, 0);
  w.write('notes.txt', 'mine'); w.git('checkout', '-qb', 'other'); w.git('commit', '-qam', 'someone else');
  await w.run('rescue'); c = await w.check();
  assert.match(c.get('file', /notes/).evidence, /not as the session left it/); assert.match(c.get('git', /last commit/).evidence, /new since the session stopped/);
  assert.equal(c.get('git', /worked on the branch main/).status, 'changed'); assert.equal(c.get('file', /sum/).status, 'confirmed'); assert.equal(c.code, 1);
});
test('hook: only new sessions, and nothing it is given can disturb one', async () => {
  const w = world(); work(w).limit().save();
  for (const source of ['resume', 'clear', 'compact', 'fork']) assert.equal(await start(w, { source }), null);
  for (const bad of ['', 'nonsense', '{}', 'null', '{"hook_event_name":"SessionStart","source":"startup","cwd":7}', '{"hook_event_name":"SessionStart","source":"startup","cwd":"Q:/not/there"}']) assert.equal(await start(w, bad), null, bad);
});
test('hook: a huge session still fits under the limit, most important first', async () => {
  const w = world(); old(w); const s = claude(w); for (let i = 0; i < 6; i++) s.ask(`Request ${i} ${'very long words '.repeat(400)}`);
  for (let i = 0; i < 70; i++) s.create(`src/a/rather/long/folder/name/file-number-${i}.js`, 'x\n'); s.limit().save();
  const one = path.join(w.root, 'src/a/rather/long/folder/name'); for (const f of fs.readdirSync(one)) fs.writeFileSync(path.join(one, f), 'changed\n');
  const t = text(await start(w)); assert.ok(t.length < 9500, String(t.length)); assert.match(t, /Changed since[\s\S]*more files[\s\S]*Request 5/);
});
test('hook: an OpenCode session that was cut off counts too', { skip: !HAS_SQLITE }, async () => {
  const w = world(); old(w); (await opencode(w)).ask('Make sum() add').shell('npm test', 0, '# fail 0').close();
  assert.match(text(await start(w)), /Make sum\(\) add/);
});

test('setup: adds one hook, keeps everything else, can be repeated and taken out', async () => {
  const w = world(), file = path.join(w.root, '.claude', 'settings.local.json'), before = { permissions: { allow: ['Bash(ls)'] }, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo hi' }] }], Stop: [] } };
  w.write('.claude/settings.local.json', JSON.stringify(before, null, 4));
  assert.match((await w.run('setup')).out, /Set up for/); const a = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(a.permissions, before.permissions); assert.deepEqual(a.hooks.SessionStart[0], before.hooks.SessionStart[0]); assert.equal(a.hooks.SessionStart.length, 2); assert.match(a.hooks.SessionStart[1].hooks[0].command, /^node ".*bin\/lastleft\.js" hook$/);
  assert.match(fs.readFileSync(file, 'utf8'), /^ {4}"permissions"/m, 'the file keeps its indentation'); assert.equal(w.git('status', '--porcelain').includes('settings.local'), false);
  assert.match((await w.run('setup')).out, /Already set up/); assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), a);
  assert.match((await w.run('setup', '--remove')).out, /taken out/); assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), before); assert.match((await w.run('setup', '--remove')).out, /Nothing was changed/);
});
test('setup: --show changes nothing, --user uses the user file, an empty file goes away again', async () => {
  const w = world(), local = path.join(w.root, '.claude'), user = path.join(w.home, '.claude', 'settings.json');
  assert.match((await w.run('setup', '--show')).out, /"matcher": "startup"[\s\S]*Nothing was changed/); assert.ok(!fs.existsSync(local));
  await w.run('setup', '--user'); assert.ok(fs.existsSync(user)); assert.ok(!fs.existsSync(local)); await w.run('setup', '--user', '--remove'); assert.ok(!fs.existsSync(user));
  assert.equal(JSON.parse((await w.run('setup', '--json')).out).action, 'added');
});
test('setup: a damaged or strange settings file is left exactly as it is', async () => {
  for (const bad of ['{ "a": 1,, }', '[1]', '{"hooks": []}', '{"hooks": {"SessionStart": {}}}', '// comment\n{}']) { const w = world({ commit: false }); w.write('.claude/settings.local.json', bad); const r = await w.run('setup'); assert.equal(r.code, 2, bad); assert.match(r.err, /Nothing was changed/); assert.equal(fs.readFileSync(path.join(w.root, '.claude', 'settings.local.json'), 'utf8'), bad); }
});
test('the command written by setup really works in a shell', async () => {
  const w = world(); old(w); work(w).limit().save(); await w.run('setup');
  const cmd = JSON.parse(fs.readFileSync(path.join(w.root, '.claude', 'settings.local.json'), 'utf8')).hooks.SessionStart[0].hooks[0].command, bin = fileURLToPath(new URL('../bin/lastleft.js', import.meta.url)).replaceAll('\\', '/');
  assert.ok(cmd.includes(bin));
  const r = spawnSync(cmd, { shell: true, encoding: 'utf8', input: JSON.stringify({ session_id: 'n', cwd: w.root, hook_event_name: 'SessionStart', source: 'startup' }), env: { ...process.env, ...w.env, CLAUDE_CONFIG_DIR: '', XDG_DATA_HOME: '' } });
  assert.equal(r.status, 0, r.stderr); assert.match(JSON.parse(r.stdout).systemMessage, /usage limit/);
});
