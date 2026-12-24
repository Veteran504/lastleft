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

test('requests: only the person\'s own words count', async () => {
  const w = world(), s = claude(w);
  s.ask('real one').ask('machine text', { isMeta: true }).ask('summary', { isCompactSummary: true, origin: undefined }).ask('<task-notification>x</task-notification>', { origin: { kind: 'task-notification' } })
    .ask('<command-name>/fix</command-name><command-args>the bug</command-args>').ask('typed <system-reminder>hidden</system-reminder>while busy').ask('[Request interrupted by user]').ask('/clear');
  s.rec('attachment', { attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'queued words' } });
  s.save();
  await w.run('rescue');
  assert.deepEqual(w.handoff().statements.filter((x) => x.kind === 'request').map((x) => x.quote), ['real one', '/fix the bug', 'typed while busy', 'queued words']);
});
test('damaged and cut-off session files still give a handoff that says so', async () => {
  const w = world(), s = story(w); s.lines.splice(3, 0, '{"type":"user","mess', 'null', '42'); s.save('{"type":"assistant","message":{"content":[{"type":"te');
  const r = await w.run('rescue');
  assert.equal(r.code, 0);
  assert.match(r.out, /3 damaged lines/); assert.match(r.out, /ends in the middle of a line/);
  assert.equal(w.handoff().statements.find((x) => x.kind === 'request').quote.slice(0, 7), 'Fix sum');
  // the app finishes the line and carries on: new requests are noticed
  fs.appendFileSync(s.file, 'xt","text":"x"}]}}\n' + JSON.stringify({ type: 'user', message: { role: 'user', content: 'one more thing' }, timestamp: new Date().toISOString() }) + '\n');
  const c = await w.check();
  assert.equal(c.get('session').status, 'changed'); assert.match(c.get('session').evidence, /1 more request/);
});
test('a session file in an unknown format falls back to git', async () => {
  const w = world(), s = claude(w); s.ask('x'); s.lines.splice(0, 1, '{"kind":"new-format","v":9}'); s.save();
  const r = await w.run('rescue');
  assert.equal(r.code, 0); assert.match(r.out, /made from the project alone/);
});
test('a removed session log makes its statements uncheckable, not false', async () => {
  const w = world(), s = story(w).save();
  await w.run('rescue'); fs.unlinkSync(s.file);
  const c = await w.check();
  assert.equal(c.get('request').status, 'unknown'); assert.equal(c.get('session').status, 'unknown'); assert.equal(c.get('test').status, 'confirmed');
});
test('a very large session file is read in pieces', async () => {
  const w = world(), s = claude(w).ask('the first request'); s.save();
  const junk = JSON.stringify({ type: 'progress', data: 'x'.repeat(3e6) }) + '\n', fd = fs.openSync(s.file, 'a');
  for (let i = 0; i < 40; i++) fs.writeSync(fd, junk);
  fs.writeSync(fd, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), cwd: w.root, message: { role: 'user', content: 'the last request' } }) + '\n'); fs.closeSync(fd);
  const t = Date.now(); await w.run('rescue');
  assert.deepEqual(w.handoff().statements.filter((x) => x.kind === 'request').map((x) => x.quote), ['the first request', 'the last request']);
  assert.ok(Date.now() - t < 30e3);
});
test('interrupted and background commands have no invented result', async () => {
  const w = world(), s = claude(w).ask('go').bash('npm test', { backgroundTaskId: 'b1' }); s.use('Bash', { command: 'npm run build' }); s.save();
  await w.run('rescue');
  const c = await w.check();
  assert.match(c.get('test').text, /no known result: it was sent to the background/); assert.equal(c.get('test').status, 'unknown');
  assert.match(c.get('error', /npm run build/).text, /no result was recorded/);
});
test('secrets do not reach the handoff files or the output', async () => {
  const w = world(), key = 'sk-' + 'test-' + 'Q'.repeat(30);
  claude(w).ask(`use ${key} please`).bash(`API_KEY=${key} node deploy.js`, { exit: 1, output: `bad key ${key}` }).say(`Next: rotate ${key}`).save();
  let all = (await w.run('rescue')).out + (await w.run('check')).out + (await w.run('resume')).out + (await w.run('check', '--json')).out + (await w.run('check', '--rerun=S8')).err;
  for (const f of fs.readdirSync(path.join(w.root, '.lastleft'))) { const p = path.join(w.root, '.lastleft', f); if (fs.statSync(p).isFile()) all += fs.readFileSync(p, 'utf8'); }
  assert.ok(!all.includes(key)); assert.ok(all.includes('[hidden]'));
});
test('sessions are found from a subfolder, and those of a nested repository are not mixed in', async () => {
  const w = world(); w.write('sub/x.txt', 'x'); w.write('inner/y.txt', 'y'); fs.mkdirSync(path.join(w.root, 'inner', '.git'));
  claude(w, { id: 'bbbbbbbb-0000-0000-0000-000000000000', cwd: path.join(w.root, 'inner'), start: Date.now() - 1000e3 }).ask('inner work').save();
  claude(w, { id: 'cccccccc-0000-0000-0000-000000000000', cwd: path.join(w.root, 'sub') }).ask('sub work').save();
  w.dir = path.join(w.root, 'sub');
  assert.match((await w.run('rescue')).out, /cccccccc-/);
});
test('the source session files are never changed', async () => {
  const w = world(), s = story(w).save(), before = fs.readFileSync(s.file, 'utf8'), m = fs.statSync(s.file).mtimeMs;
  await w.run('rescue'); await w.run('check'); await w.run('resume');
  assert.equal(fs.readFileSync(s.file, 'utf8'), before); assert.equal(fs.statSync(s.file).mtimeMs, m);
});
test('one record of an unknown shape costs only itself', async () => {
  const w = world(), s = claude(w).ask('first'); s.rec('assistant', { message: { content: [{ type: 'text', text: { new: 'shape' } }] } }); s.rec('user', { message: null, toolUseResult: { bashEditDiff: { files: 7 } } });
  s.use('Write', { file_path: path.join(w.root, 'README.md'), content: 5 }); s.bash('npm test').ask('second').save();
  const r = await w.run('rescue'); assert.equal(r.code, 0); assert.match(r.out, /unexpected shape/);
  assert.deepEqual(w.handoff().statements.filter((x) => x.kind === 'request').map((x) => x.quote), ['first', 'second']); assert.match(w.handoff().statements.find((x) => x.kind === 'test').text, /passed/);
});
test('retries that hit the limit at once do not hide the session with the work', async () => {
  const w = world(); claude(w, { start: Date.now() - 7200e3 }).ask('the real task').bash('npm test').limit().save();
  for (const n of [1, 2]) claude(w, { id: `eeeeeeee-0000-0000-0000-00000000000${n}`, start: Date.now() - 3600e3 + n * 60e3 }).ask('continue').limit().save();
  const r = await w.run('rescue'); assert.match(r.out, /2 newer sessions were passed over/); assert.equal(w.handoff().statements.find((x) => x.kind === 'request').quote, 'the real task');
  const v = world(); claude(v).ask('only this').limit().save(); await v.run('rescue'); assert.equal(v.handoff().statements.find((x) => x.kind === 'request').quote, 'only this');
});
