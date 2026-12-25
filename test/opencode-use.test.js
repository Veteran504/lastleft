/** What an OpenCode user runs into: PowerShell, commands of their own, undone messages, open questions, subagents. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { claude, fs, HAS_SQLITE, old, opencode, path, world } from './helpers.js';
import { isTestSegment, testsOnly } from '../src/commands.js';
import * as reader from '../src/readers/opencode.js';

const opt = { skip: !HAS_SQLITE && 'this Node has no SQLite' }, win = process.platform === 'win32';
const statement = (w, kind, re = /./) => w.handoff().statements.find((s) => s.kind === kind && re.test(`${s.text} ${s.quote ?? ''}`));

test('commands of OpenCode on Windows run again in PowerShell', { skip: !HAS_SQLITE || !win }, async () => {
  const w = world(); w.write('tests/a.test.js', "import test from 'node:test'; test('x', () => {});\n"); const s = await opencode(w); s.ask('x').shell('node --test tests\\a.test.js', 0, '# fail 0').close();
  await w.run('rescue'); const r = await w.run('check', '--rerun'); assert.match(r.err, /Running in PowerShell/); assert.match(r.out, /run again now: passed/);
});
test('a command the shell does not know proves nothing', async () => {
  const w = world(); claude(w).ask('x').bash('./tests.sh', { exit: 1, output: '1 failed' }).save(); await w.run('rescue'); const t = (await w.check('--rerun')).get('test'); assert.equal(t.status, 'unknown'); assert.match(t.evidence, /a command was not found or not allowed in/);
});
test('a command the user ran counts too', opt, async () => {
  const w = world(); old(w); const s = await opencode(w); s.ask('x').shell('npm test', 0, '# fail 0'); s.message('shell', { command: 'npm test', status: 'completed', exit: 1, output: '# fail 2' }); s.close(); await w.run('rescue'); assert.match(statement(w, 'test').text, /failed/); assert.equal(statement(w, 'test').quote, '# fail 2');
  const v = world(); old(v); const c = claude(v).ask('x').bash('npm test', { output: '# fail 0' }); c.rec('user', { message: { role: 'user', content: '<bash-input>npm test</bash-input>' } }); c.rec('user', { message: { role: 'user', content: '<bash-stdout># fail 3</bash-stdout><bash-stderr></bash-stderr>' } }); c.limit().save(); await v.run('rescue');
  assert.match(statement(v, 'test').text, /failed/); assert.equal(v.handoff().statements.filter((x) => x.kind === 'request').length, 1);
});
test('undone messages are left out, and that is said', opt, async () => {
  const w = world(), s = await opencode(w); s.ask('Task A').say('Done with A.').ask('Task B: delete the login page'); const id = s.db.prepare('SELECT id FROM session_message ORDER BY seq DESC LIMIT 1').get().id; s.say('Next I will delete login.');
  s.db.exec('ALTER TABLE session_v2 ADD COLUMN revert TEXT'); s.db.prepare('UPDATE session_v2 SET revert=?').run(JSON.stringify({ messageID: id })); s.close(); await w.run('rescue');
  assert.ok(!JSON.stringify(w.handoff().statements).includes('login')); assert.ok(statement(w, 'request', /Task A/)); assert.match(w.handoff().problems.join(), /2 messages at the end .* undone/);
});
test('an open question and a subagent at work are not forgotten', opt, async () => {
  let w = world(), s = await opencode(w); s.ask('x').shell('ls', 0, ''); s.tool('question', { questions: [{ question: 'Google or GitHub?' }] }, { status: 'running' }); s.close(); await w.run('rescue'); assert.equal(statement(w, 'next', /not answered/).quote, 'Google or GitHub?');
  w = world(); let c = claude(w).ask('x').bash('ls'); c.use('AskUserQuestion', { questions: [{ question: 'Red or blue?' }] }); c.save(); await w.run('rescue'); assert.equal(statement(w, 'next', /not answered/).quote, 'Red or blue?'); assert.equal((await w.check()).get('next', /not answered/).status, 'unknown'); assert.match((await w.check()).get('next', /not answered/).evidence, /record is unchanged/);
  w = world(); c = claude(w).ask('x'); c.use('Task', { description: 'Move the pages', subagent_type: 'general-purpose' }); c.save(); await w.run('rescue'); assert.equal(statement(w, 'next', /A subagent was at work/).quote, 'Move the pages');
  c.ask('Leave that, fix the footer').say('Fixed.').save(); await w.run('rescue'); assert.equal(statement(w, 'next', /A subagent was at work/), undefined);
});
test('a session that worked through a subagent is not passed over', opt, async () => {
  const w = world(); claude(w, { start: Date.now() - 9000e3 }).ask('old').bash('ls').say('Done.').save(); const s = await opencode(w); s.ask('Move the pages'); s.tool('subagent', { agent: 'general', description: 'move' }, { status: 'completed', metadata: {} }); s.say('Moved 4 of 9 pages.').close();
  assert.match((await w.run('rescue')).out, /Session: OpenCode/);
});
test('npm.cmd and lastleft.cmd are npm and lastleft', async () => {
  for (const c of ['npm.cmd test', 'npx.cmd vitest run', '"C:\\Program Files\\nodejs\\npm.cmd" test', 'pnpm.ps1 test']) assert.ok(isTestSegment(c), c); assert.equal(testsOnly('& "C:\\npm\\npm.cmd" test', 'powershell'), null);
  for (const c of ['lastleft.cmd resume', '& "C:\\npm\\lastleft.cmd" resume', 'npx.cmd github:Veteran504/lastleft resume']) {
    const w = world(), a = claude(w, { start: Date.now() - 7200e3 }).ask('README in German').bash('ls').limit().save(); await w.run('rescue'); w.made(a.now + 1000);
    claude(w, { id: '22222222-2222-3333-4444-555555555555' }).ask('carry on').bash(c).bash('ls').limit().save(); await w.run('rescue'); assert.ok(statement(w, 'request', /README in German/), c);
  }
});
test('small truths: a refused command, a patch that deletes, save from inside', opt, async () => {
  const w = world(), s = await opencode(w); w.write('gone.js', 'x\n'); s.ask('x'); s.tool('shell', { command: 'npm publish' }, { status: 'error', error: { type: 'permission.rejected', message: 'no' } }); fs.rmSync(path.join(w.root, 'gone.js')); s.tool('apply_patch', { patchText: '*** Begin Patch\n*** Delete File: gone.js\n*** End Patch' }, { status: 'completed', metadata: {} }); s.tool('shell', { command: 'lastleft save --next x' }, { status: 'running' }); s.close();
  w.env.OPENCODE_SESSION_ID = s.id; await w.run('save'); assert.match(statement(w, 'command').text, /refused/); assert.match(statement(w, 'file', /gone/).text, /deleted by the agent/); assert.equal((await w.check()).get('file', /gone/).status, 'confirmed'); assert.ok(!statement(w, 'error'));
});
test('a database in use, or left by a crash, is read without a trace', opt, async () => {
  const w = world(), s = await opencode(w); s.ask('before').close(); const dir = path.dirname(s.file);
  const p = spawn(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE session_v2 SET title='in the log'"); console.log('ready'); setInterval(() => {}, 1000);`, s.file], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((ok) => p.stdout.once('data', ok)); const files = () => Object.fromEntries(fs.readdirSync(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f)).toString('base64')]));
  for (const killed of [false, true]) { if (killed) { p.kill('SIGKILL'); await new Promise((ok) => p.once('close', ok)); } let was; try { was = files(); } catch { was = null; /* locked by its user */ } assert.match((await w.run('rescue')).out, /OpenCode ses_/); if (was) assert.deepEqual(files(), was, `killed: ${killed}`); }
});
test('PowerShell reads a backslash differently: nothing but tests runs', () => {
  for (const c of ['node --test tests\\; git commit -qam wip', 'node --test "tests\\"; git commit -qam wip', './tests.sh', 'node --test \u201ca; git push\u201d']) assert.equal(testsOnly(c, 'powershell'), null, c);
  assert.equal(testsOnly('node --test tests\\a.test.js', 'powershell').command, 'node --test tests\\a.test.js'); assert.ok(testsOnly('./tests.sh', 'bash'));
});
test('a really failing test stays failed, whatever it prints', async () => {
  const w = world(); w.write('tests.sh', 'echo "x: command not found"; exit 1\n'); claude(w).ask('x').bash('bash ./tests.sh', { exit: 1, output: 'no' }).save(); await w.run('rescue'); assert.match((await w.run('check', '--rerun')).out, /run again now: failed/);
});
test('PowerShell: a missing or blocked command is unknown', { skip: !HAS_SQLITE || !win }, async () => {
  const w = world(), s = await opencode(w); s.ask('x').shell('.\\packages\\web\\scripts\\run-tests.ps1', 0, '').close(); await w.run('rescue'); const t = (await w.check('--rerun')).get('test'); assert.equal(t.status, 'unknown'); assert.match(t.evidence, /not found or not allowed/);
});
test('a finished subagent is no problem; two open ones are both named', async () => {
  const w = world(), c = claude(w).ask('x'); c.result(c.use('Task', { description: 'one' }), 'done'); c.say('Going on.'); c.use('Task', { description: 'two' }); c.use('Task', { description: 'three' }); c.save(); await w.run('rescue');
  assert.deepEqual(w.handoff().problems, []); assert.deepEqual(w.handoff().statements.filter((s) => /subagent/.test(s.text)).map((s) => s.quote), ['two', 'three']);
});
test('a newer session with only a command of the user does not hide the work', async () => {
  const w = world(); claude(w, { start: Date.now() - 7200e3 }).ask('The task').bash('ls').limit().save(); const n = claude(w, { id: '22222222-2222-3333-4444-555555555555' }); n.rec('user', { message: { role: 'user', content: '<bash-input>git status</bash-input>' } }); n.rec('user', { message: { role: 'user', content: '<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>' } }); n.save();
  await w.run('rescue'); assert.ok(statement(w, 'request', /The task/)); assert.equal(w.handoff().session.id, '11111111-2222-3333-4444-555555555555');
});
test('after an undo, check does not say the session went on', opt, async () => {
  const w = world(), s = await opencode(w); s.ask('Task A').say('Done.').ask('Task B').say('Next B.'); const id = s.db.prepare('SELECT id FROM session_message ORDER BY seq LIMIT 1 OFFSET 2').get().id;
  s.db.exec('ALTER TABLE session_v2 ADD COLUMN revert TEXT'); s.db.prepare('UPDATE session_v2 SET revert=?').run(JSON.stringify({ messageID: id })); s.close(); await w.run('rescue'); assert.match((await w.check()).get('session').evidence, /nothing was recorded in it after/);
});
test('a busy database is read every time', opt, async () => {
  const w = world(), s = await opencode(w); s.ask('x').close();
  const p = spawn(process.execPath, ['--input-type=module', '-e', "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1], { timeout: 5000 }); db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=3'); console.log('ready'); for (let i = 0; ; i++) { db.exec(`UPDATE session_v2 SET title='${i}'`); if (i % 50 === 0) db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); }", s.file], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((ok) => p.stdout.once('data', ok)); await reader.ready();
  try { for (const end = Date.now() + 1500; Date.now() < end;) { const problems = [], found = reader.find({ accepts: () => true, env: w.env, problems }); assert.equal(found.length, 1, problems.join()); } } finally { p.kill('SIGKILL'); await new Promise((ok) => p.once('close', ok)); }
});
