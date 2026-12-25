import test from 'node:test';
import assert from 'node:assert/strict';
import { claude, fs, old, path, world } from './helpers.js';

const FIX = 'export const sum = (a, b) => a + b;';
/** Tests fail, the agent fixes the code, tests pass, then usage runs out. */
function story(w) {
  old(w);
  return claude(w).ask('Fix sum() in src/sum.js, then add a test for negative numbers. Grüße, 你好!').bash('npm test', { exit: 1, output: 'not ok 1 - adds\n# pass 0\n# fail 1' })
    .edit('src/sum.js', 'export const sum = (a, b) => a - b;', FIX).bash('npm test', { output: '# pass 1\n# fail 0' })
    .bash('npm run lint', { exit: 2, output: 'lint: missing config' })
    .say('sum() is fixed.\n\nNext, I will add a test for negative numbers.').limit();
}

test('rescue: requests, files, results, errors and the next step, each with a source', async () => {
  const w = world(); story(w).save();
  const r = await w.run('rescue');
  assert.equal(r.code, 0, r.err);
  const s = w.handoff().statements, one = (k) => s.find((x) => x.kind === k);
  assert.equal(one('request').quote, 'Fix sum() in src/sum.js, then add a test for negative numbers. Grüße, 你好!');
  assert.match(one('test').text, /last known test run passed/);
  assert.match(one('error').text, /exit code 2/);
  assert.equal(one('error').quote, 'lint: missing config');
  assert.equal(one('next').quote, 'Next, I will add a test for negative numbers.');
  assert.match(one('file').text, /^src\/sum\.js: edited by the agent .*modified, not committed$/);
  assert.match(one('session').text, /5-hour limit/);
  assert.ok(s.every((x) => x.source.text), 'every statement has a source');
  assert.match(w.markdown(), /Source: Claude Code session file, line \d+/);
});
test('check: all well, then a changed file breaks the file and the test statement', async () => {
  const w = world(); story(w).save();
  await w.run('rescue');
  let c = await w.check();
  assert.equal(c.code, 0);
  assert.equal(c.counts.changed, 0);
  assert.equal(c.get('test').status, 'confirmed');
  assert.equal(c.get('request').status, 'confirmed');
  assert.equal(c.get('next').status, 'unknown');
  w.write('src/sum.js', 'export const sum = () => 0;\n');
  c = await w.check();
  assert.equal(c.code, 1);
  assert.equal(c.get('file', /sum/).status, 'changed');
  assert.match(c.get('file', /sum/).evidence, /0 of 1 lines/);
  assert.equal(c.get('test').status, 'changed');
  assert.match(c.get('test').evidence, /src\/sum\.js changed after it ran/);
});
test('resume: changed first, then what was asked, then what cannot be checked, then the rest', async () => {
  const w = world(); story(w).save();
  await w.run('rescue');
  w.write('src/sum.js', 'broken\n');
  const r = await w.run('resume'), at = (t) => { const i = r.out.indexOf(t); assert.ok(i > 0, t); return i; };
  assert.equal(r.code, 0);
  assert.ok(at('## Changed since') < at('## What was asked') && at('## What was asked') < at("## Can't be checked") && at("## Can't be checked") < at('## Confirmed state'));
  assert.ok(r.out.includes('Grüße, 你好!'));
});
test('save: notes are kept by a later rescue of the same session, and old handoffs are kept', async () => {
  const w = world(), s = story(w).save();
  w.env.CLAUDE_CODE_SESSION_ID = s.id;
  await w.run('save', '--goal', 'A correct sum()', '--dead-end', 'Rounding does not help', '--dead-end', 'BigInt is too slow', '--next', 'Write the test');
  assert.equal(w.handoff().statements.filter((x) => x.kind === 'note').length, 4);
  await w.run('rescue');
  const notes = w.handoff().statements.filter((x) => x.kind === 'note');
  assert.deepEqual(notes.map((n) => n.quote).sort(), ['A correct sum()', 'BigInt is too slow', 'Rounding does not help', 'Write the test']);
  await w.run('save', '--goal', 'New goal');
  assert.deepEqual(w.handoff().statements.filter((x) => /^Goal/.test(x.text)).map((n) => n.quote), ['New goal']);
  assert.equal(fs.readdirSync(path.join(w.root, '.lastleft', 'previous')).length, 2);
  assert.equal((await w.check()).get('note').status, 'unknown');
});
test('rescue leaves out the session it runs in; save uses it', async () => {
  const w = world(); story(w).save();
  const now = claude(w, { id: 'aaaaaaaa-0000-0000-0000-000000000000', start: Date.now() - 60e3 }).ask('Rescue the last session').say('ok').save();
  w.env.CLAUDE_CODE_SESSION_ID = now.id;
  assert.match((await w.run('rescue')).out, /11111111-.*latest of 2/);
  assert.match((await w.run('save')).out, /aaaaaaaa-/);
  assert.match((await w.run('rescue', '--session', now.id)).out, /aaaaaaaa-/);
});
test('an old passing test is reported as out of date when code changed after it', async () => {
  const w = world(); old(w);
  claude(w).ask('go').bash('npm test', { output: '# fail 0' }).edit('src/sum.js', 'a - b', 'a + b').save();
  await w.run('rescue');
  const c = await w.check();
  assert.equal(c.get('test').status, 'changed');
  assert.equal(c.get('file', /sum/).status, 'confirmed');
});
test('committing the same content changes nothing but the commit', async () => {
  const w = world(); story(w).save();
  await w.run('rescue');
  w.git('add', '.'); w.git('commit', '-qm', 'Fix sum');
  const c = await w.check();
  assert.equal(c.get('test').status, 'confirmed');
  assert.equal(c.get('file', /sum/).status, 'confirmed');
  assert.equal(c.get('git', /commit/).status, 'changed');
  assert.match(c.get('git', /commit/).evidence, /1 commit since: \w+ Fix sum/);
});
