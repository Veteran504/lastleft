/** Cases found by someone who used the tool for the first time. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { claude, fs, HAS_SQLITE, old, opencode, path, world } from './helpers.js';
import { covers, essence, isProbe, testOutcome } from '../src/commands.js';
import { redact } from '../src/redact.js';
import { nextStep } from '../src/build.js';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.js';

const H = 3600e3, TASK = 'Build an invoice importer: never delete rows, use Decimal';
const quotes = (w, kind = 'request') => w.handoff().statements.filter((s) => s.kind === kind).map((s) => s.quote);

test('a handoff after a handoff still knows the task, its notes and its files', { skip: !HAS_SQLITE }, async () => {
  const w = world(); old(w); const a = claude(w, { start: Date.now() - 5 * H }).ask(TASK).create('src/import.js', 'export const a = 1;\n').say('Next, the tests.').limit().save();
  w.env.CLAUDE_CODE_SESSION_ID = a.id; await w.run('save', '--dead-end', 'csv-parse is too slow'); delete w.env.CLAUDE_CODE_SESSION_ID; w.made(Date.now() - 3 * H);
  const o = await opencode(w, { start: Date.now() - 2 * H }); o.ask('Run `lastleft resume` and carry on from there.').shell('npx lastleft resume', 0, '# Briefing').edit('src/import.js', '= 1', '= 2').say('Half done.').close();
  await w.run('rescue');
  assert.deepEqual(quotes(w), [TASK, 'Run `lastleft resume` and carry on from there.']); assert.match(w.markdown(), /From the session before \(Claude Code/); assert.ok(quotes(w, 'note').includes('csv-parse is too slow'));
  const c = await w.check(); assert.equal(c.get('request', /invoice/).status, 'confirmed'); assert.match((await w.run('resume')).out, /What was asked, word for word[\s\S]*never delete rows/);
  await w.run('rescue'); assert.deepEqual(quotes(w), [TASK, 'Run `lastleft resume` and carry on from there.'], 'making it again changes nothing'); w.made(Date.now() - 1.5 * H);
  claude(w, { id: 'cccccccc-0000-0000-0000-000000000000', start: Date.now() - H }).ask('Run lastleft resume, please').bash('lastleft resume').bash('npm test').limit().save(); await w.run('rescue'); assert.equal(quotes(w)[0], TASK, 'also the third in a row');
});
test('hook: two cut-offs in a row, and the task is still there', async () => {
  const w = world(); old(w); claude(w, { start: Date.now() - 5 * H }).ask(TASK).create('src/a.js', 'export const a = 1;\n').limit().save();
  const start = async (id) => { let out = ''; await main(['hook'], { env: w.env, out: (s) => { out += s; }, err: () => {}, input: () => JSON.stringify({ session_id: id, cwd: w.root, hook_event_name: 'SessionStart', source: 'startup' }) }); return JSON.parse(out).hookSpecificOutput.additionalContext; };
  const id = 'dddddddd-0000-0000-0000-000000000000'; assert.match(await start(id), /never delete rows/); claude(w, { id, start: Date.now() - H }).ask('carry on').bash('npm test').limit().save();
  const t = await start('eeeeeeee-0000-0000-0000-000000000000'); assert.match(t, /never delete rows/); assert.match(t, /src\/a\.js: edited in the session before/);
});
test('an unrelated new session does not inherit the old task', async () => {
  const w = world(); old(w); claude(w, { start: Date.now() - 5 * H }).ask(TASK).bash('npm test').limit().save(); await w.run('rescue');
  claude(w, { id: 'ffffffff-0000-0000-0000-000000000000', start: Date.now() - H }).ask('Rename the project').bash('npm test').limit().save(); await w.run('rescue'); assert.deepEqual(quotes(w), ['Rename the project']);
});

test('a test whose name mentions errors is not a failed run', () => {
  const run = (command, output, exit = 0) => testOutcome({ command, output, exit, state: 'done' }).outcome;
  for (const [c, o] of [['npm test', '✓ shows 2 errors when empty (4 ms)\nTests: 5 passed, 5 total'], ['npx vitest run --reporter=verbose', ' ✓ src/a.test.js > lists 3 failed jobs 2ms\n Tests  4 passed (4)'], ['npx mocha', '  ✓ reports 1 failing item\n\n  3 passing (9ms)'], ['pytest -q', 'WARNING retried after 2 errors\n3 passed in 0.02s']]) { assert.equal(run(c, o), 'passed', c); assert.equal(run(`${c} | tail`, o), 'passed', `${c} | tail`); }
  for (const o of ['Tests: 1 failed, 4 passed, 5 total', ' Tests  1 failed | 3 passed (4)', '=== 1 failed, 3 passed in 0.12s ===', '2 errors in 0.10s', '  2 passing (3ms)\n  1 failing', '  1 failed\n  3 passed (2.1s)', 'FAIL\texample.com/x\t0.2s']) assert.equal(run('npm test | tail', o), 'failed', o);
  assert.equal(run('npm test', '# fail 2'), 'unknown', 'exit code and output disagree');
});
test('the confirmed list says what git says now, not then', async () => {
  const w = world(); old(w); claude(w).ask('go').edit('src/sum.js', 'a - b', 'a + b').save(); await w.run('rescue'); w.git('commit', '-qam', 'Fix');
  const o = (await w.run('resume')).out; assert.match(o, /src\/sum\.js: edited by the agent [^;]*; committed or unchanged in git/); assert.ok(!/sum\.js.*not committed/.test(o));
});
test('next step: only the last message counts, with the question at its end, in any language', () => {
  const at = (...t) => nextStep(t.flatMap((x) => (typeof x === 'string' ? [{ type: 'say', text: x }] : [x]))), cmd = { type: 'command' };
  let s = at("Now I'll commit the fix.", cmd, 'Committed. Everything you asked for is finished.'); assert.equal(s.stated, false); assert.match(s.text, /Everything you asked for/);
  s = at("I'll read the config first.", cmd, 'Redis or in memory.\n\nWhich one do you want?'); assert.match(s.text, /Redis[\s\S]*Which one/);
  s = at('Fertig.\n\nAls Nächstes schreibe ich die Tests.\n\nDanach die Doku.'); assert.match(s.text, /Als Nächstes[\s\S]*Doku/);
  s = at('Done with a.\n\nNext, I will write b.\n\nIs that fine?', cmd, { type: 'edit' }, { type: 'edit' }); assert.equal(s.stated, true); assert.match(s.text, /^Next, I will write b\.[\s\S]*fine\?$/); assert.equal(s.since, '1 command and 2 edits');
});
test('"Not resolved" holds failures, not answers and not what was solved in another form', async () => {
  const w = world(); old(w); const s = claude(w).ask('go'), fail = (c) => s.bash(c, { exit: 1, output: 'no' });
  fail('pytest tests/test_calc.py -x'); fail(`cd "${w.root}" && npm run build`); fail('npm run lint 2>&1 | tail -5'); for (const c of ['command -v poetry', 'python3 -c "import pandas"', 'git show HEAD:nope.js', 'sed -n 1,5p nope', 'node -e "require(\'x\')"']) fail(c); fail('npm run deploy');
  s.bash('pytest', { output: '3 passed in 0.1s' }).bash('npm run build').bash('npm run lint').save(); await w.run('rescue');
  assert.deepEqual(w.handoff().statements.filter((x) => x.kind === 'error').map((x) => x.command), ['npm run deploy']);
  assert.equal(essence('cd /x && FOO=1 npm run a 2>&1 | tail -3'), 'FOO=1 npm run a'); assert.equal(essence('S="C:/my folder"; cd "$S" && npm run a'), 'npm run a'); assert.ok(covers('npm test', 'npm test -- a.test.js')); assert.ok(!covers('npm run test:unit', 'npm run test:e2e')); assert.ok(isProbe('git status | head')); assert.ok(!isProbe('git push'));
});
test('old failures come last in the briefing, and are not called confirmed results', async () => {
  const w = world(); old(w); claude(w).ask('go').bash('npm run deploy', { exit: 1, output: 'denied' }).edit('src/sum.js', 'a - b', 'a + b').save(); await w.run('rescue');
  const o = (await w.run('resume')).out; assert.ok(o.indexOf('Failed earlier; files have changed since') > o.indexOf('What was asked')); const top = o.slice(0, o.indexOf('What was asked')); assert.ok(!top.includes('npm run deploy'));
});
test('requests with code and plain sentences stay readable', () => {
  for (const t of ['interface User { password: string; token: string | null }', 'const token = await getToken(user)', 'The password: field must stay required', 'token = req.body.token;', 'apiKey: process.env.KEY', 'password: String,', 'def login(password: str, token: Optional[str])', 'secret: true', 'password = hash(input)']) assert.equal(redact(t), t);
  for (const t of ['password: correcthorse', 'token=abcd1234efgh', 'password = hunter22', "password: 'hunter22'", 'API_KEY=qwertzuiop', 'secret: x9$kd!2']) assert.match(redact(t), /\[hidden\]/, t);
});
test('the first request is always listed, short replies give way, and what is left out is counted', async () => {
  const w = world(), s = claude(w).ask(TASK); for (const t of ['yes', 'ok go on', 'continue', 'Also add a dry-run option that prints the rows', 'yes', 'fine', 'no', 'go', 'and now the docs']) s.ask(t);
  for (let i = 0; i < 8; i++) s.bash(`npm run job${i}`, { exit: 1, output: 'x' }); s.save(); const r = await w.run('rescue');
  const q = quotes(w); assert.equal(q[0], TASK); assert.ok(q.some((x) => /dry-run/.test(x))); assert.equal(q.at(-1), 'and now the docs'); assert.equal(q.length, 5); assert.match(r.out, /5 more requests in the session are not listed/); assert.match(r.out, /3 earlier failed commands are not listed/);
});
test('an answered question does not hide the work, and the other sessions are named', { skip: !HAS_SQLITE }, async () => {
  const w = world(); old(w); claude(w, { start: Date.now() - 5 * H }).ask(TASK).bash('npm test', { exit: 1, output: '# fail 2' }).say('Two tests fail.').save(); (await opencode(w, { start: Date.now() - H })).ask('What does sum do?').say('It adds.').close();
  const r = await w.run('rescue'); assert.equal(quotes(w)[0], TASK); assert.match(r.out, /only answered a question/); assert.match(r.out, /ses_made0up1 .*OpenCode: What does sum do\?/);
});
test('resume keeps to 9,000 characters, --full shows all', async () => {
  const w = world(), s = claude(w); for (let i = 0; i < 5; i++) s.ask(`Log ${i}\n${'2026-12-25 ERROR something long happened here\n'.repeat(90)}`); s.save(); await w.run('rescue');
  assert.ok((await w.run('resume')).out.length <= 9001); assert.ok((await w.run('resume', '--full')).out.length > 15000);
});
test('several packages: every folder has its own last test run, and it is named', async () => {
  const w = world(); for (const p of ['api', 'web']) w.write(`packages/${p}/a.js`, 'x\n'); old(w);
  claude(w).ask('go').bash(`cd "${path.join(w.root, 'packages/api')}" && npm test`, { output: '# fail 0' }).bash(`cd "${path.join(w.root, 'packages/web')}" && npm test`, { exit: 1, output: '# fail 1' }).save(); await w.run('rescue');
  const t = w.handoff().statements.filter((x) => x.kind === 'test').map((x) => x.text); assert.equal(t.length, 2); assert.ok(t.some((x) => /in packages\/api passed/.test(x)) && t.some((x) => /in packages\/web failed/.test(x)));
});

// --- the review of 0.3.0 ---
const said = (output, command = 'npm test 2>&1 | tail') => testOutcome({ command, output, exit: 0, state: 'done' }).outcome;
test('any line that reports a failure wins, whichever runner wrote it', () => {
  for (const o of [' Test Files  1 failed | 3 passed (4)\n      Tests  12 passed (12)', 'Test Suites: 1 failed, 3 passed, 4 total\nTests:       12 passed, 12 total', ' Tests  4 passed (4)\n Errors  1 error', '  1 error was not a part of any test, see above for details\n  3 passed (2.1s)', '     Summary [   0.02s] 10 tests run: 9 passed, 1 failed, 0 skipped', 'FAILED | 3 passed | 1 failed (12ms)', '5 tests completed, 1 failed', 'web:test: Tests:       1 failed, 4 passed, 5 total', 'packages/api test: Tests  1 failed | 3 passed (4)', 'Test summary: total: 5, failed: 1, succeeded: 4', 'FAILURES!\nTests: 4, Assertions: 9, Failures: 1.', '6 examples, 1 failure', ' 3 pass\n 1 fail']) assert.equal(said(o), 'failed', o);
  for (const o of ['Test Files  4 passed (4)\n Tests  12 passed (12)', '10 tests run: 10 passed, 0 skipped', 'ok | 4 passed | 0 failed (12ms)', 'Test summary: total: 5, failed: 0, succeeded: 5', 'OK (4 tests, 9 assertions)', '6 examples, 0 failures', ' 3 pass\n 0 fail', '3 failed login attempts were simulated\nTests: 5 passed, 5 total', '7 passed (3.2s)']) assert.equal(said(o), 'passed', o);
  assert.equal(testOutcome({ command: 'npm run build && npm test', exit: 2, output: 'tsc: error', state: 'done' }).outcome, 'unknown'); assert.equal(testOutcome({ command: 'cd web && CI=1 npm test', exit: 1, output: '', state: 'done' }).outcome, 'failed');
});
test('when in doubt, a value is hidden', () => {
  for (const t of ['DB_PASSWORD=kR7x(9fQ2mLz', 'DB_PASSWORD=aB3[xK9#mQ7', 'PGPASSWORD=Kd(82jdQ psql', 'password: Summer(2024)!', 'DJANGO_SECRET_KEY=[f9#kd82jd', 'SECRET_KEY={kJ8#mQ2xLp', 'POSTGRES_PASSWORD: Sommerferien', 'client_secret: KjHgFdSaPoIuYtReWq', 'X-Api-Key: AbCdEfGhIjKlMnOpQrSt', 'password = correct.horse.battery', 'password: admin', 'password=string']) assert.match(redact(t), /\[hidden\]/, t);
});
test('a failure stays until the command is really seen to succeed', async () => {
  const listed = async (...runs) => { const w = world(), s = claude(w).ask('go'); for (const [c, exit, output = 'x'] of runs) s.bash(c, { exit, output }); s.save(); await w.run('rescue'); return w.handoff().statements.filter((x) => x.kind === 'error').map((x) => x.command); };
  for (const again of ['npm run build 2>&1 | tail -20', 'npm run build || echo failed', 'npm run build; echo done', 'npm run build > out.txt; echo "exit: $?"']) assert.deepEqual(await listed(['npm run build', 2], [again, 0]), ['npm run build'], again);
  assert.deepEqual(await listed(['npm run build', 2], ['npm run build 2>&1', 0]), []); assert.deepEqual(await listed(['npx tsc --noEmit && git diff --stat', 2], ['node -r dotenv/config scripts/migrate.js', 1], ['npm run db:migrate && node -e "require(1)"', 1], ['[ -f x ]', 1], ['git remote add origin x', 1]), ['npx tsc --noEmit && git diff --stat', 'node -r dotenv/config scripts/migrate.js', 'npm run db:migrate && node -e "require(1)"', 'git remote add origin x']);
  for (const [b, a] of [['pytest tests/unit', 'pytest tests/unit tests/integration'], ['npx jest --testPathPattern=auth', 'npx jest'], ['npm test --workspace=api', 'npm test'], ['mvn test -Dtest=Foo', 'mvn test'], ['go test -run=TestA ./...', 'go test ./...'], ['npx vitest run --project=api', 'npx vitest run'], ['pytest tests', 'pytest']]) assert.ok(!covers(b, a), `${b} covers ${a}`);
  for (const [b, a] of [['pytest', 'pytest tests/x.py -x'], ['npm test', 'npm test 2>&1'], ['go test ./...', 'go test ./... -run=TestA'], ['npm run test:unit', 'npm run test:unit -- a.js']]) assert.ok(covers(b, a), `${b} does not cover ${a}`);
});
test('hook: unrelated sessions after a briefing do not drag the old task along', async () => {
  const w = world(); old(w); claude(w, { start: Date.now() - 9 * H }).ask(TASK).create('src/import.js', 'export const a = 1;\n').limit().save(); let last = '';
  const start = async (id) => { let out = ''; await main(['hook'], { env: w.env, out: (s) => { out += s; }, err: () => {}, input: () => JSON.stringify({ session_id: id, cwd: w.root, hook_event_name: 'SessionStart', source: 'startup' }) }); last = out ? JSON.parse(out).hookSpecificOutput.additionalContext : null; return last; };
  await start('00000000-0000-0000-0000-000000000001'); claude(w, { id: '00000000-0000-0000-0000-000000000001', start: Date.now() - 5 * H }).ask('Rename the footer component').bash('npm test').limit().save();
  await start('00000000-0000-0000-0000-000000000002'); assert.match(last, /perhaps unrelated \(Claude Code[^)]*\): [^\n]*\n[^\n]*invoice importer/); assert.match(last, /Rename the footer/);
  claude(w, { id: '00000000-0000-0000-0000-000000000002', start: Date.now() - 3 * H }).ask('Fix the typo in the header').bash('npm test').limit().save(); await start('00000000-0000-0000-0000-000000000009'); assert.ok(!last.includes('invoice importer'), 'something unsure is passed on once only'); assert.match(last, /perhaps unrelated[^\n]*\n[^\n]*Rename the footer/);
  // a cancelled task, answered and ended: silence
  const v = world(); old(v); claude(v, { start: Date.now() - 9 * H }).ask(TASK).bash('npm test').limit().save(); claude(v, { id: '00000000-0000-0000-0000-000000000003', start: Date.now() - H }).ask('Forget that task. What does sum do?').say('It adds.').save(); let out = ''; await main(['hook'], { env: v.env, out: (s) => { out += s; }, err: () => {}, input: () => JSON.stringify({ session_id: 'x', cwd: v.root, hook_event_name: 'SessionStart', source: 'startup' }) }); assert.equal(out, '');
});
test('only the handoff that was really read is carried on, and notes are marked and used up', async () => {
  const w = world(); old(w); const a = claude(w, { start: Date.now() - 9 * H }).ask(TASK).bash('npm test').limit().save(); w.env.CLAUDE_CODE_SESSION_ID = a.id; await w.run('save', '--next', 'Finish refreshToken()', '--dead-end', 'cookies'); delete w.env.CLAUDE_CODE_SESSION_ID; w.made(Date.now() - 8 * H);
  const B = '00000000-0000-0000-0000-00000000000b', C = '00000000-0000-0000-0000-00000000000c'; claude(w, { id: B, start: Date.now() - 7 * H }).ask('Run lastleft resume and carry on').bash('npx --yes github:Veteran504/lastleft resume').bash('npm test').say('refreshToken() is finished.').save();
  claude(w, { id: C, start: Date.now() - 2 * H }).ask('Something else entirely').bash('grep -rn "lastleft resume" docs').bash('npm test').save(); await w.run('rescue'); assert.deepEqual(quotes(w), ['Something else entirely'], 'grep is not resume');
  await w.run('rescue', '--session', B); assert.equal(quotes(w)[0], TASK); assert.ok(!quotes(w).includes('Something else entirely')); assert.deepEqual(quotes(w, 'note'), ['cookies'], 'the used-up next step is gone'); assert.match(w.markdown(), /From the session before: Dead end/);
});
test('a damaged handoff never stops a new one', async () => {
  for (const bad of ['{"tool":"lastleft","format":1,"project":{},"problems":[],"statements":[null]}', '{"tool":"lastleft","format":1,"project":{},"problems":[],"statements":[],"priorFiles":{},"briefed":5,"session":{"id":"x"},"created":1}', '[]', 'null']) { const w = world(); claude(w).ask('go').bash('npx lastleft resume').save(); w.write('.lastleft/handoff.json', bad); const r = await w.run('rescue'); assert.equal(r.code, 0, `${bad}\n${r.err}`); }
});
test('a planning session counts as work; one that is passed over is mentioned in the handoff', { skip: !HAS_SQLITE }, async () => {
  const w = world(); old(w); claude(w, { start: Date.now() - 5 * H }).ask(TASK).bash('npm test').say('Done.').save(); const s = claude(w, { id: '00000000-0000-0000-0000-00000000000d', start: Date.now() - H }).ask('Plan the import'); for (let i = 0; i < 4; i++) s.result(s.use('Read', {}), 'text'); s.say('Next, I will write src/import.js.').save();
  await w.run('rescue'); assert.equal(quotes(w)[0], 'Plan the import');
  const v = world(); old(v); claude(v, { start: Date.now() - 5 * H }).ask(TASK).bash('npm test').say('Done.').save(); (await opencode(v, { start: Date.now() - H })).ask('What does sum do?').say('It adds.').close(); await v.run('rescue'); assert.match(v.markdown(), /a newer session \(OpenCode ses_made0up1\) was passed over/);
});

// --- the second look ---
test('every usual way of saying "go on" keeps the task; a doubtful one keeps it with a mark', async () => {
  for (const [say, sure] of [['pick up where you left off', 1], ['ok, continue', 1], ['Yes, go on with it', 1], ["Let's continue", 1], ['Can you carry on with that?', 1], ['Mach bitte weiter', 1], ['Do the next step', 1], ['Finish the footer redesign', 0], ['Continue button on checkout is misaligned', 0]]) {
    const w = world(); old(w); claude(w, { start: Date.now() - 9 * H }).ask(TASK).create('src/import.js', 'export const a = 1;\n').limit().save(); const id = '00000000-0000-0000-0000-0000000000aa';
    await main(['hook'], { env: w.env, out: () => {}, err: () => {}, input: () => JSON.stringify({ session_id: id, cwd: w.root, hook_event_name: 'SessionStart', source: 'startup' }) });
    claude(w, { id, start: Date.now() - H }).ask(say).create('test/import.test.js', 'x\n').limit().save(); await w.run('rescue'); assert.equal(quotes(w)[0], TASK, say); assert.equal(/perhaps unrelated/.test(w.markdown()), !sure, say);
  }
});
test('the handoff that was read: made in the same command, refreshed before reading again, or named with a path with spaces', async () => {
  for (const cmds of [['npx github:Veteran504/lastleft rescue && npx github:Veteran504/lastleft resume'], ['node "C:/Users/First Last/tools/lastleft/bin/lastleft.js" resume'], ['lastleft resume', 'lastleft rescue; lastleft resume']]) {
    const w = world(); old(w); claude(w, { start: Date.now() - 9 * H }).ask('OLD: translate the docs').bash('npm test').limit().save(); await w.run('rescue'); w.made(Date.now() - 8 * H);
    if (cmds.length > 1) { claude(w, { id: '00000000-0000-0000-0000-0000000000a1', start: Date.now() - 5 * H }).ask(TASK).bash('npm test').limit().save(); await w.run('rescue'); }
    const s = claude(w, { id: '00000000-0000-0000-0000-0000000000a2', start: Date.now() - H }).ask('Run it and carry on'); for (const c of cmds) s.bash(c); w.made(cmds[0].includes('First Last') ? Date.now() - 8 * H : s.now - 500); s.bash('npm test').save(); await w.run('rescue');
    assert.equal(quotes(w)[0], cmds.length > 1 ? TASK : 'OLD: translate the docs', cmds.join(' | ')); assert.equal(quotes(w).length, 2);
  }
});
test('runs that failed without a failed test', () => {
  for (const o of ['0 examples, 0 failures, 1 error occurred outside of examples', 'ℹ pass 3\nℹ fail 0\nℹ cancelled 1', 'Summary [ 0.1s] 10 tests run: 9 passed, 1 exec failed, 0 skipped', '  Tests:    1 failed, 4 passed (9 assertions)', '[ERROR] Tests run: 5, Failures: 1, Errors: 0, Skipped: 0']) assert.equal(said(o), 'failed', o);
  for (const o of ['5 examples, 0 failures, 2 pending', '[INFO] Tests run: 5, Failures: 0, Errors: 0, Skipped: 0', 'ℹ fail 0\nℹ cancelled 0']) assert.equal(said(o), 'passed', o);
  for (const [b, a] of [['go test ./...', 'go test -race ./...'], ['cargo test', 'cargo test --all-features'], ['pytest', 'pytest --runslow'], ['pytest', 'pytest -m slow'], ['npm test', 'npm test -- --coverage'], ['npx jest', 'npx jest --config jest.e2e.config.js'], ['npm test', 'npm test -w api']]) assert.ok(!covers(b, a), `${b} covers ${a}`);
  for (const [b, a] of [['pytest -q', 'pytest tests/test_a.py'], ['cargo test', 'cargo test my_case'], ['npx vitest run --reporter=dot', 'npx vitest run -t name']]) assert.ok(covers(b, a), `${b} does not cover ${a}`);
  assert.ok(!isProbe('find . -name x -delete'));
});
test('more places where secrets live', () => {
  for (const t of ['- name: DB_PASSWORD\n  value: Sup3rS3cret99', "ALTER ROLE app PASSWORD 'Sup3rS3cret99'", "CREATE USER a IDENTIFIED BY 'Sup3rS3cret99'", 'Passwort: Sup3rS3cret99', 'DB_PASSWORT=Sup3rS3cret99', 'Authorization: Token Sup3rS3cret99944b0911', 'APP_KEY=base64:Sup3rS3cret99=', 'RAILS_MASTER_KEY=Sup3rS3cret99', 'DefaultEndpointsProtocol=https;AccountKey=Sup3rS3cret99==', 'DB_PASSWORD=$up3rS3cret99', 'password: Summer(2024)']) assert.ok(!/S3cret99|Summer/.test(redact(t)), redact(t));
  for (const t of ['DB_PASSWORD=$DB_PASSWORD', 'password: ${DB_PASSWORD}', 'TOKEN=$(cat token.txt)', 'password: Field(default=None)', 'name: web\nvalue: 3', 'The token expired yesterday']) assert.equal(redact(t), t);
});
test('a plain question that reads files is still only a question; a plan is work', async () => {
  const make = async (last, tool = 'Read') => { const w = world(); old(w); claude(w, { start: Date.now() - 5 * H }).ask(TASK).bash('npm test').limit().save(); const s = claude(w, { id: '00000000-0000-0000-0000-0000000000b1', start: Date.now() - H }).ask('What does sum do?'); for (let i = 0; i < 4; i++) s.result(s.use(i ? tool : 'Read', {}), 'text'); s.say(last).save(); await w.run('rescue'); return quotes(w)[0]; };
  assert.equal(await make('It adds two numbers.'), TASK); assert.equal(await make('Next, I will write src/import.js.'), TASK, 'work that was cut off comes before a plan'); assert.equal(await make('Here is the plan.', 'ExitPlanMode'), 'What does sum do?');
});
test('a chained line that ended well clears every part of it', async () => {
  const w = world(); claude(w).ask('go').bash('npm run lint', { exit: 1, output: 'x' }).bash('npm run lint && npm run build').save(); await w.run('rescue'); assert.equal(w.handoff().statements.filter((x) => x.kind === 'error').length, 0);
});

// --- the release check ---
test('a failed "check && test" line is never lost', async () => {
  const listed = async (...runs) => { const w = world(), s = claude(w).ask('go'); for (const [c, exit, output = 'x'] of runs) s.bash(c, { exit, output }); s.save(); await w.run('rescue'); return w.handoff().statements.filter((x) => x.kind === 'error').map((x) => x.command); };
  for (const line of ['npx tsc --noEmit && npm test', 'npm run lint && npm test', 'npm ci && npm test', 'npm test && npm run build']) {
    assert.deepEqual(await listed(['npm test', 0, '# fail 0'], [line, 2, 'error TS2322'], ['npm test', 0, '# fail 0']), [line], line);
    assert.deepEqual(await listed(['npm test', 0, '# fail 0'], [line, 2, 'error TS2322'], [line, 0, '# fail 0']), [], line);
  }
  assert.deepEqual(await listed(['npm run lint', 1], ['npm run lint && npm test', 0, '# fail 0']), []); assert.deepEqual(await listed(['npx tsc --noEmit && npm test', 2], ['npx tsc --noEmit', 0], ['npm test', 0, '# fail 0']), []);
});
test('a good summary with trouble after it is not a pass', () => {
  for (const o of ['[INFO] Tests run: 5, Failures: 0, Errors: 0, Skipped: 0\n[INFO] BUILD FAILURE', 'Tests:       5 passed, 5 total\nnpm error Lifecycle script `test` failed with error', 'packages/a test: Tests  4 passed (4)\n ELIFECYCLE  Test failed.']) assert.equal(said(o), 'unknown', o);
  assert.equal(said('ok  \tacme/a\t0.2s\n--- FAIL: TestB (0.00s)'), 'failed');
});
test('labels in quotes are not a wish to go on; reading HANDOFF.md is', async () => {
  const start = (w, id) => main(['hook'], { env: w.env, out: () => {}, err: () => {}, input: () => JSON.stringify({ session_id: id, cwd: w.root, hook_event_name: 'SessionStart', source: 'startup' }) }), id = '00000000-0000-0000-0000-0000000000c1';
  for (const say of ['The "Proceed to checkout" button does nothing, fix it', 'Add a "Continue with Google" login button to the start page']) { const w = world(); old(w); claude(w, { start: Date.now() - 9 * H }).ask(TASK).bash('npm test').limit().save(); await start(w, id); claude(w, { id, start: Date.now() - H }).ask(say).bash('npm test').limit().save(); await w.run('rescue'); assert.match(w.markdown(), /perhaps unrelated/, say); }
  for (const how of ['ask', 'read', 'cat']) { const w = world(); old(w); claude(w, { start: Date.now() - 9 * H }).ask(TASK).bash('npm test').limit().save(); await w.run('rescue'); w.made(Date.now() - 8 * H); const s = claude(w, { id, start: Date.now() - H }).ask(how === 'ask' ? 'Read .lastleft/HANDOFF.md and do it' : 'Look at the handoff'); if (how === 'read') s.result(s.use('Read', { file_path: path.join(w.root, '.lastleft', 'HANDOFF.md') }), 'x'); s.bash(how === 'cat' ? 'cat .lastleft/HANDOFF.md' : 'npm test').limit().save(); await w.run('rescue'); assert.equal(quotes(w)[0], TASK, how); }
});
test('hiding stays fast on very long lines', () => {
  for (const t of ['token: abc.def(gh ij)\n'.repeat(45000), 'ab12'.repeat(60000), 'some_snake_case_name_'.repeat(12000), '"password":"'.repeat(20000)]) { const at = Date.now(); redact(t); assert.ok(Date.now() - at < 3000, `${Date.now() - at} ms for ${t.slice(0, 20)}`); }
  for (const t of ['https://hooks.slack.com/services/' + 'T0/B0/abcDEF123456', 'SG.' + 'a1'.repeat(11) + '.' + 'b2'.repeat(20), 'whsec_' + 'A1b2'.repeat(8), '**Password:** Sup3rS3cret99']) assert.match(redact(t), /\[hidden\]/, t);
});

test('a reader that closes the pipe early gets no crash', async () => {
  const w = world(), c = claude(w); for (let i = 0; i < 5; i++) c.ask(`Log ${i}\n${'something long happened here\n'.repeat(400)}`); c.save(); await w.run('rescue');
  const p = spawn(process.execPath, [fileURLToPath(new URL('../bin/lastleft.js', import.meta.url)), 'resume', '--full'], { cwd: w.root, env: { ...process.env, ...w.env, CLAUDE_CONFIG_DIR: '', XDG_DATA_HOME: '' } });
  let err = ''; p.stderr.on('data', (d) => { err += d; }); p.stdout.once('data', () => p.stdout.destroy()); await new Promise((ok) => p.on('close', ok)); assert.equal(err, '');
});
