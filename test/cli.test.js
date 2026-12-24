import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claude, fs, old, path, world } from './helpers.js';

const st = (w, kind, re = /./) => w.handoff().statements.find((s) => s.kind === kind && re.test(s.text));

test('--rerun shows the command, runs it and compares', async () => {
  const w = world(); w.write('check.test.mjs', "import test from 'node:test'; import fs from 'node:fs'; test('t', () => { if (fs.existsSync('fail')) throw new Error('boom'); });\n"); w.write('.gitignore', 'fail\n'); old(w);
  claude(w).ask('go').bash('node --test check.test.mjs', { output: '# fail 0' }).save();
  await w.run('rescue');
  let r = await w.run('check', '--rerun');
  assert.match(r.err, /node --test check\.test\.mjs/); assert.match(r.out, /run again now: passed/); assert.equal(r.code, 0);
  w.write('fail', '');
  assert.equal((await w.run('check')).code, 0, 'an ignored file is not watched');
  r = await w.run('check', '--rerun'); assert.match(r.out, /run again now: failed/); assert.equal(r.code, 1);
  assert.equal((await w.run('check', '--rerun=S1')).code, 2);
});
test('a plain check never runs anything', async () => {
  const w = world(); old(w); claude(w).ask('go').bash('node --test; echo ran > ran.txt', { output: '# fail 0' }).save();
  await w.run('rescue'); await w.run('check'); await w.run('resume');
  assert.ok(!fs.existsSync(path.join(w.root, 'ran.txt')));
});
test('clear errors', async () => {
  const w = world(), says = async (re, ...a) => { const r = await w.run(...a); assert.equal(r.code, 2, a.join(' ')); assert.match(r.err, re); assert.ok(!/\n\s+at /.test(r.err)); };
  await says(/no handoff.*rescue/, 'check'); await says(/no handoff/, 'resume'); await says(/not a command/, 'fly');
  await says(/Unknown option/, 'check', '--wat'); await says(/does not work with "check"/, 'check', '--goal', 'x'); await says(/not expected/, 'save', 'loose', 'words');
  await says(/No Claude Code or OpenCode session/, 'rescue', '--session', 'nope');
  fs.mkdirSync(path.join(w.root, '.lastleft')); w.write('.lastleft/handoff.json', '{"tool":"lastleft","format":1');
  await says(/damaged/, 'check'); w.write('.lastleft/handoff.json', '{"tool":"lastleft","format":99}'); await says(/newer version/, 'check');
  assert.equal((await w.run('rescue')).code, 0);
});
test('the real program: help, version, JSON and exit codes', () => {
  const w = world(), bin = fileURLToPath(new URL('../bin/lastleft.js', import.meta.url));
  const go = (...a) => spawnSync(process.execPath, [bin, ...a], { cwd: w.root, encoding: 'utf8', env: { ...process.env, ...w.env, CLAUDE_CONFIG_DIR: '', XDG_DATA_HOME: '' } });
  assert.match(go('--help').stdout, /Usage: lastleft/); assert.match(go('--version').stdout, /^\d+\.\d+\.\d+\n$/); assert.equal(go().status, 2);
  const r = go('rescue', '--json'); assert.equal(r.status, 0, r.stderr); assert.equal(r.stderr, ''); assert.equal(JSON.parse(r.stdout).tool, 'lastleft');
  w.write('README.md', 'x'); const c = go('check', '--json'); assert.equal(c.status, 1); assert.equal(JSON.parse(c.stdout).counts.changed, 1); assert.equal(go('resume').status, 0);
});
