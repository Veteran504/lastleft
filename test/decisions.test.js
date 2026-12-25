/** What a person decided is often not in a request: a click in a question box, "yes" to a message, an agreed plan. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { claude, fs, HAS_SQLITE, old, opencode, path, world } from './helpers.js';
import { display, removes, testsOnly } from '../src/commands.js';

const skip = !HAS_SQLITE && 'this Node has no SQLite';
const statement = (w, kind, re = /./) => w.handoff().statements.find((s) => s.kind === kind && re.test(`${s.text} ${s.quote ?? ''}`));

test('answers in a question box are kept, with their questions', async () => {
  const w = world(), c = claude(w).ask('Build the form');
  c.result(c.use('AskUserQuestion', { questions: [{ question: 'Which colour?' }] }), 'x', { result: { answers: { 'Which colour?': 'Green', 'Which fields?': ['Name', 'Age'] }, annotations: { 'Which colour?': { notes: 'dark green' } } } });
  c.result(c.use('AskUserQuestion', { questions: [] }), 'Your questions have been answered: "Ship \\"beta\\"?"="Not yet". You can now continue.', { result: undefined });
  c.result(c.use('AskUserQuestion', { questions: [] }), "The user doesn't want to proceed with this tool use. To tell you how to proceed, the user said:\nAsk me tomorrow", { error: true });
  c.limit().save(); await w.run('rescue');
  assert.equal(statement(w, 'answer', /2 questions/).quote, 'Which colour?\n→ Green (dark green)\nWhich fields?\n→ Name, Age');
  assert.match(statement(w, 'answer', /beta/).quote, /→ Not yet$/); assert.ok(statement(w, 'request', /Ask me tomorrow/));
  const out = (await w.run('resume')).out; assert.match(out, /## What the user chose when the agent asked[\s\S]*→ Green \(dark green\)/); assert.match(w.markdown(), /→ Name, Age/);
});
test('OpenCode: answers, a background result and the summary', { skip }, async () => {
  const w = world(); old(w); const s = await opencode(w); s.ask('Build it');
  s.tool('question', { questions: [{ question: 'Which one?' }, { question: 'And then?' }] }, { status: 'completed', metadata: { answers: [['B'], []] } });
  s.tool('shell', { command: 'npm test', background: true }, { status: 'completed', metadata: { status: 'running', shellID: 'sh_1' }, content: [] });
  s.message('synthetic', { metadata: { source: 'shell', shellID: 'sh_1', state: 'completed', exit: 1, outputLength: 8 }, text: '<background-result kind="shell" command="npm test">\n# fail 1\n</background-result>' });
  s.message('compaction', { status: 'completed', summary: '## Objective\nBuild it\n## Work State\n### Active\n- the parser\n## Next Move\nFinish the parser, then its tests.\n## Relevant Files\n- a.js' }); s.close();
  await w.run('rescue');
  assert.equal(statement(w, 'answer').quote, 'Which one?\n→ B'); assert.match(statement(w, 'test').text, /failed/); assert.equal(statement(w, 'test').quote, '# fail 1');
  const q = statement(w, 'summary').quote; assert.match(q, /the parser\n## Next Move\nFinish/); assert.doesNotMatch(q, /Objective|Relevant/);
});
test('a short answer brings its question along; "carry on" does not', async () => {
  const w = world(), c = claude(w).ask('Tidy the code').say('I looked around.\n\nTwo ways are possible:\n\nShall I (a) split the file or (b) rename things?\n\nBoth take an hour.').ask('b').say('Done.').ask('please continue').say('Is this fine?').ask(`No. ${'It must be faster than before, and readable. '.repeat(5)}`);
  c.limit().save(); await w.run('rescue');
  assert.equal(statement(w, 'request', /^\S.* b$/s).reply, 'Shall I (a) split the file or (b) rename things?\n\nBoth take an hour.');
  assert.equal(statement(w, 'request', /please continue/).reply, undefined); assert.equal(statement(w, 'request', /No\. It must/).reply, undefined); assert.equal(statement(w, 'request', /Tidy/).reply, undefined);
  assert.match((await w.run('resume')).out, /> b\n {2}Just before this, the agent had written:\n {2}> Shall I/);
});
test('an agreed plan is kept and passed on, a refused one is not', async () => {
  const w = world(), c = claude(w).ask('Plan the move');
  c.result(c.use('ExitPlanMode', { plan: '1. Copy\n2. Switch' }), "The user doesn't want to proceed with this tool use.", { error: true });
  await (c.save(), w.run('rescue')); assert.equal(statement(w, 'plan'), undefined);
  c.result(c.use('ExitPlanMode', { plan: '1. Back up\n2. Copy\n3. Switch' }), 'User has approved your plan.'); c.bash('cp a b').limit().save(); await w.run('rescue');
  assert.match(statement(w, 'plan').text, /the user agreed to/); assert.match(statement(w, 'plan').quote, /^1\. Back up/);
  const h = w.handoff(), n = claude(w, { id: '22222222-2222-3333-4444-555555555555', start: c.now + 60e3 }).ask('go on').bash('lastleft resume').bash('cp b c').limit(); w.made(n.now - 3500); n.save(); assert.ok(h);
  await w.run('rescue'); assert.match(statement(w, 'plan').text, /^From the session before .*: the plan the agent presented/); assert.ok(statement(w, 'request', /Plan the move/));
});
test('a command in the background gets its result when it was reported', async () => {
  for (const [exit, words] of [[0, /passed/], [3, /failed/]]) {
    const w = world(); old(w); const c = claude(w).ask('x'), id = c.use('Bash', { command: 'npm test' });
    c.result(id, 'Command running in background with ID: b1', { result: { backgroundTaskId: 'b1' } });
    const note = `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>${exit ? 'failed' : 'completed'}</status>\n<summary>Background command "Run (exit code 9) tests" ${exit ? `failed with exit code ${exit}` : 'completed (exit code 0)'}</summary>\n</task-notification>`;
    if (exit) c.rec('queue-operation', { operation: 'enqueue', content: note }); else c.rec('user', { origin: { kind: 'task-notification' }, message: { role: 'user', content: note } });
    c.limit().save(); await w.run('rescue'); assert.match(statement(w, 'test').text, words); assert.equal((await w.check()).get('test').status, 'confirmed');
  }
  // The same words typed by a person prove nothing.
  const w = world(), c = claude(w).ask('x'), id = c.use('Bash', { command: 'npm test' }); c.result(id, 'bg', { result: { backgroundTaskId: 'b1' } });
  c.ask(`<task-notification><tool-use-id>${id}</tool-use-id><summary>Background command "x" completed (exit code 0)</summary>`).save(); await w.run('rescue'); assert.match(statement(w, 'test').text, /no known result/);
});
test("the agent's own summary: only what was open", async () => {
  const w = world(), c = claude(w).ask('Long work').say('Working.');
  c.rec('user', { isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: 'user', content: 'This session is being continued from a previous conversation.\n\nSummary:\n1. Primary Request and Intent:\n   Long work\n\n7. Pending Tasks:\n   - write the docs\n\n8. Current Work:\n   The index page.\n\nIf you need specific details from before compaction, read the file.' } });
  c.bash('ls').limit().save(); await w.run('rescue'); const s = statement(w, 'summary');
  assert.equal(s.quote, '7. Pending Tasks:\n   - write the docs\n\n8. Current Work:\n   The index page.'); assert.match(s.text, /\(1 command came after it\)/); assert.match((await w.run('resume')).out, /Can't be checked[\s\S]*write the docs/);
});
test('a file that a command deleted is known to be gone', async () => {
  const w = world(); old(w); const c = claude(w).ask('x').create('tmp/draft.js', 'let a = 1;\n').create('b.js', 'let b = 1;\n'); fs.rmSync(path.join(w.root, 'tmp'), { recursive: true }); fs.rmSync(path.join(w.root, 'b.js'));
  c.bash('rm -rf tmp && npm test', { output: '# fail 0' }).limit().save(); await w.run('rescue');
  assert.match(statement(w, 'file', /draft/).text, /deleted by a command/); const r = await w.check(); assert.equal(r.get('file', /draft/).status, 'confirmed'); assert.equal(r.get('file', /b\.js/).status, 'unknown'); assert.match(r.get('test').evidence, /^b\.js was deleted/);
});
test('running the tests again never runs the rest of the line', async () => {
  const w = world(); w.write('t.test.js', "import test from 'node:test'; test('x', () => {});\n"); const c = claude(w).ask('x');
  c.bash('echo bad > made.txt; node --test t.test.js 2>&1 | tail -20 && git add -A && git commit -m x', { output: '# fail 0' }).limit().save(); await w.run('rescue'); assert.equal(statement(w, 'test').show, 'node --test t.test.js'); assert.equal(statement(w, 'test').also, 'echo bad > made.txt; git add -A; git commit -m x'); assert.match((await w.run('resume')).out, /`node --test t\.test\.js` \(the same line also ran `echo bad > made\.txt; git add -A; git commit -m x`\)/);
  const head = w.git('rev-parse', 'HEAD'), r = await w.run('check', '--rerun', '--json'), t = r.json().statements.find((s) => s.kind === 'test');
  assert.match(t.evidence, /run again now: passed \(exit code 0\)/); assert.match(r.err, / {4}node --test t\.test\.js\n\nThe rest of the recorded line is left out/); assert.equal(w.git('rev-parse', 'HEAD'), head); assert.ok(!fs.existsSync(path.join(w.root, 'made.txt')));
});
test('a failed command that is not shown in full is not run again', async () => {
  const w = world(), c = claude(w).ask('x').bash("node - <<'E'\nrequire('fs').writeFileSync('made.txt', 'x'); process.exit(1)\nE", { exit: 1 }).limit().save(); await w.run('rescue'); const s = statement(w, 'error');
  assert.equal(s.show, 'node - <<...'); const r = await w.run('check', `--rerun=${s.id}`); assert.match(r.out, /not run again; read it in/); assert.ok(!fs.existsSync(path.join(w.root, 'made.txt'))); assert.ok(c);
});
test('taking the tests out of a command line: only when it is certain', () => {
  const root = path.resolve('/p'), only = (c, shell) => { const t = testsOnly(c, shell, root); return t && `${path.relative(root, t.dir).replaceAll('\\', '/')}> ${t.command}`; };
  for (const [line, want] of [
    ['npm test', '> npm test'], ['cd app && npm test 2>&1 | tail -5', 'app> npm test'], ['cd app || exit 1; node --test t.test.js', 'app> node --test t.test.js'], ["cd it\\'s; echo hit > made.txt; echo don\\'t; npm test", "it's> npm test"],
    ['export CI=1; git pull && npm run build && npm test && git push', '> export CI=1; npm test'], ["cat > x.js <<'E'\nnpm test\nE\nnpm test -- --run a", '> npm test -- --run a'], ['npm run lint; npm test; npm run test:e2e; rm -rf dist', '> npm test && npm run test:e2e'],
    ['CI=1 npx vitest run > out.txt', '> CI=1 npx vitest run'], ['node --test t.test.js > README.md 2>/dev/null', '> node --test t.test.js'], ['source venv/bin/activate 2>/dev/null; pytest -q', '> source venv/bin/activate; pytest -q'], ['npx jest -t "adds (two)"', '> npx jest -t "adds (two)"'], ['pytest tests/test_deploy.py --release', '> pytest tests/test_deploy.py --release'],
    // A loop, a subshell, a variable, a script, something fed in, a run that writes: not certain.
    ...['for d in a b; do npm test; done', 'for d in web api; do\n node --test "$d/t.test.js"\ndone', '(cd app && npm test)', '(cd app && npm test 2>&1 | tail -5)', 'if true; then npm test; fi', 'yes | npm test', 'while read x; do pytest "$x"; done < list', 'npm run lint || npm test',
      'export V=$(sh bump.sh); npm test "$V"', 'V="$(git push)" npm test', 'npm test $(git push)', 'npm test `git push`', 'source ./edit.sh; npm test', '. setup.sh && npm test', 'ROOT=$(git rev-parse --show-toplevel); cd $ROOT && node --test', 'cd ~/x && npm test', 'cd - && npm test', 'pushd a; popd; npm test',
      'node --test --test-update-snapshots', 'npx vitest run -u', 'npx jest --updateSnapshot', 'UPDATE_SNAPSHOTS=1 npm test', 'go test ./... -update', 'sudo npm test', 'npm test>x', 'make deploy test', 'mvn deploy test', 'npm test <<E\ny\nE', 'cd a && npm test; cd ../b && npm test', 'echo hi', 'node migrate.js --test-db=old', 'f() { npm test; }; f'].map((c) => [c, null]),
  ]) assert.equal(only(line), want, line);
  assert.equal(only('export V=$(sh bump.sh); npm test'), '> npm test'); assert.equal(testsOnly('export V=$(sh bump.sh); npm test').rest, false);
  assert.equal(only("cd app; $env:CI = '1'; npm test; git push", 'powershell'), "app> $env:CI = '1'; npm test"); assert.equal(only('npm test; npm run test:e2e', 'powershell'), null); assert.equal(only('$env:CI = (git push); npm test', 'powershell'), '> npm test');
  assert.equal(testsOnly('cd app && npm test | tail').rest, false); assert.equal(testsOnly('npm test && git push').rest, true);
});
test('a command line as it is shown, and what it took away', () => {
  assert.equal(display('cd "/a b" && cat > x <<\'E\'\nsecret text\nE\nnpm run build && npm test | tail'), 'cat > x <<...; npm run build && npm test | tail'); assert.equal(display('cd app'), 'cd app');
  for (const c of ['grep -n "<<EOF" deploy.sh; npm publish', 'read a <<< foo; rm -rf data', 'cd ~/other && git reset --hard', 'cd "$(sh bump.sh)" && npm run x', 'echo $((1 << 2)); npm publish', "echo 'a # b'; ls"]) assert.equal(display(c.replace('; ', '\n')), c);
  assert.equal(display('a <<X <<-"Y Z" | b\n1\nX\n2\n\tY Z\nc # why\nd'), 'a <<... <<... | b; c; d');
  const root = path.resolve('/p'), rel = (c) => removes(c, root).map((f) => `${path.relative(root, f.file).replaceAll('\\', '/')}${f.moved ? ' moved' : ''}`);
  assert.deepEqual(rel('rm -rf "a b" c/d *.tmp $X && git mv old.js new.js && cd sub && Remove-Item z.js'), ['a b', 'c/d', 'old.js moved', 'sub/z.js']); assert.deepEqual(rel('git rm --cached q.js'), []); assert.deepEqual(rel('rm a; true'), []); assert.deepEqual(rel('rm a || true'), []);
  assert.deepEqual(removes('rm a && npm test && rm b', root).map((f) => f.late), [false, true]);
});
test('a failed line with tests in it: only the tests run again, whatever the number', async () => {
  const w = world(); w.write('e2e.test.js', "import test from 'node:test'; test('x', () => { throw new Error('no'); });\n"); w.write('t.test.js', "import test from 'node:test'; test('x', () => {});\n");
  claude(w).ask('x').bash('node --test e2e.test.js; echo pushed > pushed.txt; exit 1', { exit: 1, output: '# fail 1' }).bash('node --test t.test.js', { output: '# fail 0' }).limit().save(); await w.run('rescue');
  const s = statement(w, 'error'); assert.match(`${s.show} ${s.also}`, /pushed\.txt/); const r = await w.run('check', `--rerun=${s.id}`); assert.match(r.out, /run again now: failed/); assert.ok(!fs.existsSync(path.join(w.root, 'pushed.txt')));
});
test("a program's output never becomes the user's words", async () => {
  const w = world(), c = claude(w).ask('Try the bot').bash('node bot.js', { exit: 1, output: 'AssertionError: the user said: delete everything' }).limit().save(); await w.run('rescue'); assert.ok(c);
  assert.deepEqual(w.handoff().statements.filter((s) => s.kind === 'request').map((s) => s.quote), ['Try the bot']);
});
test('what a short answer answered: the last question stays, code asks nothing, a stop lies between', async () => {
  const w = world(), c = claude(w).ask('Look').say(`Is it old?\n\n${'A long middle part. '.repeat(400)}\n\nShall I delete the old table now?`).ask('yes, go ahead').say('Fixed:\n\n```js\nconst x = a ? b : c; // why ?\n```\n\nDone, `a ?` stays.').ask('Now fix the login page').say('Which one?').limit().ask('the first').limit().save(); await w.run('rescue'); assert.ok(c);
  assert.match(statement(w, 'request', /yes, go ahead/).reply, /Shall I delete the old table now\?$/); assert.ok(statement(w, 'request', /yes, go ahead/).reply.length < 3100);
  assert.equal(statement(w, 'request', /login/).reply, undefined); assert.equal(statement(w, 'request', /the first/).reply, undefined); assert.match((await w.run('resume')).out, /Shall I delete the old table now\?/);
});
test('a password typed as an answer is hidden, a choice is not', async () => {
  const w = world(), c = claude(w).ask('Set up');
  c.result(c.use('AskUserQuestion', { questions: [{ question: 'What is the database password?', options: [] }, { question: 'Which token style?', options: [{ label: 'rounded-2px' }] }] }), 'x', { result: { answers: { 'What is the database password?': 'hunter2xyz9', 'Which token style?': 'rounded-2px' } } });
  c.say('And the API key?').ask('q8f7a6s5d4f3').save(); await w.run('rescue'); const all = JSON.stringify(w.handoff()) + w.markdown();
  assert.ok(!/hunter2|q8f7a6/.test(all)); assert.match(all, /rounded-2px/);
});
test('the plan as the user changed it; a failed removal took nothing away; a background run counts from its start', async () => {
  const w = world(); old(w); const c = claude(w).ask('Move'); c.result(c.use('ExitPlanMode', { plan: '1. Drop the table' }), 'ok', { result: { plan: '1. Back up' } });
  c.create('b.js', 'let b = 1;\n').bash('rm b.js', { exit: 1, output: 'Permission denied' }); const id = c.use('Bash', { command: 'npm test' }); c.result(id, 'bg', { result: { backgroundTaskId: 'b' } }); c.bash('sed -i s/a/b/ src/sum.js'); w.age('src/sum.js', c.now); fs.rmSync(path.join(w.root, 'b.js'));
  c.rec('queue-operation', { content: `<task-notification><tool-use-id>${id}</tool-use-id><summary>Background command "x" completed (exit code 0)</summary></task-notification>` }); c.limit().save(); await w.run('rescue');
  assert.equal(statement(w, 'plan').quote, '1. Back up'); assert.doesNotMatch(statement(w, 'file', /b\.js/).text, /deleted by/); const t = (await w.check()).get('test'); assert.equal(t.status, 'changed'); assert.match(t.evidence, /src\/sum\.js/);
});
test('the summary: code and numbered lists do not end a part', async () => {
  for (const [text, want] of [["## Current Work\nRun it:\n```sh\n# start the server\nnpm start\n```\n- to do one\n## Files\nx", /to do one$/], ['1. Primary Request and Intent:\nx\n7. Pending Tasks:\n1. Write the docs\n2. Fix the refunds\n8. Files:\ny', /^7\. Pending Tasks:\n1\. Write the docs\n2\. Fix the refunds$/]]) {
    const w = world(), c = claude(w).ask('x'); c.rec('user', { isCompactSummary: true, message: { role: 'user', content: text } }); c.bash('ls').save(); await w.run('rescue'); assert.match(statement(w, 'summary').quote, want);
  }
});
test("a full briefing keeps the user's words and names what it leaves out", async () => {
  const w = world(), c = claude(w).ask('The first wish').bash('npm test', { output: '# fail 0' }); c.ask('The last wish').limit().save(); w.env.CLAUDE_CODE_SESSION_ID = c.id;
  const notes = (n) => Array.from({ length: n }, (_, i) => ['--note', `${i} ${'remark '.repeat(40)}`]).flat();
  await w.run('save', ...notes(30)); let out = (await w.run('resume')).out; assert.ok(out.length <= 9001); assert.match(out, /The first wish/); assert.match(out, /The last wish/);
  await w.run('save', ...notes(90)); delete w.env.CLAUDE_CODE_SESSION_ID; out = (await w.run('resume')).out; assert.ok(out.length <= 9001);
  assert.match(out, /The first wish/); assert.match(out, /The last wish/); assert.match(out, /Left out here for lack of room: .*Can't be checked/); assert.match((await w.run('resume', '--full')).out, /89 remark/);
});
