/** Cases found by review: each one was once a wrong or leaking statement. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { claude, fs, HAS_SQLITE, old, opencode, path, world } from './helpers.js';
import { redact } from '../src/redact.js';
import { testOutcome, analyse } from '../src/commands.js';
import { nextStep } from '../src/build.js';

test('two projects whose names share one session folder are kept apart', async () => {
  const w = world(), a = claude(w, { start: Date.now() - 9000e3 }).ask('mine').save();
  const b = claude(w, { id: 'dddddddd-0000-0000-0000-000000000000', cwd: path.join(w.base, 'my-project') }).ask('OTHER project').save();
  assert.equal(a.dir, b.dir);
  await w.run('rescue');
  assert.equal(w.handoff().statements.find((s) => s.kind === 'request').quote, 'mine');
});
test('a key is hidden even when only its end would be shown', async () => {
  const w = world(), line = 'MIIEowIBAAKCAQEA7bq' + 'x9Zk'.repeat(11) + 'A', key = `-----BEGIN RSA PRIVATE KEY-----\n${Array(20).fill(line).join('\n')}\n-----END RSA PRIVATE KEY-----`;
  claude(w).ask('go').bash('node deploy.js', { exit: 1, output: key }).bash('tail -5 k.pem; false', { exit: 1, output: `${line}\n${line}\nabc=\n-----END RSA PRIVATE KEY-----` }).save();
  await w.run('rescue');
  assert.ok(!(w.markdown() + JSON.stringify(w.handoff())).includes(line.slice(0, 30)));
});
test('output of a command that is run again is cleaned in JSON too', async () => {
  const w = world(); w.write('x.test.mjs', "console.log('API_TOKEN=hunter22abcdef'); process.exit(1)\n"); old(w);
  claude(w).ask('go').bash('node x.test.mjs').save(); await w.run('rescue');
  const r = await w.run('check', '--rerun', '--json');
  assert.ok(!r.out.includes('hunter22')); assert.match(r.out, /run again now: failed/);
});
test('a file deleted at an unknown time makes the test result uncertain', async () => {
  const w = world(); old(w); claude(w).ask('go').bash('npm test').save(); fs.unlinkSync(path.join(w.root, 'src/sum.js'));
  await w.run('rescue');
  const t = (await w.check()).get('test'); assert.equal(t.status, 'unknown'); assert.match(t.evidence, /src\/sum\.js was deleted/);
});
test('TAP failures, listing tests and running nothing', () => {
  assert.equal(testOutcome({ command: 'node --test | head -20', state: 'done', exit: 0, output: 'ok 1 - a\nnot ok 2 - b' }).outcome, 'failed');
  assert.equal(testOutcome({ command: 'node --test | head -20', state: 'done', exit: 0, output: 'ok 1 - a' }).outcome, 'unknown');
  for (const c of ['pytest --collect-only', 'npx playwright test --list', 'cargo test --no-run', 'jest --help']) assert.ok(!analyse(c).isTest, c);
});
test('a session that carried on by itself is noticed', async () => {
  const w = world(), s = claude(w).ask('go').limit().save(); await w.run('rescue');
  s.say('Continuing.').save();
  const c = await w.check(); assert.equal(c.get('session').status, 'changed'); assert.match(c.get('session').evidence, /carried on by itself/);
});
test('one passing suite does not hide another that failed', async () => {
  const w = world(); claude(w).ask('go').bash('npm run test:e2e', { exit: 1, output: 'boom' }).bash('npm run test:unit').save(); await w.run('rescue');
  assert.match(w.handoff().statements.find((s) => s.kind === 'error').command, /e2e/);
  const v = world(); claude(v).ask('go').bash('npm test 2>&1 | tail', { output: '# fail 1' }).bash('npm test 2>&1 | head', { output: '# fail 0' }).save(); await v.run('rescue');
  assert.ok(!v.handoff().statements.some((s) => s.kind === 'error'));
});
test('tests run in another folder are not credited to this project', async () => {
  const w = world(), s = claude(w).ask('go').bash('npm test').bash(`cd "${path.join(w.base, 'elsewhere')}" && npm test`);
  s.lines[1] = s.lines[1].replace(JSON.stringify(w.root), JSON.stringify(path.join(w.base, 'other')));
  s.save(); await w.run('rescue');
  assert.match(w.handoff().statements.find((x) => x.kind === 'test').text, /No test command was recognised/); assert.match(w.markdown(), /in another folder/);
});
test('nothing is created next to a database that was not closed properly', { skip: !HAS_SQLITE }, async () => {
  const w = world(), s = await opencode(w, { wal: true }); s.ask('x');
  const db = fs.readFileSync(s.file), wal = fs.readFileSync(`${s.file}-wal`); s.close();
  for (const f of fs.readdirSync(path.dirname(s.file))) fs.unlinkSync(path.join(path.dirname(s.file), f));
  fs.writeFileSync(s.file, db); fs.writeFileSync(`${s.file}-wal`, wal);
  assert.match((await w.run('rescue')).out, /did not close it properly/); assert.equal(fs.readdirSync(path.dirname(s.file)).length, 2);
});
test('more ordinary forms of secrets', () => {
  for (const t of ['curl -d "{\\"password\\":\\"hunter22\\"}"', 'SECRET_KEY=hunter22abc', 'DB_PASS=hunter22', 'curl -u admin:hunter22 https://x', 'password=hunter,22secret;more']) assert.ok(!/hunter|22/.test(redact(t)), redact(t));
  for (const t of ['pass: 12 tests', 'the pass phrase', 'a: b', 'git push -u origin main']) assert.equal(redact(t), t);
});
test('notes are kept without a session, and never dropped silently', async () => {
  const w = world(); await w.run('save', '--goal', 'G'); await w.run('save', '--next', 'N');
  assert.deepEqual(w.handoff().statements.filter((s) => s.kind === 'note').map((s) => s.quote), ['G', 'N']);
  claude(w).ask('new').save(); assert.match((await w.run('rescue')).out, /2 notes from the handoff of another session were not carried over/);
});
test('ordinary sentences are not called a next step', () => {
  const s = (text) => nextStep([{ type: 'say', text }]).stated;
  assert.equal(s('Next.js is installed and everything is finished.'), false); assert.equal(s("All done. Tell me if anything breaks and I'll look at it."), false);
  assert.equal(s("I'll run the tests now."), true); assert.equal(s('Next steps:\n- a\n- b'), true);
});
test('without git, build folders are watched; odd command names are refused politely', async () => {
  const w = world({ git: false }); w.write('build/make.js', '1'); await w.run('rescue'); w.write('build/make.js', '2');
  assert.equal((await w.check()).get('tree').status, 'changed'); assert.match((await w.run('toString')).err, /not a command/);
});
test('an edit of part of a line is recognised in the file', async () => {
  const w = world(); old(w); claude(w).ask('go').edit('src/sum.js', '- b', '+ b, // sum').save(); await w.run('rescue');
  assert.ok(!/Only \d/.test(w.handoff().statements.find((s) => s.kind === 'file').text)); assert.equal((await w.check()).counts.changed, 0);
  w.write('src/sum.js', 'export const sum = 1;\n'); assert.match((await w.check()).get('file').evidence, /0 of 1 lines/);
});
test('files that were changed before the session, and not touched by it, are one line', async () => {
  const w = world(); for (let i = 0; i < 9; i++) w.write(`old/f${i}.txt`, 'x'); w.write('README.md', 'mine'); old(w); claude(w).ask('go').edit('src/sum.js', 'a - b', 'a + b').save(); await w.run('rescue');
  const f = w.handoff().statements; assert.equal(f.filter((s) => s.kind === 'file').length, 1); assert.match(f.find((s) => s.kind === 'tree').text, /^10 other files already had uncommitted changes before the session: README\.md, .* and 6 more$/);
  assert.equal((await w.check()).counts.changed, 0); w.write('old/f3.txt', 'y'); assert.match((await w.check()).get('tree').evidence, /old\/f3\.txt/);
});
