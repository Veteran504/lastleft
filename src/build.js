/** Turns a project and a saved session into statements, each with its source and a way to check it again. */
import fs from 'node:fs';
import path from 'node:path';
import { inside, list, norm, plain, plural, realOr, sha, slash, time } from './util.js';
import { redact } from './redact.js';
import { gitState, hashFiles, modified, snapshot, statusWord } from './git.js';
import { analyse, segments, testOutcome, workFolder } from './commands.js';
import { readerFor } from './readers/index.js';

export const FORMAT = 1;
const MAX = { requests: 5, request: 4000, files: 60, commands: 8, errors: 5, quote: 700 };

const lineHash = (l) => sha(l.trim()).slice(0, 16);
/** Looks for an edit's lines in a file. The first and last may be parts of longer lines, so the whole line is what gets remembered. */
export function findLines(abs, text) {
  const want = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 3).slice(0, 400);
  let content;
  try { content = fs.readFileSync(abs, 'utf8'); } catch { return { total: want.length, lines: [] }; }
  const all = content.split(/\r?\n/).map((l) => l.trim()), whole = new Set(all), lines = [];
  for (const w of want) { const hit = whole.has(w) ? w : content.includes(w) ? all.find((l) => l.includes(w)) : null; if (hit) lines.push(lineHash(hit)); }
  return { total: want.length, lines };
}
export function linesPresent(abs, hashes) {
  try { const have = new Set(fs.readFileSync(abs, 'utf8').split(/\r?\n/).map(lineHash)); return hashes.filter((h) => have.has(h)).length; } catch { return 0; }
}
const cutTo = (s, n) => (s.length <= n ? s : `${s.slice(0, n)}\n[cut here: ${s.length - n} more characters are in the source]`);
const lastLines = (s, n = 8) => s.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()).slice(-n).join('\n').slice(-MAX.quote);
const same = (c) => c.command.replace(/\s+/g, ' ').trim();

export function build({ project, session, notes = [], problems = [], live = false, now = Date.now() }) {
  const statements = [];
  const add = (kind, text, source, check, extra = {}) => statements.push({ id: `S${statements.length + 1}`, kind, text, source, check, ...extra });
  const from = (e) => ({ ...e.src, text: readerFor(session.app).where(e.src), time: e.time });
  const events = session?.events ?? [];
  const pick = (type) => events.filter((e) => e.type === type);

  // --- what was asked ---
  if (session) {
    const requests = pick('request');
    requests.slice(-MAX.requests).forEach((e, i, a) => add('request', i === a.length - 1 ? 'The last request' : 'An earlier request', from(e), { type: 'log' }, { quote: cutTo(e.text, MAX.request), time: e.time }));
    const stop = pick('stop').at(-1), after = stop ? events.slice(events.indexOf(stop) + 1).some((e) => e.type === 'say' || e.type === 'command') : true;
    const text = `The session's last activity was ${time(session.end)}${stop && !after ? `, and it ended with this message: "${stop.text.split('\n')[0].slice(0, 200)}"` : ''}`;
    add('session', live ? `This was written from inside the session, ${time(now)}` : text, { app: session.app, text: `${session.label} session ${session.id}` }, { type: 'session', app: session.app, mark: session.mark, live });
    if (!requests.length) problems.push('no request from you was found in the session');
  }

  // --- the plan: quoted, never worked out ---
  for (const n of notes) add('note', { goal: 'Goal', next: 'Next step, as noted when saving', dead: 'Dead end, already ruled out', note: 'Note' }[n.kind] ?? 'Note', { text: `note given to "lastleft save" ${time(n.time)}`, time: n.time }, { type: 'opinion' }, { quote: n.text, note: n });
  if (session) {
    const step = nextStep(events);
    if (step) add('next', step.stated ? "The agent's last stated next step" : 'No next step was stated. The last thing the agent said', from(step.event), { type: 'opinion', log: true }, { quote: step.text });
    const todo = openTodos(pick('todo'));
    if (todo.open.length) add('next', `Still open on the agent's own to-do list (${plural(todo.open.length, 'item')})`, from(todo.event), { type: 'opinion', log: true }, { quote: todo.open.map((t) => `- ${t}`).join('\n') });
  }

  // --- the project now ---
  let state = null, snap = null;
  if (project.git) {
    state = gitState(project.root);
    const src = { text: 'git, when this handoff was made', time: now };
    add('git', state.branch ? `The branch is ${state.branch}` : 'No branch is checked out (detached HEAD)', src, { type: 'branch', branch: state.branch });
    if (session?.branch && session.branch !== state.branch) add('git', `The session worked on the branch ${session.branch}`, { app: session.app, text: `${session.label} session ${session.id}` }, { type: 'branch', branch: session.branch });
    const late = session?.end && state.headTime > session.end + 5000;
    add('git', state.head ? `The last commit is ${state.head.slice(0, 9)} "${state.subject}"${late ? `, and git moved to it ${time(state.headTime)}, after the session's last activity` : ''}` : 'There are no commits yet', src, { type: 'head', head: state.head, ...(late && { after: true }) });
    const lateOp = session?.end && state.opTime > session.end + 5000;
    if (state.operation) add('git', `A ${state.operation} is half finished${state.conflicts.length ? `, with conflicts in ${list(state.conflicts)}` : ' with no conflicted files left'}${lateOp ? `. It was started ${time(state.opTime)}, after the session's last activity` : ''}`, src, { type: 'operation', operation: state.operation, conflicts: state.conflicts, ...(lateOp && { after: true }) });
    else if (state.conflicts.length) add('git', `There are unresolved conflicts in ${list(state.conflicts)}`, src, { type: 'operation', operation: null, conflicts: state.conflicts });
  }
  snap = snapshot(project, state);
  if (!snap) problems.push('there are too many files here to fingerprint without git, so changes to files not listed go unnoticed');

  // --- files changed ---
  const root = realOr(project.root);
  const relOf = (f) => { const r = inside(project.root, f) ? path.relative(project.root, f) : inside(root, realOr(f)) ? path.relative(root, realOr(f)) : null; return r === null ? path.resolve(f) : slash(r); };
  const edits = new Map();
  for (const e of pick('edit')) {
    const key = norm(path.resolve(project.root, relOf(e.file))), old = edits.get(key);
    edits.set(key, { rel: old?.rel ?? relOf(e.file), last: e, count: (old?.count ?? 0) + 1, text: e.text ?? (e.by === 'a command' ? null : old?.text ?? null) });
  }
  for (const p of state?.files.keys() ?? []) { const k = norm(path.resolve(project.root, p)); edits.set(k, { ...(edits.get(k) ?? { last: null }), rel: p }); }
  const outside = [...edits.values()].filter((f) => path.isAbsolute(f.rel));
  const files = [...edits.values()].filter((f) => f.rel && f.rel !== '.lastleft' && !f.rel.startsWith('.lastleft/'))
    .sort((a, b) => Number(path.isAbsolute(a.rel)) - Number(path.isAbsolute(b.rel)) || (b.last?.time ?? 0) - (a.last?.time ?? 0) || (a.rel < b.rel ? -1 : 1));
  // Changes that were there before the session, in files it never touched, are one line together.
  const before = session?.start ? files.filter((f) => { if (f.last || path.isAbsolute(f.rel)) return false; try { return fs.statSync(path.join(project.root, f.rel)).mtimeMs < session.start - 1000; } catch { return false; } }) : [];
  const listed = files.filter((f) => !before.includes(f)).slice(0, MAX.files);
  const hashes = hashFiles(project.root, listed.map((f) => f.rel), project.git);
  for (const f of listed) {
    const abs = path.resolve(project.root, f.rel), hash = hashes[f.rel], bits = [];
    if (f.last) bits.push(`edited by ${f.last.by} ${time(f.last.time)}`);
    const word = statusWord(state?.files.get(f.rel));
    if (word) bits.push(/^[0-9a-f]+\+/.test(hash ?? '') ? 'a submodule with uncommitted changes inside' : word); else if (hash === null) bits.push('no longer there'); else if (project.git && f.last && !path.isAbsolute(f.rel)) bits.push('no uncommitted changes');
    let text = `${f.rel}: ${bits.join('; ') || 'changed'}`;
    const check = { type: 'file', path: f.rel, hash };
    let written = null;
    if (hash) { try { written = fs.statSync(abs).mtimeMs; } catch { /* gone */ } }
    const late = session?.end && written > session.end + 5000;
    if (f.text && typeof hash === 'string') {
      Object.assign(check, findLines(abs, f.text));
      check.present = check.lines.length;
      if (check.present < check.total) text += `. ${check.present ? `Only ${check.present} of ${check.total} lines from` : 'Nothing of'} the agent's last edit ${check.present ? 'are' : 'is'} in the file, so something changed it ${late || !session?.end ? 'later' : 'before the session ended'}`;
    }
    if (late) { text += `. It was written${f.last ? ' again' : ''} ${time(written)}, after the session's last activity`; check.after = true; }
    // Written by the agent and not there: nobody can say from the log whether the agent took it away.
    if (hash === null && f.last && !f.last.deleted) check.missing = true;
    add('file', text, f.last ? from(f.last) : { text: 'git status, when this handoff was made', time: now }, check, { path: f.rel });
  }
  if (snap && project.git) {
    const n = files.length - listed.length - before.length;
    const rest = [n > 0 ? `${plural(n, 'more file')} changed but not listed here` : '', before.length ? `${plural(before.length, 'other file')} already had uncommitted changes before the session: ${list(before.map((f) => f.rel), 4)}` : ''].filter(Boolean).join('. ');
    add('tree', rest || (files.length > outside.length ? 'No other file differs from the last commit' : 'No file differs from the last commit'), { text: 'git status, when this handoff was made', time: now }, { type: 'tree', except: listed.map((f) => f.rel) });
  } else if (snap) add('tree', `The folder holds ${plural(Object.keys(snap.over).length, 'file')}, fingerprinted for later comparison`, { text: 'the folder itself, when this handoff was made', time: now }, { type: 'tree', except: listed.map((f) => f.rel) });

  // --- results of commands ---
  const all = pick('command').map((c) => Object.assign(c, { start: c.cwd, cwd: workFolder(c.command, c.cwd) }));
  const here = (c) => inside(root, realOr(c.cwd)), commands = all.filter(here);
  let mtimes, gone;
  const changedAfter = (c) => {
    gone = new Set();
    const at = events.indexOf(c), files = new Set(events.slice(at + 1).filter((e) => e.type === 'edit' && inside(root, realOr(e.file))).map((e) => relOf(e.file)));
    mtimes ??= [modified(project)];
    const touched = mtimes[0]?.filter((f) => f.mtime > (c.ended ?? c.time) + 500).map((f) => f.path);
    if (!touched) return null;
    for (const f of touched) files.add(f);
    // A deleted file has no time. Unless the session shows it went before this command, nobody can tell.
    const before = new Set(events.slice(0, at).filter((e) => e.type === 'edit').map((e) => relOf(e.file)));
    for (const [f, st] of state?.files ?? []) if (st.includes('D') && !before.has(f) && !files.has(f)) gone.add(f);
    for (const f of listed) if (f.last && hashes[f.rel] === null && !path.isAbsolute(f.rel) && !files.has(f.rel)) gone.add(f.rel);
    return [...files].filter((f) => f !== '.lastleft' && !f.startsWith('.lastleft/')).sort();
  };
  const result = (kind, text, c, outcome, quote) => add(kind, text, from(c), { type: 'result', command: c.command, cwd: slash(path.relative(root, realOr(c.start)) || '.'), shell: c.shell, outcome, exit: c.exit, changed: changedAfter(c), gone: [...gone] }, { quote, command: c.command });
  const tests = commands.filter((c) => analyse(c.command).isTest);
  // A run that was cut off says nothing about the code; the last one with a result does.
  const test = tests.findLast((c) => testOutcome(c).outcome !== 'unknown') ?? tests.at(-1);
  if (test) {
    const r = testOutcome(test);
    result('test', r.outcome === 'unknown' ? `The last test run ${time(test.time)} has no known result: ${r.why}` : `The last known test run ${r.outcome} ${time(test.ended ?? test.time)} (${r.why})`, test, r.outcome, r.outcome === 'failed' ? lastLines(test.output, 14) : r.summary);
  } else if (session) add('test', 'No test run was found in the session', { text: `${session.label} session ${session.id}` }, { type: 'none' });

  const last = new Map();
  // The same tests with another `| tail` are still the same tests.
  for (const c of commands) last.set(`${c.cwd} ${analyse(c.command).test ?? same(c)}`, c);
  const isProbe = (c) => /^(?:grep|rg|diff|cmp|which|where|test|\[|ls|find|fc|findstr|cat|head)\b/.test(segments(c.command).at(-1)?.text ?? '');
  const failed = [...last.values()].filter((c) => {
    if (c === test) return false;
    if (analyse(c.command).isTest) return testOutcome(c).outcome === 'failed';
    return c.state === 'done' && c.exit > 0 && !isProbe(c);
  });
  for (const c of failed.slice(-MAX.errors)) result('error', `A command failed ${time(c.ended ?? c.time)} ${analyse(c.command).isTest ? `(${testOutcome(c).why})` : `with exit code ${c.exit}`} and the same command did not succeed later`, c, 'failed', lastLines(c.output));
  for (const c of all.filter((x) => x.state === 'open').slice(-2)) add('error', 'A command was started and no result was recorded; the session stopped first', from(c), { type: 'opinion', log: true, why: 'whether it finished is unknown' }, { command: c.command });
  const shown = new Set([test, ...failed]);
  for (const c of all.filter((x) => !shown.has(x) && x.state !== 'open').slice(-MAX.commands)) {
    const how = c.state === 'done' ? (c.exit === null ? `finished (${c.why})` : `ended with exit code ${c.exit}`) : `has no known result: ${c.why}`;
    add('command', `Run ${time(c.time)}${here(c) ? '' : ` in another folder, ${c.cwd}`}; it ${how}`, from(c), { type: 'log' }, { command: c.command });
  }

  problems.push(...(session?.problems ?? []));
  for (const s of statements) {
    s.text = redact(plain(s.text));
    if (s.quote) s.quote = redact(plain(s.quote));
    if (s.command) { const r = redact(plain(s.command)); if (s.check.type === 'result') { s.check.command = r; s.check.partial = r !== s.command; } s.command = r; }
  }
  return {
    tool: 'lastleft', format: FORMAT, created: now,
    project: { git: project.git, why: project.why }, snapshot: snap,
    session: session && { app: session.app, label: session.label, id: session.id, start: session.start, end: session.end },
    statements, problems: [...new Set(problems)].map(redact),
  };
}

const NEXT = /^\W*(?:the\s+)?(?:next(?!\.?js\b)(?:\s+(?:steps?|up|i|we|is|comes))?\b|remaining\b|still (?:to do|left|open|needs?)|to do\b|todo\b|what(?:'s| is) left)|\b(?:next,? i(?:'ll| will|'m| need)|i(?:'ll| will|'m going to| am going to)|the next step|let me (?:now|next))\b/i;
/** The latest passage where the agent itself says what comes next, quoted. Otherwise its last words, marked as such. */
export function nextStep(events) {
  const says = events.filter((e) => e.type === 'say');
  if (!says.length) return null;
  for (const e of says.slice(-6).reverse()) {
    const lines = e.text.split('\n');
    const i = lines.findLastIndex((l) => { const t = l.replace(/\u2019/g, "'"); return NEXT.test(t) && !/\b(?:if|when|whenever|once|unless)\b[^.]*\bi(?:'ll| will)\b|\b(?:tell|let) me (?:know|if)\b/i.test(t); });
    if (i < 0) continue;
    let j = i + 1;
    // A heading or a line ending in ":" introduces a list: take the list too.
    if (/:\W*$|^#/.test(lines[i].trim()) || lines[i].trim().length < 25) { while (j < lines.length && j < i + 13 && (lines[j].trim() ? !/^#/.test(lines[j]) : j === i + 1)) j++; }
    return { event: e, stated: true, text: cutTo(lines.slice(i, j).join('\n').trim(), 1200) };
  }
  const e = says.at(-1);
  return { event: e, stated: false, text: cutTo(e.text.trim().split(/\n\s*\n/).at(-1), 1200) };
}
function openTodos(events) {
  let items = new Map();
  for (const e of events) {
    if (e.all) items = new Map(e.all.map((t, i) => [`#${i}`, t]));
    else items.set(e.id, { ...items.get(e.id), ...(e.text ? { text: e.text } : {}), done: e.done });
  }
  return { open: [...items.values()].filter((t) => !t.done && t.text).map((t) => t.text), event: events.at(-1) };
}
