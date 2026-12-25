import test from 'node:test';
import assert from 'node:assert/strict';
import { analyse, isTestSegment, segments, testOutcome, testSummary } from '../src/commands.js';
import { redact } from '../src/redact.js';
import { plain } from '../src/util.js';

const is = (c) => analyse(c).isTest;
test('recognises test commands', () => {
  for (const c of ['npm test', 'npm t', 'npm run test:unit -- --watch=false', 'yarn test', 'pnpm --filter web test', 'node --test', 'node --test test/a.test.js', 'npx vitest run', 'npx -y jest', './node_modules/.bin/mocha', 'pytest -q', 'python -m pytest', 'python3 -I -m unittest', 'uv run pytest', 'cargo test', 'go test ./...', 'dotnet test', './gradlew test', 'mvn -q test', 'CI=1 npm test', 'cd web && npm test', 'make test', 'python tests/run.py', 'python test_sum.py', 'node sum.test.js', 'npx playwright test', 'deno test', 'bundle exec rspec', 'python -I tests/theme_check_test.py', '"C:/Program Files/nodejs/node.exe" --test test/', '& "C:/x/python.exe" -m pytest', 'for i in 1 2; do node --test; done', 'node --no-warnings test/run-all.js', 'python tests/test_all.py', 'node test.js', 'python manage.py test', 'yarn workspace api test', 'turbo run test', 'nx test api', 'npx nx run-many -t test', 'bundle exec rails test', './run_tests.sh', 'make check', 'bash scripts/test.sh'])
    assert.ok(is(c), c);
});
test('does not mistake other commands for tests', () => {
  for (const c of ['echo "npm test"', 'git commit -m "run npm test"', 'cat test/a.test.js', 'ls test', 'npm install jest', 'npm run build', 'grep -r pytest .', 'git add test', "cat > x <<'E'\nnpm test\nE", '# npm test', 'npm run latest', 'node test/shot.mjs http://127.0.0.1:4380', 'python tests/make_fixtures.py', 'node -e "test/x.test.js"', 'node contest.js', 'python latest.py'])
    assert.ok(!is(c), c);
});
test('splits command lines on operators, not inside quotes or heredocs', () => {
  assert.deepEqual(segments('a "x && y" && b | c; d').map((s) => [s.text, s.sep]), [['a "x && y"', '&&'], ['b', '|'], ['c', ';'], ['d', '']]);
  assert.deepEqual(segments("cat <<'E' > f\nnpm test\nE\nls 2>&1").map((s) => s.text), ["cat <<'E' > f", 'ls 2>&1']);
  assert.ok(isTestSegment('npm test 2>&1'));
});
const run = (command, exit, output = '') => testOutcome({ command, exit, output, state: 'done' }).outcome;
test('an exit code only counts when it belongs to the tests', () => {
  assert.equal(run('npm test', 0), 'passed');
  assert.equal(run('npm test', 1), 'failed');
  assert.equal(run('npm test && echo ok', 0), 'passed');
  assert.equal(run('npm test | tail -5', 0), 'unknown');
  assert.equal(run('npm test || true', 0), 'unknown');
  assert.equal(run('npm test; echo done', 0), 'unknown');
  assert.equal(run('set -o pipefail; npm test | tail -5', 0), 'passed');
  assert.equal(run('npm test && npm run build', 1), 'unknown');
  assert.equal(run('npm test | tail -5', 0, '# pass 3\n# fail 2'), 'failed');
  assert.equal(run('npm test | tail -5', 0, 'ℹ pass 3\nℹ fail 0'), 'passed');
  assert.equal(testOutcome({ command: 'npm test', state: 'cut', why: 'it was interrupted' }).outcome, 'unknown');
  assert.equal(testOutcome({ command: 'npm test', state: 'done', exit: 0, masked: true, output: '' }).outcome, 'unknown');
});
test('reads test summaries', () => {
  const s = (t) => testSummary(t)?.failed;
  assert.equal(s('Tests:       2 failed, 3 passed, 5 total'), true);
  assert.equal(s('===== 12 passed in 0.3s ====='), false);
  assert.equal(s('  12 passing (3s)\n  1 failing'), true);
  assert.equal(s('Ran 3 tests\n\nOK'), false);
  assert.equal(s('FAILED (failures=1)'), true);
  assert.equal(s('test result: ok. 5 passed; 0 failed; 0 ignored'), false);
  assert.equal(s('ok  \texample.com/x\t0.2s'), false);
  assert.equal(s('nothing here'), undefined);
});
test('hides likely passwords and keys, and leaves ordinary text alone', () => {
  const fake = { a: 'sk-' + 'ant-api03-' + 'a'.repeat(30), b: 'ghp_' + 'B1'.repeat(18), c: 'AKIA' + 'ABCDEFGHIJKLMNOP', d: 'eyJ' + 'hbGciOiJIUzI1' + '.eyJzdWIiOiIx' + '.abc' };
  for (const v of Object.values(fake)) assert.ok(!redact(`x ${v} y`).includes(v), v);
  for (const [t, gone] of [['DB_PASSWORD=hunter22', 'hunter22'], ['{"apiKey": "abc123def"}', 'abc123def'], ['mysql --password letmein1', 'letmein1'], ['postgres://bob:s3cret@host/db', 's3cret'], ['curl -H "Authorization: Bearer abcdef1234567890"', 'abcdef1234567890'], ['password: correcthorse', 'correcthorse'], ['-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----', 'abc']])
    assert.ok(!redact(t).includes(gone), redact(t));
  for (const t of ['npm run token-count', 'const token = process.env.TOKEN', 'The tokenizer splits words', 'see https://example.com/a?b=c', 'key: value', 'git commit -m "fix password form"']) assert.equal(redact(t), t);
});
test('removes terminal control codes', () => assert.equal(plain('\x1b[31mred\x1b[0m\x07 a\r\nb\x1b]0;title\x07'), 'red a\nb'));
