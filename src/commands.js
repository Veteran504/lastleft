/** What a recorded command line was, and what its recorded result does and doesn't prove. */
import path from 'node:path';

/** Splits a command line into [{text, sep}] where sep is the operator after it. Understands quotes and heredocs. */
export function segments(cmd) {
  const src = dropHeredocs(cmd);
  const out = [];
  let cur = '', quote = null;
  const push = (sep) => { if (cur.trim() || sep !== '\n') out.push({ text: cur.trim(), sep }); cur = ''; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i], two = src.slice(i, i + 2);
    if (quote) { cur += c; if (c === '\\' && quote === '"') cur += src[++i] ?? ''; else if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    if (c === '\\' && src[i + 1] === '\n') { i++; cur += ' '; continue; }
    if (two === '&&' || two === '||') { push(two); i++; continue; }
    if (two === '|&') { push('|'); i++; continue; }
    if (c === '|' || c === ';' || c === '\n') { push(c); continue; }
    if (c === '&' && src[i - 1] !== '>' && src[i + 1] !== '>') { push('&'); continue; }
    if (c === '#' && (i === 0 || /\s/.test(src[i - 1]))) { while (i < src.length && src[i] !== '\n') i++; push('\n'); continue; }
    cur += c;
  }
  push('');
  return out.filter((s) => s.text);
}

function dropHeredocs(cmd) {
  const lines = cmd.split('\n'), out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const m = /<<-?\s*(['"]?)([A-Za-z_]\w*)\1/.exec(lines[i]);
    if (m) while (++i < lines.length && lines[i].trim() !== m[2]);
  }
  return out.join('\n');
}

const TESTS = [
  /^(?:npm|pnpm|yarn|bun)(?:\s+--?[\w-]+(?:[= ]\S+)?)*\s+(?:run\s+|run-script\s+)?(?:t|tst|test)(?:[:\w.-]*)(?=\s|$)/,
  /^(?:node|tsx|bun|deno)\s(?:.*\s)?--test\b/, /^deno\s+test\b/,
  /^(?:vitest|jest|mocha|ava|tap|jasmine|karma|pytest|py\.test|tox|nox|rspec|phpunit|ctest|nosetests)(?=\s|$)/,
  /^(?:npm|pnpm|yarn|bun)\s+(?:workspace\s+\S+|--filter[= ]\S+|-w\s+\S+)\s+(?:run\s+)?test[:\w.-]*(?=\s|$)/, /^(?:turbo|nx|lerna|moon)\s+(?:run\s+)?(?:-\S+\s+)*(?:\S+:)?test\b/, /^nx\s+run-many\b.*\btest\b/,
  /^(?:python[\d.]*|py)\s+(?:\S*[\\/])?manage\.py\s+test\b/, /^(?:rails|bin\/rails|artisan|hardhat|forge|truffle|ember|ng)\s+test\b/, /^(?:\.[\\/])?(?:[\w.-]+[\\/])*(?:run[_-]?)?tests?(?:[_-]\w+)?\.(?:sh|bat|cmd|ps1)\b/, /^make\s+(?:\S+\s+)*(?:check|tests)\b/,
  /^playwright\s+test\b/, /^cypress\s+run\b/,
  /^(?:python[\d.]*|py)(?:\s+-[A-Za-z]\S*)*?\s+-m\s+(?:pytest|unittest|nose2?|tox)\b/,
  // a script that is a test by its name, or the runner of a test folder; not every script that lives in one
  /^(?:python[\d.]*|py|node|bun|ruby|php|bash|sh)(?:\s+(?!-(?:e|c|p|-eval|-print)\b)-{1,2}[\w-]+(?:=\S+)?)*\s+["']?(?:[^\s"']*[\\/])?(?:test[_-][\w.-]+|[\w-]+[._-](?:test|spec|tests)\.\w+|tests?\.\w+)/,
  /^(?:python[\d.]*|py|node|bun|ruby|php|bash|sh)(?:\s+(?!-(?:e|c|p|-eval|-print)\b)-{1,2}[\w-]+(?:=\S+)?)*\s+["']?(?:[^\s"']*[\\/])?tests?[\\/](?:[^\s"']*[\\/])?(?:run|all|index|main|runner)[\w-]*\.\w+/,
  /^cargo\s+(?:\+\S+\s+)?(?:test|nextest)\b/, /^go\s+test\b/, /^(?:dotnet|swift|flutter|dart|mix|zig|sbt|lein|rake|make|just|composer|php artisan|xcodebuild|bazel)\s+(?:build\s+)?(?:.*\s)?test\b/,
  /^(?:\.[\\/])?(?:mvnw?|gradlew?)(?:\.cmd|\.bat)?\s(?:.*\s)?(?:test|verify|check)\b/,
];
const strip = (s) => {
  let t = s.replace(/^[({&\s]+/, '').replace(/^(?:do|then|else|if|while|!)\s+/, ''), prev;
  // "C:/Program Files/nodejs/node.exe" --test
  t = t.replace(/^"([^"]+)"|^'([^']+)'/, (m, x, y) => (x ?? y).replace(/^.*[\\/]/, ''));
  do {
    prev = t;
    t = t.replace(/^[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+/, '').replace(/^\$env:\w+\s*=\s*\S+\s*/, '')
      .replace(/^(?:time|env|sudo|command|exec|npx|bunx|pnpx|uvx|timeout\s+\S+|(?:npm|pnpm|yarn) (?:exec|dlx)(?: --)?|(?:poetry|uv|pipenv|rye|hatch) run|bundle exec|npx)\s+(?:-(?:y|-yes)\s+)?/, '');
  } while (t !== prev);
  return t.replace(/^(\S*[\\/])?(vitest|jest|mocha|pytest|phpunit|rspec|python[\d.]*|node)(\.exe|\.cmd)?(?=\s|$)/, '$2');
};
const NO_RUN = /\s(?:--collect-only|--co|--list(?:-?tests?)?|--listTests|--no-run|--help|-h|--version|-list(?:[= ]\S+)?)(?=\s|$)/i;
/** A segment without wrappers such as `npx -y` or `NAME=x`. */
export const bare = (text) => strip(text);
export const isTestSegment = (text) => !NO_RUN.test(text) && TESTS.some((re) => re.test(strip(text)));

const SETUP = /^(?:cd|pushd|set|export|source|\.|echo|Set-Location|\$env:\S+|\w+=\S*$)(?=\s|=|$)|^\w+=\S*$/;
/** Is this a test run, and does the exit code of the whole line belong to the tests? */
export function analyse(cmd) {
  const segs = segments(cmd);
  const i = segs.findLastIndex((s) => isTestSegment(s.text));
  // The line's exit code is that of its last segment. Everything after the tests hides their result, except `&& next`.
  const from = i < 0 ? segs.length - 1 : i;
  const after = segs.slice(from, -1).map((s) => s.sep);
  const pipefail = /\bset\s+-\w*o\s+pipefail|\bset\s+-o\s+pipefail/.test(cmd);
  const zeroOk = after.every((s) => s === '&&' || (s === '|' && pipefail)) && segs.at(-1)?.sep !== '&';
  // A failure is the tests' own only if nothing before them could have failed.
  const alone = segs.length - 1 === from && segs.slice(0, from).every((s) => SETUP.test(s.text));
  return { isTest: i >= 0, zeroMeansPass: zeroOk, failMeansFail: alone && zeroOk, test: i >= 0 ? segs[i].text : null };
}

const BAD = [
  /^(?:#|ℹ)\s*(?:fail|cancelled)\s+[1-9]/, // node:test
  /^(?:Test Files|Test Suites:?|Tests:?|Errors:?|Snapshots:?)\s+(?:.*[\s|,])?[1-9][\d,]* (?:failed|errors?)\b/i, // vitest, jest
  /^=+ .*\b[1-9]\d* (?:failed|errors?)\b.* in [\d.]+/, /^(?:\d+ \w+, )*[1-9]\d* (?:failed|errors?)\b.* in [\d.]+s/, // pytest
  /^[1-9]\d* failing\b(?: \([\d.]+m?s\))?$/, /^[1-9]\d* failed$/, /^[1-9]\d* errors? (?:was|were) not a part of any test/, // mocha, playwright
  /^FAILED \((?:failures|errors)/, /^(?:FAILURES!|ERRORS!)$/, /^Tests: \d+, Assertions: \d+.*(?:Failures|Errors): [1-9]/, /^\d+ examples?, (?:.*\b)?[1-9]\d* (?:failures?|errors? occurred)/, /\bTests run: \d+, .*(?:Failures|Errors): [1-9]/, // unittest, phpunit, rspec
  /^test result: FAILED/, /^--- FAIL:/, /\b\d+ tests? run: .*\b[1-9]\d* (?:failed|exec failed|timed out)\b/, /^FAILED \| \d+ passed/, /^FAIL(?:\s+\S+\s+(?:[\d.]+s|\[)|$)/, // cargo, nextest, deno, go
  /^Failed!/, /^Test summary: .*\bfailed: [1-9]/i, /^\d+ tests? completed, [1-9]\d* failed/, /^[1-9]\d* fail$/, // dotnet, gradle, bun
];
const GOOD = [
  /^(?:#|ℹ)\s*fail\s+0$/, /^Tests:?\s+(?:.*[\s|,])?\d[\d,]* passed\b/i, /^=+ .*\b\d+ passed\b.* in [\d.]+/, /^\d+ passed\b.* in [\d.]+s/, /^\d+ passing\b(?: \([\d.]+m?s\))?$/, /^\d+ passed(?: \([\d.]+m?s?\))?$/,
  /^OK(?: \(.*\))?$/, /^\d+ examples?, 0 failures(?:, \d+ pending)?$/, /\bTests run: \d+, Failures: 0, Errors: 0/, /^test result: ok/, /\b\d+ tests? run: \d+ passed\b/, /^ok \| \d+ passed/, /^ok\s+\S+\s+(?:[\d.]+s|\(cached\))/, /^Passed!/, /^Test summary: .*\bfailed: 0\b/i, /^0 fail$/,
];
/** Lines that say the whole run went wrong, whatever one package's summary says. */
const TROUBLE = /\bBUILD FAIL(?:URE|ED)\b|^npm (?:error|ERR!)|\bELIFECYCLE\b|^error Command failed with exit code|^error: \d+ targets? failed|command finished with error|^ERROR\b.*\brun failed\b|^panic:/;
/** Finds the test runner's own summary in its output: {line, failed: true|false} or null. Any line that reports a failure wins. */
export function testSummary(output) {
  // turbo and pnpm put the package's name before every line
  const lines = output.split('\n').map((l) => l.trim().replace(/^(?:[\w@./-]+:test[\w:-]*:|[\w@./-]+ test[\w:-]*:)\s+/, '')).filter((l) => l && l.length < 300).slice(-400);
  const bad = lines.find((l) => BAD.some((re) => re.test(l)));
  if (bad) return { line: bad, failed: true };
  const good = lines.findLast((l) => GOOD.some((re) => re.test(l)));
  if (good) return { line: good, failed: false, trouble: lines.find((l) => TROUBLE.test(l)) };
  const tap = lines.find((l) => /^not ok \d+\b(?!.*#\s*(?:todo|skip))/i.test(l));
  return tap ? { line: tap, failed: true } : null;
}

const FILTER = /^(?:tail|head|grep|egrep|rg|tee|cat|sed|awk|wc|sort|uniq|less|more|cut|tr|findstr|Select-Object|Select-String|Out-String|Out-File)(?=\s|$)/i;
/** The segments that do the work: no leading `cd`, no output filters, no echo. */
export const core = (segs) => segs.map((s, i) => ({ ...s, i })).filter((s) => !/^(?:cd|pushd|Set-Location|set|export|echo|printf)(?=\s|$)|^\w+=(?:"[^"]*"|'[^']*'|\S*)$/.test(s.text) && !(s.i && segs[s.i - 1].sep === '|' && FILTER.test(s.text)));
/** The command without what doesn't change its meaning. */
export function essence(cmd) {
  const segs = segments(cmd), out = core(segs);
  return (out.length ? out : segs).map((s) => s.text.replace(/\s+(?:\d?>&\d|&>\s*\S+|\d?>>?\s*(?:"[^"]*"|\S+))/g, '')).join(' && ').replace(/\s+/g, ' ').trim();
}
/** Does exit code 0 of the whole line prove that its command succeeded? Not behind a pipe, `||` or `; echo`. */
export function provesSuccess(cmd) {
  const segs = segments(cmd), first = core(segs)[0]?.i ?? 0, pipefail = /\bset\s+-(?:\w*o|o)\s+pipefail/.test(cmd);
  return segs.slice(first, -1).every((s) => s.sep === '&&' || (s.sep === '|' && pipefail)) && segs.at(-1)?.sep !== '&';
}
const RUNNER = /^(?:npm|pnpm|yarn|bun|npx|run|exec|test(?!s$)[:\w.-]*|t|pytest|jest|vitest|mocha|ava|cargo|nextest|go|dotnet|python[\d.]*|py|node|unittest|tox|nox|mvnw?|gradlew?|\.\/(?:mvnw|gradlew)|phpunit|rspec|make|check|deno|turbo|nx|playwright|rails|\.\/\.\.\.)$/;
const OUTPUT = /^(?:-q+|-v+|-s|--quiet|--silent|--verbose|--reporters?(?:=.*)?|--no-color|--colou?r(?:=.*)?|--tb(?:=.*)?|--nocapture)$/;
const NARROW = /^(?:-k|-t|-g|-x|-run(?:=.*)?|--(?:filter|tests?|grep|bail|headed|lf|ff|last-failed|failed-first|maxfail|testNamePattern|testPathPatterns?|test-name-pattern|only|name|related|changed|watch|run)(?:=.*)?)$/;
/** Does test run `b` cover all that `a` ran? `pytest` covers `pytest tests/x.py -x`; a narrower or differently flagged run doesn't. */
export function covers(b, a) {
  const words = (c) => (analyse(c).test ?? '').replace(/\s+\d?>&?\s*\S+/g, '').split(/\s+/).filter((w) => w && w !== '--'), A = words(a), B = words(b);
  const flags = (w) => w.filter((x) => x.startsWith('-') && !OUTPUT.test(x)), args = (w) => w.filter((x) => !x.startsWith('-'));
  if (!B.length || !flags(B).every((f) => A.includes(f)) || !args(B).every((w) => A.includes(w))) return false;
  // What `a` had on top may only have narrowed it: `-k name` yes, `-race` or `--all-features` no.
  if (!flags(A).every((f) => B.includes(f) || NARROW.test(f))) return false;
  return args(A).join(' ') === args(B).join(' ') || args(B).every((w) => RUNNER.test(w));
}
const LOOKS = /^(?:grep|egrep|rg|diff|cmp|which|where|type|hash|test|\[|ls|dir|find|fc|findstr|cat|head|tail|sed -n|stat|file|Test-Path|Get-Item|Get-ChildItem|Get-Command|pgrep|lsof|ping|git (?:show|log|diff|status|rev-parse|ls-files|check-ignore|cat-file|grep|merge-base|config --get|remote(?: -v| show| get-url)))(?=\s|$)/;
/** Commands that only look: a non-zero exit code is an answer, not a failure. Every part of the line has to be one. */
export const isProbe = (cmd) => {
  const parts = core(segments(cmd));
  return parts.length > 0 && parts.every(({ text }) => {
    if (/^find\b.*\s-(?:delete|exec|execdir|ok)\b/.test(text)) return false;
    const t = strip(text);
    return /^command -v\s/.test(text) || LOOKS.test(t) || /^git remote$/.test(t) || /^node\s+(?:-p|--print)\s/.test(t)
      || /^(?:python[\d.]*|py|node|ruby|perl)(?:\s+-(?!c|e)\w+)*\s+-[ce]\s+["'](?:import|from|print|require|console\.log)\b[^;\n]*["']$/.test(t);
  });
};

const CD = /^(?:cd|pushd|Set-Location)(?=\s)/, join = (segs) => segs.map((s, i) => `${s.text}${i === segs.length - 1 ? '' : /[;\n]/.test(s.sep) || !s.sep ? '; ' : ` ${s.sep} `}`).join('');
const tidy = (t) => t.replace(/<<-?\s*(['"]?)[A-Za-z_]\w*\1/g, '<<...');
/** A command line as a reader wants to see it: without the leading `cd` (the folder is named anyway) and the text of heredocs. */
export function display(cmd) {
  const segs = segments(cmd), first = segs.findIndex((s) => !CD.test(s.text));
  return first < 0 ? cmd.trim() : join(segs.slice(first).map((s) => ({ ...s, text: tidy(s.text) })));
}
const ENTER = /^(?:cd|pushd|Set-Location|export|set|source|\.|\$env:\w+)(?=[\s=])|^\w+=(?:"[^"]*"|'[^']*'|\S*)$/;
/** Only the test runs of a command line, with what they need: the folder and the settings. The rest of the line may have edited, committed or pushed.
 *  null when the tests are inside a loop, a subshell or the like and can't be taken out. */
export function testsOnly(cmd, shell) {
  const all = segments(cmd), last = all.findLastIndex((s) => isTestSegment(s.text));
  if (last < 0) return null;
  const keep = all.slice(0, last + 1).map((s, i) => ({ ...s, test: isTestSegment(s.text), fed: i > 0 && all[i - 1].sep === '|' })).filter((s) => s.test || (ENTER.test(s.text) && s.sep !== '|' && s.sep !== '||'));
  const odd = (t) => /^(?:[({!]|(?:do|then|else|elif|if|while|until|for|case|function)\b)|<<|[)}]$/.test(t) && !/\([^()]*\)$/.test(t);
  if (keep.some((s) => s.test && (s.fed || odd(s.text)))) return null;
  const clean = (t) => t.replace(/\s+\d?>&\d(?=\s|$)/g, '').trim(), tests = keep.filter((s) => s.test).map((s) => clean(s.text));
  // Windows PowerShell has no &&.
  return { command: keep.map((s) => clean(s.text)).join(shell === 'powershell' ? '; ' : ' && '), tests: tests.join(' && '), rest: core(all).some((s) => !isTestSegment(s.text)) };
}

/** Paths that a command line deletes or moves away: {file, late}, late if that came after its tests. Wildcards and variables are left out. */
export function removes(cmd, cwd) {
  const out = [], segs = segments(cmd), tests = segs.findLastIndex((s) => isTestSegment(s.text));
  for (const [i, s] of segs.entries()) {
    const m = /^(?:(?:sudo|command)\s+)?(rm|rmdir|unlink|del|erase|rd|ri|Remove-Item|mv|move|mi|ren|Move-Item|git\s+rm|git\s+mv)\s+(.+)$/s.exec(strip(s.text));
    if (!m) continue;
    const words = [...m[2].matchAll(/"([^"]*)"|'([^']*)'|((?:\\.|[^\s"'\\]|\\)+)/g)].map((w) => w[1] ?? w[2] ?? w[3]).filter((w) => w && !/^-|[*?$`%[\]{}<>]/.test(w));
    if (/mv|move|mi$|ren/i.test(m[1])) words.pop();
    for (const w of words) out.push({ file: path.resolve(cwd, fromBash(w)), late: tests >= 0 && i > tests });
  }
  return out;
}

const fromBash = (p) => (process.platform === 'win32' ? p.replace(/^\/([a-z])(?=\/|$)/i, '$1:/') : p);
/** The folder a command line really worked in: a plain leading `cd folder` counts. */
export function workFolder(cmd, cwd) {
  let dir = cwd;
  for (const s of segments(cmd)) {
    const m = /^(?:cd|pushd|Set-Location)\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))$/.exec(s.text), to = m && (m[1] ?? m[2] ?? m[3]);
    if (!to) break;
    if (/[$`~*]|^-/.test(to)) return dir;
    dir = path.resolve(dir, fromBash(to));
  }
  return dir;
}

/** What the record says about the result: {outcome: passed|failed|unknown, why}. Never more than the record shows. */
export function testOutcome(c) {
  const a = analyse(c.command), s = testSummary(c.output || '');
  if (c.state !== 'done') return { outcome: 'unknown', why: c.why || 'no result was recorded', summary: s?.line };
  const said = s ? `the output says "${s.line}"` : null;
  if (c.exit !== 0 && c.exit != null) {
    if (a.failMeansFail) return { outcome: 'failed', why: `exit code ${c.exit}`, summary: s?.line };
    if (s?.failed) return { outcome: 'failed', why: said, summary: s.line };
    return { outcome: 'unknown', why: `the whole command line ended with exit code ${c.exit}, but it did more than run the tests`, summary: s?.line };
  }
  if (s?.failed && c.exit === 0 && a.zeroMeansPass) return { outcome: 'unknown', why: `the exit code was 0, but ${said}`, summary: s.line };
  if (s?.failed) return { outcome: 'failed', why: said, summary: s.line };
  if (c.exit === 0 && a.zeroMeansPass && !c.masked) return { outcome: 'passed', why: 'exit code 0', summary: s?.line };
  if (s?.trouble) return { outcome: 'unknown', why: `${said}, but also "${s.trouble.slice(0, 120)}"`, summary: s.line };
  if (s) return { outcome: 'passed', why: said, summary: s.line };
  return { outcome: 'unknown', why: 'the exit code belongs to another part of the command line and the output has no test summary' };
}
