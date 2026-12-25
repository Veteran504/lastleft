/** `--rerun` promises to run nothing but tests. Random command lines full of traps are taken apart, and what is left is run in a real shell.
 *  TRAP_SECONDS=60 for a longer run. The lines are made of made-up commands: "npm" and "npx" only print here. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fs, path, world } from './helpers.js';
import { testsOnly } from '../src/commands.js';
import { shellFor } from '../src/check.js';

const T = 'sh "$ROOTDIR/trap.sh"', HERE = "\nnpm test; $T\nE".replace('$T', T);
const TRAPS = [T, 'touch "$TRAP"', 'echo x > "$TRAP"', `(${T})`, `{ ${T}; }`, `x=$(${T})`, `export Y=$(${T})`, `: \`${T}\``, `eval '${T}'`, '. "$ROOTDIR/trap.sh"', 'source $ROOTDIR/trap.sh', `true && ${T}`, `false || ${T}`, `echo a | ${T}`];
const RUNS = ['npm test', 'npm test -- --x', 'CI=1 npm test', 'npx jest a', 'npm run test:unit', 'npm test 2>&1', 'npm test "a b"', "npm test 'q; x'", 'npm test \\; b', `npm test $(${T})`, `npm test "$(${T})"`, `npm test \`${T}\``, 'npm test > "$TRAP"', 'npm test >"$TRAP"', 'npm test>$TRAP', `npm test | ${T}`, `npm test < <(${T})`, `npm test & ${T}`, `A=$(${T}) npm test`, 'time npm test', `npm test #'\n${T} #'`, 'npm test \\\n --y', `npm test <<< "$(${T})"`];
const REST = ['echo "it\'s"', "echo 'a\"b'", "echo it\\'s", 'echo \\"', "echo $'it\\'s'", `cat > /dev/null <<'E'${HERE}`, `cat > /dev/null <<E\nit's $(${T})\nE`, 'cd app', 'cd "it\'s"', "cd it\\'s", 'cd ..', 'cd app || exit 1', 'export A=1', "export B='x y' C=2", 'grep "<<E" x', 'cat <<<E', 'echo $((1<<2))', `# ${T}`, `if true; then ${T}; fi`, `for i in 1; do ${T}; done`, `f() { ${T}; }`, 'f', 'set -e', `echo "a\n${T}\nb"`];

test('no trap goes off when tests are run again', () => {
  const w = world({ git: false }), sh = shellFor('bash'), trap = path.join(w.root, 'TRAPPED'), slash = (p) => p.replaceAll('\\', '/'), bin = path.join(w.base, 'bin');
  for (const d of ['app', "it's"]) fs.mkdirSync(path.join(w.root, d)); fs.mkdirSync(bin);
  for (const f of ['npm', 'npx']) fs.writeFileSync(path.join(bin, f), '#!/bin/sh\necho "ran $*"\n', { mode: 0o755 });
  w.write('trap.sh', 'echo x > "$TRAP"\n');
  const env = { ...process.env, ROOTDIR: slash(w.root), TRAP: slash(trap) }, name = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'; env[name] = bin + path.delimiter + env[name];
  const run = (line, cwd = w.root) => { fs.rmSync(trap, { force: true }); const r = spawnSync(sh.file, [...sh.args, line], { cwd, env, encoding: 'utf8', timeout: 20000 }); return { hit: fs.existsSync(trap), out: r.stdout }; };
  assert.ok(run(`npm test && ${T}`).hit, 'the traps work'); assert.match(run('npm test a').out, /^ran test a/);
  let s = 11, ran = 0; const rnd = (n) => (s = (s * 48271) % 2147483647) % n, pick = (a) => a[rnd(a.length)], end = Date.now() + Number(process.env.TRAP_SECONDS ?? 4) * 1000;
  while (Date.now() < end) {
    const line = Array.from({ length: 2 + rnd(4) }, () => pick(pick([TRAPS, RUNS, RUNS, REST, REST]))).reduce((a, b) => a + pick([' && ', '; ', '\n', ' || ', '; ', ' && ']) + b), t = testsOnly(line, 'bash', w.root);
    if (!t || !fs.existsSync(t.dir)) continue;
    assert.ok(!run(t.command, t.dir).hit, `${JSON.stringify(line)}\nwas taken apart into ${JSON.stringify(t.command)}`); ran++;
  }
  assert.ok(ran > 10, `only ${ran} lines were run`);
});
