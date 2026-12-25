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
export const isTestSegment = (text) => !NO_RUN.test(text) && TESTS.some((re) => re.test(strip(text)));

/** Is this a test run, and does the exit code of the whole line belong to the tests? */
export function analyse(cmd) {
  const segs = segments(cmd);
  const i = segs.findLastIndex((s) => isTestSegment(s.text));
  // The line's exit code is that of its last segment. Everything after the tests hides their result, except `&& next`.
  const from = i < 0 ? segs.length - 1 : i;
  const after = segs.slice(from, -1).map((s) => s.sep);
  const pipefail = /\bset\s+-\w*o\s+pipefail|\bset\s+-o\s+pipefail/.test(cmd);
  const zeroOk = after.every((s) => s === '&&' || (s === '|' && pipefail)) && segs.at(-1)?.sep !== '&';
  const alone = segs.length - 1 === from;
  return { isTest: i >= 0, zeroMeansPass: zeroOk, failMeansFail: alone && zeroOk, test: i >= 0 ? segs[i].text : null };
}

/** Finds the test runner's own summary in its output: {line, failed: true|false} or null. */
export function testSummary(output) {
  const lines = output.split('\n').map((l) => l.trim()).filter(Boolean).slice(-400);
  const count = (re, l) => { const m = re.exec(l); return m ? Number(m[1].replace(/,/g, '')) : null; };
  // Only lines that are a summary from their first character on: a test called "shows 2 errors" is none.
  const COUNTS = /^(?:=+ ?|Tests:?\s+)?\d[\d,]* (?:passed|failed|passing|failing|skipped|pending|todo|total|xfailed|xpassed|deselected|warnings?|errors?|flaky|did not run)\b/i;
  const rules = [
    // node:test
    (l) => { const n = count(/^(?:#|ℹ)\s*fail\s+(\d+)$/, l); return n === null ? null : n > 0; },
    // jest, vitest, playwright, pytest, mocha
    (l) => {
      if (!COUNTS.test(l) || l.length > 200) return null;
      const bad = count(/\b(\d[\d,]*) (?:failed|failing)\b/i, l), good = count(/\b(\d[\d,]*) (?:passed|passing)\b/i, l);
      // pytest counts errors too; elsewhere "3 errors" alone is a sentence, not a result
      const errors = /^=|\bin [\d.]+s\b/.test(l) ? count(/\b(\d[\d,]*) errors?\b/i, l) : null;
      return bad || errors ? true : good !== null ? false : null;
    },
    // unittest
    (l) => (/^FAILED \((?:failures|errors)/.test(l) ? true : /^OK(?: \(.*\))?$/.test(l) ? false : null),
    // cargo, go, dotnet
    (l) => (/^test result: FAILED/.test(l) || /^FAIL(?:\s+\S+\s+(?:[\d.]+s|\[)|$)/.test(l) || /^Failed!/.test(l) ? true
      : /^test result: ok/.test(l) || /^ok\s+\S+\s+(?:[\d.]+s|\(cached\))/.test(l) || /^Passed!/.test(l) ? false : null),
    // TAP without a summary
    (l) => (/^not ok \d+\b(?!.*#\s*(?:todo|skip))/i.test(l) ? true : null),
  ];
  let best = null;
  for (const rule of rules) {
    for (const l of lines) {
      const r = rule(l);
      if (r === true) return { line: l, failed: true };
      if (r === false) best = { line: l, failed: false };
    }
    if (best) return best;
  }
  return null;
}

const FILTER = /^(?:tail|head|grep|egrep|rg|tee|cat|sed|awk|wc|sort|uniq|less|more|cut|tr|findstr|Select-Object|Select-String|Out-String|Out-File)\b/i;
/** The command without what doesn't change its meaning: a leading `cd`, output filters, redirections. */
export function essence(cmd) {
  const segs = segments(cmd), out = [];
  segs.forEach((s, i) => { if (!/^(?:cd|pushd|Set-Location|set -|export |echo\b)/.test(s.text) && !(i && segs[i - 1].sep === '|' && FILTER.test(s.text))) out.push(s.text.replace(/\s+(?:\d?>&\d|&>\s*\S+|\d?>>?\s*(?:"[^"]*"|\S+))/g, '')); });
  return (out.length ? out : segs.map((s) => s.text)).join(' && ').replace(/\s+/g, ' ').trim();
}
/** Does test run `b` cover at least what `a` ran? `pytest` covers `pytest tests/x.py -x`. */
export function covers(b, a) {
  const words = (c) => (analyse(c).test ?? '').split(/\s+/).filter((w) => w && !w.startsWith('-') && !/^\d?>/.test(w)), A = words(a), B = words(b);
  return B.length > 0 && B.every((w) => A.includes(w));
}
/** Commands that only look: a non-zero exit code is an answer, not a failure. */
export const isProbe = (cmd) => {
  const raw = segments(cmd).findLast((s) => !FILTER.test(s.text))?.text ?? segments(cmd).at(-1)?.text ?? '', t = strip(raw);
  return /^command -v\b/.test(raw) || /^(?:grep|egrep|rg|diff|cmp|which|where|type|hash|test|\[|ls|dir|find|fc|findstr|cat|head|tail|sed -n|stat|file|Test-Path|Get-Item|Get-ChildItem|Get-Command|pgrep|lsof|ping|curl -sI?|git (?:show|log|diff|status|rev-parse|ls-files|check-ignore|cat-file|grep|merge-base|config --get|remote))\b/.test(t) || /^(?:python[\d.]*|py|node|ruby|perl|php)(?:\s+-\w+)*?\s+-(?:c|e|p|r)\b/.test(t);
};

/** The folder a command line really worked in: a plain leading `cd folder` counts. */
export function workFolder(cmd, cwd) {
  let dir = cwd;
  for (const s of segments(cmd)) {
    const m = /^(?:cd|pushd|Set-Location)\s+(?:"([^"]+)"|'([^']+)'|([^\s"']+))$/.exec(s.text), to = m && (m[1] ?? m[2] ?? m[3]);
    if (!to) break;
    if (/[$`~*]|^-/.test(to)) return dir;
    dir = path.resolve(dir, process.platform === 'win32' ? to.replace(/^\/([a-z])(?=\/|$)/i, '$1:/') : to);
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
  if (s) return { outcome: 'passed', why: said, summary: s.line };
  return { outcome: 'unknown', why: 'the exit code belongs to another part of the command line and the output has no test summary' };
}
