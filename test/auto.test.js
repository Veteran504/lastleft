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
  const r = await start(w); assert.match(r.systemMessage, /handed over with notes/); assert.match(text(r), /Write the docs/);
});
test('what changed between the end of the session and the handoff comes first: files, commits and the branch', async () => {
  const w = world(); old(w); work(w).limit().save();
  let c = await (await w.run('rescue'), w.check()); assert.equal(c.counts.changed, 0);
  w.write('notes.txt', 'mine'); w.git('checkout', '-qb', 'other'); w.git('commit', '-qam', 'someone else');
  await w.run('rescue'); c = await w.check();
  assert.match(c.get('file', /notes/).evidence, /not as the session left it/); assert.match(c.get('git', /last commit/).evidence, /git moved to it after the session stopped/);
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

// --- cases found by review ---
test('work that is gone is never confirmed, nor are the tests that ran with it', async () => {
  const w = world(); old(w); claude(w).ask('Write mul').create('src/mul.js', 'export const mul = 1;\n').bash('npm test', { output: '# fail 0' }).limit().save(); fs.unlinkSync(path.join(w.root, 'src/mul.js'));
  await w.run('rescue'); const c = await w.check();
  assert.equal(c.get('file', /mul/).status, 'unknown'); assert.match(c.get('file', /mul/).evidence, /the file is not there/); assert.equal(c.get('test').status, 'unknown'); assert.match(c.get('test').evidence, /mul\.js was deleted/);
});
test('hook: cut off during any tool, not only commands; Esc and built-in commands are not cut-offs', async () => {
  for (const name of ['Read', 'Grep', 'Task', 'WebFetch', 'mcp__x__y']) { const w = world(), s = work(w).say('Now I will look.'); s.use(name, {}); s.save(); assert.match((await start(w)).systemMessage, /a step was still running/, name); }
  const r = world(), s = work(r).say('Now I will look.'); s.result(s.use('Read', {}), 'text').save(); assert.match((await start(r)).systemMessage, /middle of a step/);
  for (const c of ['context', 'cost', 'status', 'quit', 'rename', 'export', 'help', 'mcp']) { const w = world(); work(w).say('All done.').ask(`<command-name>/${c}</command-name><command-args></command-args>`).save(); assert.equal(await start(w), null, c); }
  const e = world(); work(e).ask('And this?').ask('[Request interrupted by user]').save(); assert.equal(await start(e), null);
});
test('git: a merge, a detached HEAD and a reset after the session are not called confirmed', async () => {
  const w = world(); old(w); w.git('checkout', '-qb', 'other'); w.write('README.md', '# Other\n'); w.git('commit', '-qam', 'other'); w.git('checkout', '-q', 'main'); w.write('README.md', '# Main\n'); w.git('commit', '-qam', 'main');
  work(w).limit().save(); w.git('stash', '-q'); assert.throws(() => w.git('merge', 'other')); await w.run('rescue');
  assert.match((await w.check()).get('git', /merge/).evidence, /started after the session stopped/);
  const d = world(); work(d).limit().save(); d.git('checkout', '-q', '--detach'); await d.run('rescue'); assert.equal((await d.check()).get('git', /worked on the branch main/).status, 'changed');
  const z = world(); z.write('README.md', 'two\n'); z.git('commit', '-qam', 'two'); work(z).limit().save(); z.git('stash', '-q'); z.git('reset', '-q', '--hard', 'HEAD~1'); await z.run('rescue'); assert.equal((await z.check()).get('git', /last commit/).status, 'changed');
});
test('setup leaves nothing for git to pick up, keeps the first copy, and cleans up after itself', async () => {
  const w = world(), file = '.claude/settings.local.json', copy = path.join(w.root, `${file}.before-lastleft`); w.write('.claude/tracked.md', 'x'); w.git('add', '.'); w.git('commit', '-qm', 'c');
  const first = '{\r\n  "env": { "SECRET": "x" }\r\n}\r\n'; w.write(file, first); const r = await w.run('setup'); assert.match(r.out, /as they were are in/);
  assert.equal(w.git('status', '--porcelain', '-uall'), ''); assert.equal(fs.readFileSync(copy, 'utf8'), first); assert.ok(!/[^\r]\n/.test(fs.readFileSync(path.join(w.root, file), 'utf8')), 'line endings stay');
  w.write(file, fs.readFileSync(path.join(w.root, file), 'utf8').replace(/lastleft\.js\\" hook/, 'lastleft.js\\" hook || true')); await w.run('setup'); assert.equal(fs.readFileSync(copy, 'utf8'), first);
  assert.equal(JSON.parse(fs.readFileSync(path.join(w.root, file), 'utf8')).hooks.SessionStart.length, 1);
  await w.run('setup', '--remove'); assert.ok(!fs.existsSync(copy)); assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.root, file), 'utf8')), { env: { SECRET: 'x' } });
});
test("setup: another tool's hook with a similar name stays; a subfolder gets its own settings", async () => {
  const w = world(), others = ['node /opt/notlastleft.js hook', 'my-lastleft hook'].map((command) => ({ hooks: [{ type: 'command', command }] }));
  w.write('.claude/settings.local.json', JSON.stringify({ hooks: { SessionStart: others } })); await w.run('setup'); await w.run('setup', '--remove');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.root, '.claude/settings.local.json'), 'utf8')).hooks.SessionStart, others);
  w.write('packages/a/x.txt', 'x'); w.dir = path.join(w.root, 'packages', 'a'); await w.run('setup'); assert.ok(fs.existsSync(path.join(w.dir, '.claude', 'settings.local.json'))); assert.ok(!w.git('status', '--porcelain', '-uall').includes('packages/a/.claude'));
});
test('hook: not for a parent folder without git, not while another window works here, and never when told to be quiet', async () => {
  const w = world({ git: false }); fs.mkdirSync(path.join(w.root, 'sub')); claude(w, { cwd: path.join(w.root, 'sub') }).ask('sub work').limit().save(); assert.equal(await start(w), null); assert.ok(!fs.existsSync(path.join(w.root, '.lastleft')));
  const b = world(); work(b).limit().save(); const live = claude(b, { id: 'bbbbbbbb-0000-0000-0000-000000000000', start: Date.now() - 60e3 }).ask('continue'); live.use('Read', {}); live.save();
  const dir = path.join(b.home, '.claude', 'sessions'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: live.id })); assert.equal(await start(b), null);
  fs.rmSync(dir, { recursive: true }); fs.mkdirSync(dir); assert.ok(await start(b)); b.env.LASTLEFT_QUIET = '1'; assert.equal(await start(b), null);
});
test("a formatter that ran during the session is not blamed on someone later; used-up notes don't come back", async () => {
  const w = world(); old(w); const s = claude(w).ask('go').create('src/mul.js', 'const mul=(a,b)=>a*b\nexport {mul}\n'); w.write('src/mul.js', 'const mul = (a, b) => a * b;\nexport { mul };\n'); w.age('src/mul.js', s.now); s.say('Next, the docs.').limit().save(); await w.run('rescue');
  const c = await w.check(); assert.equal(c.get('file', /mul/).status, 'confirmed'); assert.match(c.get('file', /mul/).text, /before the session ended/);
  const v = world(); old(v); const t = work(v, { start: Date.now() - 7200e3 }).say('Paused.').save(); v.env.CLAUDE_CODE_SESSION_ID = t.id; await v.run('save', '--next', 'Write the docs'); delete v.env.CLAUDE_CODE_SESSION_ID; assert.ok(await start(v));
  const h = path.join(v.root, '.lastleft', 'handoff.json'), j = JSON.parse(fs.readFileSync(h, 'utf8')); for (const x of j.statements) if (x.note) x.note.time = t.now - 3600e3; fs.writeFileSync(h, JSON.stringify(j)); assert.equal(await start(v), null);
});
