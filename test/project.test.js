import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claude, fs, old, path, world } from './helpers.js';

const st = (w, kind, re = /./) => w.handoff().statements.find((s) => s.kind === kind && re.test(s.text));

test('git alone: works without any session and stays out of git', async () => {
  const w = world(); w.write('new file.txt', 'x');
  assert.equal((await w.run('rescue')).code, 0);
  assert.ok(st(w, 'file', /^new file\.txt: new, not in git yet/));
  assert.equal(w.git('status', '--porcelain'), '?? "new file.txt"\n');
  await w.run('rescue');
  assert.equal(fs.readFileSync(path.join(w.root, '.git', 'info', 'exclude'), 'utf8').split('\n').filter((l) => l === '.lastleft/').length, 1);
});
test('no git at all', async () => {
  const w = world({ git: false }); w.write('a.txt', 'one'); old(w);
  claude(w).ask('edit it').edit('a.txt', 'one', 'two').bash('npm test', { output: '# fail 0' }).save();
  const r = await w.run('rescue');
  assert.equal(r.code, 0); assert.match(r.out, /not in a git repository/);
  assert.equal((await w.check()).code, 0);
  w.write('b.txt', 'new');
  const c = await w.check();
  assert.equal(c.get('tree').status, 'changed'); assert.equal(c.get('test').status, 'changed'); assert.equal(c.get('file', /a\.txt/).status, 'confirmed');
});
test('no commits yet, then the first commit', async () => {
  const w = world({ commit: false }); w.write('a.txt', 'one');
  await w.run('rescue');
  assert.ok(st(w, 'git', /no commits yet/));
  assert.equal((await w.check()).code, 0);
  w.git('add', '.'); w.git('commit', '-qm', 'one');
  const c = await w.check();
  assert.match(c.get('git', /commits/).evidence, /first commits were made since/); assert.equal(c.get('tree').status, 'confirmed');
});
test('a half-finished merge, and then a finished one', async () => {
  const w = world();
  w.git('checkout', '-qb', 'other'); w.write('README.md', '# Other\n'); w.git('commit', '-qam', 'other');
  w.git('checkout', '-q', 'main'); w.write('README.md', '# Main\n'); w.git('commit', '-qam', 'main');
  assert.throws(() => w.git('merge', 'other'));
  await w.run('rescue');
  assert.match(st(w, 'git', /merge/).text, /half finished, with conflicts in README\.md/);
  assert.match(st(w, 'file').text, /README\.md: in conflict/);
  assert.equal((await w.check()).code, 0);
  w.write('README.md', '# Both\n'); w.git('add', '.'); w.git('commit', '-qm', 'merged');
  const c = await w.check();
  assert.match(c.get('git', /merge/).evidence, /finished or was called off/); assert.equal(c.get('file').status, 'changed');
});
test('branch switch, deleted file, rewritten history and an unlisted change are all noticed', async () => {
  const w = world(); w.write('b.txt', 'b'); w.git('add', '.'); w.git('commit', '-qm', 'b'); fs.unlinkSync(path.join(w.root, 'b.txt'));
  await w.run('rescue');
  assert.match(st(w, 'file').text, /b\.txt: deleted, not committed/);
  assert.equal((await w.check()).code, 0);
  w.git('checkout', '-q', '--', 'b.txt'); w.write('README.md', 'changed\n'); w.git('checkout', '-qb', 'x'); w.git('reset', '-q', '--soft', 'HEAD~1');
  const c = await w.check();
  assert.match(c.get('file').evidence, /exists again/); assert.match(c.get('git', /branch/).evidence, /now on x/);
  assert.match(c.get('git', /commit/).evidence, /not part of this branch/); assert.match(c.get('tree').evidence, /README\.md/);
});
test('more files than are listed are still watched', async () => {
  const w = world(); for (let i = 0; i < 75; i++) w.write(`many/f${i}.txt`, `${i}`);
  await w.run('rescue');
  assert.match(st(w, 'tree').text, /15 more files/);
  for (let i = 0; i < 75; i++) w.write(`many/f${i}.txt`, 'x');
  assert.equal((await w.check()).get('tree').status, 'changed');
});
test('inside git\'s own folder nothing is written', async () => {
  const w = world(); w.dir = path.join(w.root, '.git');
  const r = await w.run('rescue'); assert.equal(r.code, 2); assert.match(r.err, /git's own folder/); assert.ok(!fs.existsSync(path.join(w.root, '.git', '.lastleft')));
});
test('uncommitted changes inside a submodule are seen, and further ones noticed', async () => {
  const w = world(), other = world();
  w.git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', other.root, 'sub'); w.git('commit', '-qm', 'sub');
  w.write('sub/README.md', 'edited\n'); await w.run('rescue');
  assert.match(st(w, 'file').text, /^sub: a submodule with uncommitted changes inside/); assert.equal((await w.check()).code, 0);
  w.write('sub/README.md', 'edited again\n'); assert.equal((await w.check()).get('file').status, 'changed');
});
