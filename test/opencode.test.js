import test from 'node:test';
import assert from 'node:assert/strict';
import { claude, fs, HAS_SQLITE, old, opencode, path, world } from './helpers.js';
import * as reader from '../src/readers/opencode.js';

const skip = !HAS_SQLITE && 'this Node has no SQLite';
for (const v of [1, 2]) {
  test(`OpenCode layout v${v}: the whole path from rescue to a caught change`, { skip }, async () => {
    const w = world(); old(w);
    const s = await opencode(w, { v });
    s.ask('Make sum() add').shell('npm test', 1, '# fail 1').edit('src/sum.js', 'a - b', 'a + b').shell('npm test', 0, '# fail 0').say('Next step: update the README.').close();
    const before = fs.readFileSync(s.file);
    assert.match((await w.run('rescue')).out, /OpenCode ses_made0up1/);
    let c = await w.check();
    assert.equal(c.code, 0); assert.equal(c.get('request').quote, 'Make sum() add'); assert.match(c.get('test').text, /passed/); assert.equal(c.get('next').quote, 'Next step: update the README.');
    for (const k of ['request', 'test', 'file']) assert.equal(c.get(k).status, 'confirmed', k);
    w.write('src/sum.js', 'nope\n'); c = await w.check();
    assert.equal(c.get('file').status, 'changed'); assert.equal(c.get('test').status, 'changed');
    assert.deepEqual(fs.readFileSync(s.file), before); assert.deepEqual(fs.readdirSync(path.dirname(s.file)), ['opencode.db']);
  });
}
test('a database in use (write-ahead log not merged yet) is read', { skip }, async () => {
  const w = world(), s = await opencode(w, { wal: true }); s.ask('still in the log');
  assert.ok(fs.statSync(`${s.file}-wal`).size > 0);
  await w.run('rescue'); s.close();
  assert.equal(w.handoff().statements.find((x) => x.kind === 'request').quote, 'still in the log');
});
test('only the listed tables can ever be read', { skip }, async () => {
  const w = world(), s = await opencode(w); s.ask('x').close();
  assert.deepEqual([...reader.TABLES].sort(), ['message', 'part', 'session', 'session_message', 'session_part', 'session_v2']);
  await reader.ready();
  const db = new reader.Database(s.file);
  for (const t of ['credential', 'account', 'env_secret', 'sqlite_master']) assert.throws(() => db.rows(t), /does not read/);
  if (db.db.setAuthorizer) for (const q of ['SELECT * FROM credential', 'SELECT (SELECT value FROM env_secret) FROM session_v2', 'SELECT * FROM session_v2 JOIN account']) assert.throws(() => db.db.prepare(q), /not authorized|prohibited/, q);
  assert.throws(() => db.db.exec("UPDATE session_v2 SET title='x'"));
  db.close();
  // Every statement prepared during a full run names a listed table.
  const { DatabaseSync } = await import('node:sqlite'), real = DatabaseSync.prototype.prepare, seen = [];
  DatabaseSync.prototype.prepare = function (sql) { seen.push(sql); return real.call(this, sql); };
  let out = '';
  try { for (const c of ['rescue', 'check', 'resume']) out += (await w.run(c)).out; } finally { DatabaseSync.prototype.prepare = real; }
  assert.ok(seen.length > 5);
  for (const q of seen) assert.ok(reader.TABLES.includes(/^SELECT \* FROM (\w+)/.exec(q)?.[1]), q);
  assert.ok(!(out + w.markdown() + JSON.stringify(w.handoff())).includes('MUST-NOT-BE-READ'));
});
test('an unknown or damaged database falls back and says so', { skip }, async () => {
  const w = world(), dir = path.join(w.home, '.local', 'share', 'opencode'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'opencode.db'), 'this is not a database, only some text that is long enough');
  let r = await w.run('rescue'); assert.equal(r.code, 0); assert.match(r.out, /could not be read/);
  fs.unlinkSync(path.join(dir, 'opencode.db'));
  const { DatabaseSync } = await import('node:sqlite'); const db = new DatabaseSync(path.join(dir, 'opencode.db')); db.exec('CREATE TABLE sessions_v9(id TEXT)'); db.close();
  r = await w.run('rescue'); assert.equal(r.code, 0); assert.match(r.out, /format may have changed/);
});
test('the newest session wins across both apps, and --app narrows it', { skip }, async () => {
  const w = world(); claude(w, { start: Date.now() - 7200e3 }).ask('older, Claude Code').save();
  const s = await opencode(w); s.ask('newer, OpenCode').close();
  assert.match((await w.run('rescue')).out, /OpenCode ses_/); assert.match((await w.run('rescue', '--app', 'claude-code')).out, /Claude Code 1111/);
  assert.match((await w.run('rescue', '--app', 'none')).out, /project alone/);
  assert.match((await w.run('rescue', '--session', s.id)).out, /OpenCode ses_/);
});
