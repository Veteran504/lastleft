/** Turns a project and a saved session into statements, each with its source and a way to check it again. */
import fs from 'node:fs';
import path from 'node:path';
import { inside, list, norm, plain, plural, realOr, sha, slash, time } from './util.js';
import { redact } from './redact.js';
import { gitState, hashFiles, modified, snapshot, statusWord } from './git.js';
import { analyse, besides, core, covers, display, essence, isProbe, provesSuccess, removes, segments, testOutcome, testsIn, workFolder } from './commands.js';
import { readerFor } from './readers/index.js';

export const FORMAT = 1;
const MAX = { requests: 5, request: 4000, answers: 4, files: 60, commands: 8, errors: 5, quote: 700, plan: 4000 };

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
/** Which requests to list: the first (usually the task), the last, and between them rather the long ones than "yes" and "go on". */
function choose(requests, max) {
  if (requests.length <= max) return requests;
  const keep = new Set([requests[0], requests.at(-1)]), rest = requests.slice(1, -1).reverse();
  for (const e of [...rest.filter((e) => e.text.length > 30), ...rest]) if (keep.size < max) keep.add(e);
  return requests.filter((e) => keep.has(e));
}

const GO_ON = String.raw`(?:carry(?:ing)? on|continue(?! button)|go on|go ahead|pick(?:ing)? (?:it |this )?up|keep going|proceed|do the next step|resume(?= (?:the )?(?:work|task|session)|\W*$)|weiter|mach\w* .{0,12}weiter|weitermachen|fortsetzen|contin[u\u00fa]a\w*|sigue|reprends|riprendi)\b`;
/** Does this request ask to go on with the work? Only if it opens with that, or is hardly more than that; not when it quotes a label. */
export function carriesOn(text) {
  const t = text.replace(/["\u201c\u201d\u00ab\u00bb`][^"\u201c\u201d\u00ab\u00bb`]*["\u201c\u201d\u00ab\u00bb`]/g, ' ').trim();
  return new RegExp(`^\\W*(?:(?:yes|ok|okay|please|now|so|let'?s|can you|could you|just|and|then|bitte|ja)\\W+){0,3}${GO_ON}`, 'i').test(t) || (t.length <= 45 && new RegExp(`\\b${GO_ON}|\\bleft off\\b`, 'i').test(t));
}
const ONLY_ON = new RegExp(`^\\W*(?:\\w+\\W+){0,2}${GO_ON}(?:\\W+(?:working|with (?:it|that|this|the work|your work)|from (?:there|here)|(?:from )?where you left off|please|now|then))*\\W*$`, 'i');
/** Paragraphs, each with a note whether it asks something. Code doesn't ask: `a ? b : c`. */
const paragraphs = (t) => { let code = false; return t.trim().split(/\n\s*\n/).map((text) => { const bare = text.split('\n').filter((l) => { const fence = /^\s*(?:```|~~~)/.test(l); if (fence) code = !code; return !fence && !code; }).join('\n').replace(/`[^`\n]*`/g, ''); return { text, asks: /\?(?=["'\u201d\u2019)*_\s]|$)/.test(bare) }; }); };
/** What a short answer such as "yes" or "the second one" came after: the end of the agent's last message, from its questions on. */
function repliedTo(e, events) {
  if (e.text.length > 160) return null;
  const back = events.slice(0, events.indexOf(e)).findLast((x) => ['say', 'request', 'stop', 'summary'].includes(x.type));
  if (back?.type !== 'say') return null;
  const all = paragraphs(back.text), tail = all.slice(-2).some((x) => x.asks);
  if (ONLY_ON.test(e.text) && !tail) return null;
  let i = all.findIndex((x) => x.asks);
  if (i < 0) return /\b(?:tell me|let me know|say|choose|pick|reply|answer)\b/i.test(all.at(-1).text) ? endOf(back.text, 1500) : null;
  // Too long: begin at a later question. The end, where the last one stands, always stays.
  const from = (n) => all.slice(n).map((x) => x.text).join('\n\n');
  while (from(i).length > 3000) { const next = all.findIndex((x, n) => n > i && x.asks); if (next < 0) break; i = next; }
  return from(i).length > 3000 ? endOf(from(i), 3000) : from(i);
}
const SECRET = /\b(?:pass(?:word|phrase|code)?|passwd|secret|token|api.?key|key|credentials?|pin|passwort|kennwort|contrase\u00f1a|mot de passe)\b/i;
/** Something typed in answer to a question about a password or key, that is not one of the choices offered. */
const isSecret = (question, answer, choices = []) => SECRET.test(question) && !choices.includes(answer) && /^\S{6,}$/.test(answer.trim()) && !/^[a-z]+[.!]?$/i.test(answer.trim());
/** The last paragraphs of a text, as many as fit. */
function endOf(t, max) {
  const parts = t.trim().split(/\n\s*\n/);
  let text = parts.pop();
  while (parts.length && text.length + parts.at(-1).length < max) text = `${parts.pop()}\n\n${text}`;
  return text.length > max ? `[...] ${text.slice(-max)}` : text;
}
const OPEN = /\b(?:pending|current work|next (?:steps?|moves?)|work state|active|blocked|remaining|left to do|to.?do|open (?:tasks?|items?|questions?)|unfinished|in progress)\b/i;
/** From the summary an app makes when a session gets too long: the parts about what is open. Without such headings, its end. */
function openParts(text) {
  const t = text.replace(/\n+(?:If you need specific details from before compaction|(?:Please )?continue the conversation from where)[\s\S]*$/i, '').trim();
  const out = [], marked = /^#{1,5}\s+\S/m.test(t);
  let depth = 0, code = false, number = 0;
  for (const l of t.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(l)) code = !code;
    // Headings are "## Pending", or, where the summary has none of those, "7. Pending Tasks:" and "**Pending**".
    const h = code ? null : marked ? /^(#{1,5})\s+(.+)$/.exec(l) : /^()(\d{1,2}\.\s+\*{0,2}[A-Z][^:]{3,60}:\*{0,2})\s*$/.exec(l) ?? /^()(\*\*[^*]{3,40}\*\*:?)\s*$/.exec(l);
    const n = h && !marked ? Number(/^\d+/.exec(h[2])?.[0] ?? number + 1) : 0;
    if (h && (marked || n > number)) { number = n; const d = h[1].length || 9; if (OPEN.test(h[2])) depth ||= d; else if (d <= depth) depth = 0; }
    if (depth) out.push(l);
  }
  const hit = out.join('\n').trim();
  return hit.length > 40 ? hit : endOf(t, 1200);
}

export function build({ project, session, notes = [], problems = [], live = false, prior = null, now = Date.now() }) {
  const statements = [];
  const add = (kind, text, source, check, extra = {}) => statements.push({ id: `S${statements.length + 1}`, kind, text, source, check, ...extra });
  const from = (e) => ({ ...e.src, text: readerFor(session.app).where(e.src), time: e.time });
  const events = withRemovals(session?.events ?? []);
  const after = (e) => { const later = events.slice(events.indexOf(e) + 1), n = (type) => later.filter((x) => x.type === type).length; return [n('command') && plural(n('command'), 'command'), n('edit') && plural(n('edit'), 'edit')].filter(Boolean).join(' and '); };
  const pick = (type) => events.filter((e) => e.type === type);

  // --- what was asked ---
  if (session) {
    const hideTyped = (e, asked) => (asked && isSecret(paragraphs(asked).findLast((x) => x.asks)?.text ?? '', e.text) ? '[hidden]' : cutTo(e.text, MAX.request));
    const requests = pick('request'), shown = choose(requests, MAX.requests);
    // A session that went on from an earlier handoff often holds only "carry on". The task is in the one before.
    for (const p of prior?.requests ?? []) statements.push({ ...p, id: `S${statements.length + 1}` });
    shown.forEach((e) => add('request', e === requests.at(-1) ? 'The last request' : e === requests[0] ? 'The first request of the session' : 'An earlier request', from(e), { type: 'log' }, { quote: hideTyped(e, repliedTo(e, events)), time: e.time, of: session.id, reply: repliedTo(e, events) }));
    if (shown.length < requests.length) problems.push(`${plural(requests.length - shown.length, 'more request')} in the session ${requests.length - shown.length === 1 ? 'is' : 'are'} not listed`);
    const asked = pick('answer');
    for (const e of asked.slice(-MAX.answers)) add('answer', plural(e.pairs.length, "The user's answer to a question of the agent", `The user's answers to ${e.pairs.length} questions of the agent`).replace(/^\d+ /, ''), from(e), { type: 'log' }, { quote: cutTo(e.pairs.map(({ q, a, choices }) => `${q}\n→ ${isSecret(q, a, choices) ? '[hidden]' : a}`).join('\n'), MAX.request), time: e.time, of: session.id });
    if (asked.length > MAX.answers) problems.push(`${plural(asked.length - MAX.answers, 'earlier round')} of answers to the agent's questions ${asked.length - MAX.answers === 1 ? 'is' : 'are'} not listed`);
    const stop = pick('stop').at(-1), more = stop ? events.slice(events.indexOf(stop) + 1).some((e) => e.type === 'say' || e.type === 'command') : true;
    const text = `The session's last activity was ${time(session.end)}${stop && !more ? `, and it ended with this message: "${stop.text.split('\n')[0].slice(0, 200)}"` : ''}`;
    add('session', live ? `This was written from inside the session, ${time(now)}` : text, { app: session.app, text: `${session.label} session ${session.id}` }, { type: 'session', app: session.app, mark: session.mark, live });
    if (prior) add('session', `This session ${prior.read ? 'went on from the handoff' : prior.sure === false ? 'was given the briefing, and perhaps worked on something else,' : 'was given the briefing'} of ${prior.session.label} session ${prior.session.id}, last active ${time(prior.session.end)}`, { text: 'the handoff before this one' }, { type: 'opinion', why: 'what the earlier session did is known only from its own handoff' });
    if (!requests.length) problems.push('no request from you was found in the session');
  }

  // --- the plan: quoted, never worked out ---
  for (const n of notes) add('note', `${n.prior ? 'From the session before: ' : ''}${{ goal: 'Goal', next: 'Next step, as noted when saving', dead: 'Dead end, already ruled out', note: 'Note' }[n.kind] ?? 'Note'}`, { text: `note given to "lastleft save" ${time(n.time)}`, time: n.time }, { type: 'opinion' }, { quote: n.text, note: n });
  if (session) {
    const step = nextStep(events);
    if (step) add('next', `${step.stated ? "The agent's last stated next step" : 'No next step was recognised. The last thing the agent said'}${step.since ? ` (${step.since} came after it)` : ''}`, from(step.event), { type: 'opinion', log: true }, { quote: step.text });
    const plan = pick('plan').findLast((e) => e.text && e.agreed !== false), sum = pick('summary').at(-1);
    if (plan) add('plan', `The plan the agent presented ${time(plan.time)}, ${plan.agreed ? 'and the user agreed to' : 'with no answer in the record'}`, from(plan), { type: 'opinion', log: true, why: 'how much of a plan is done is not recorded' }, { quote: cutTo(plan.text, MAX.plan), time: plan.time, of: session.id, agreed: plan.agreed });
    if (sum) add('summary', `The agent's own summary, ${time(sum.time)}, when the session had become too long; what was open then${after(sum) ? ` (${after(sum)} came after it)` : ''}`, from(sum), { type: 'opinion', log: true, why: "the agent's own words, not facts" }, { quote: cutTo(openParts(sum.text), 3000) });
    // What was still open when it stopped: nothing was said after it.
    const waits = pick('open').filter((e) => !events.slice(events.indexOf(e) + 1).some((x) => ['say', 'request', 'answer'].includes(x.type)));
    for (const e of waits.slice(-4)) add('next', e.what === 'question' ? 'The agent had asked this, and it was not answered' : 'A subagent was at work on this when the session stopped', from(e), { type: 'opinion', log: true, why: 'what was open can only be read in the log' }, { quote: e.text });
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
  const before = session?.start ? files.filter((f) => { if (f.last || prior?.files.has(f.rel) || path.isAbsolute(f.rel)) return false; try { return fs.statSync(path.join(project.root, f.rel)).mtimeMs < session.start - 1000; } catch { return false; } }) : [];
  const listed = files.filter((f) => !before.includes(f)).slice(0, MAX.files);
  const hashes = hashFiles(project.root, listed.map((f) => f.rel), project.git);
  for (const f of listed) {
    const abs = path.resolve(project.root, f.rel), hash = hashes[f.rel], bits = [];
    if (f.last) bits.push(`${(hash === null && f.last.deleted) || 'edited'} by ${f.last.by} ${time(f.last.time)}`); else if (prior?.files.has(f.rel)) bits.push('edited in the session before');
    const lead = [f.rel, bits.join('; ')].filter(Boolean).join(': ');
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
    add('file', text, f.last ? from(f.last) : { text: 'git status, when this handoff was made', time: now }, check, { path: f.rel, lead });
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
    const touched = mtimes[0]?.filter((f) => f.mtime > (c.away ? c.time : c.ended ?? c.time) + 500).map((f) => f.path);
    if (!touched) return null;
    for (const f of touched) files.add(f);
    // A deleted file has no time. Unless the session shows it went before this command, nobody can tell.
    const before = new Set(events.slice(0, at).filter((e) => e.type === 'edit').map((e) => relOf(e.file)));
    for (const [f, st] of state?.files ?? []) if (st.includes('D') && !before.has(f) && !files.has(f)) gone.add(f);
    for (const f of listed) if (f.last && !(f.last.deleted && events.indexOf(f.last) < at) && hashes[f.rel] === null && !path.isAbsolute(f.rel) && !files.has(f.rel)) gone.add(f.rel);
    return [...files].filter((f) => f !== '.lastleft' && !f.startsWith('.lastleft/')).sort();
  };
  // A line with tests is shown as its tests, and what else it did in a few words: it may have published something.
  const seen = (c) => { const all = display(c.command), also = analyse(c.command).isTest && all.length > 80 ? besides(c.command) : null; return also === null ? { show: all } : { show: testsIn(c.command), also }; };
  const result = (kind, text, c, outcome, quote) => add(kind, text, from(c), { type: 'result', command: c.command, cwd: slash(path.relative(root, realOr(c.start)) || '.'), shell: c.shell, outcome, exit: c.exit, changed: changedAfter(c), gone: [...gone] }, { quote, command: c.command, ...seen(c) });
  const folder = (c) => slash(path.relative(root, realOr(c.cwd))), where = (c) => (folder(c) ? ` in ${folder(c)}` : '');
  const tests = commands.filter((c) => analyse(c.command).isTest), shownTests = new Set();
  // In a repository of several packages every folder has its own last run.
  for (const dir of [...new Set(tests.map(folder).reverse())].slice(0, 4)) {
    const runs = tests.filter((c) => folder(c) === dir);
    // A run that was cut off says nothing about the code; the last one with a result does.
    const test = runs.findLast((c) => testOutcome(c).outcome !== 'unknown') ?? runs.at(-1), r = testOutcome(test);
    shownTests.add(test);
    result('test', r.outcome === 'unknown' ? `The last test run${where(test)} ${time(test.time)} has no known result: ${r.why}` : `The last known test run${where(test)} ${r.outcome} ${time(test.ended ?? test.time)} (${r.why})`, test, r.outcome, r.outcome === 'failed' || (r.outcome === 'unknown' && test.exit > 0) ? lastLines(test.output, 14) : r.summary);
  }
  if (!tests.length && session) add('test', 'No test command was recognised in the session', { text: `${session.label} session ${session.id}` }, { type: 'none' });

  // A failure stands until the same command (with another `| tail`, or after `cd`) is seen to succeed.
  // A line of several commands stands until each of them, or the whole line, is.
  const open = new Map(), id = (dir, text) => `${dir} ${analyse(text).test ?? essence(text)}`;
  const parts = (c) => core(segments(c.command)).map((g) => id(c.cwd, g.text));
  const fail = (key, c, need) => { open.delete(key); open.set(key, { c, need: new Set(need) }); };
  const works = (key) => { open.delete(key); for (const [k, f] of open) if (f.need.delete(key) && !f.need.size) open.delete(k); };
  for (const c of commands) {
    const whole = `${c.cwd} ${essence(c.command)}`;
    if (c.state !== 'done') continue;
    if (analyse(c.command).isTest) {
      const { outcome } = testOutcome(c);
      if (outcome === 'failed') { const key = id(c.cwd, c.command); fail(key, c, [key]); } else if (outcome === 'unknown' && c.exit > 0) fail(whole, c, parts(c));
      if (outcome === 'passed') { for (const [k, f] of open) if (f.need.size < 2 && analyse(f.c.command).isTest && folder(f.c) === folder(c) && covers(c.command, f.c.command)) open.delete(k); works(id(c.cwd, c.command)); }
    } else if (c.exit > 0 && !isProbe(c.command)) fail(whole, c, parts(c));
    if (c.exit === 0 && provesSuccess(c.command)) { open.delete(whole); for (const key of parts(c)) works(key); }
  }
  const failed = [...open.values()].map((f) => f.c).filter((c) => !shownTests.has(c));
  if (failed.length > MAX.errors) problems.push(`${plural(failed.length - MAX.errors, 'earlier failed command')} ${failed.length - MAX.errors === 1 ? 'is' : 'are'} not listed`);
  for (const c of failed.slice(-MAX.errors)) result('error', `A command${where(c)} failed ${time(c.ended ?? c.time)} ${analyse(c.command).isTest ? `(${testOutcome(c).why})` : `with exit code ${c.exit}`} and was not clearly seen to succeed later`, c, 'failed', lastLines(c.output));
  for (const c of all.filter((x) => x.state === 'open' && !(live && /\blastleft\b.*\ssave\b/.test(x.command))).slice(-2)) add('error', 'A command was started and no result was recorded; the session stopped first', from(c), { type: 'opinion', log: true, why: 'whether it finished is unknown' }, { command: c.command, show: display(c.command) });
  const shown = new Set([...shownTests, ...failed]);
  for (const c of all.filter((x) => !shown.has(x) && x.state !== 'open').slice(-MAX.commands)) {
    const how = c.state === 'done' ? (c.exit === null ? `finished (${c.why})` : `ended with exit code ${c.exit}`) : `has no known result: ${c.why}`;
    add('command', `Run${c.user ? ' by the user' : ''} ${time(c.time)}${here(c) ? where(c) : ` in another folder, ${c.cwd}`}; it ${how}`, from(c), { type: 'log' }, { command: c.command, show: display(c.command) });
  }

  problems.push(...(session?.problems ?? []));
  for (const s of statements) {
    s.text = redact(plain(s.text));
    for (const k of ['quote', 'reply', 'show', 'also']) if (s[k]) s[k] = redact(plain(s[k])); else delete s[k];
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
/** The end of the agent's last message, from the place where it says what comes next, if it does. Older messages are left alone:
 *  what they announced has usually been done since. */
export function nextStep(events) {
  const e = events.findLast((x) => x.type === 'say');
  if (!e) return null;
  const later = events.slice(events.indexOf(e) + 1).filter((x) => x.type !== 'summary'), commands = later.filter((x) => x.type === 'command').length, edits = later.filter((x) => x.type === 'edit').length;
  const since = [commands && plural(commands, 'command'), edits && plural(edits, 'edit')].filter(Boolean).join(' and ') || null;
  const lines = e.text.trim().split('\n');
  const i = lines.findIndex((l) => { const t = l.replace(/\u2019/g, "'"); return NEXT.test(t) && !/\b(?:if|when|whenever|once|unless)\b[^.]*\bi(?:'ll| will)\b|\b(?:tell|let) me (?:know|if)\b/i.test(t); });
  if (i >= 0) return { event: e, stated: true, since, text: cutTo(lines.slice(i).join('\n').trim(), 1200) };
  return { event: e, stated: false, since, text: cutTo(endOf(e.text, 700), 1200) };
}
/** Adds a "deleted" entry where a command took away a file the session had edited, if that file is really gone. */
function withRemovals(events) {
  const edited = new Map(), out = [];
  for (const e of events) {
    out.push(e);
    if (e.type === 'edit') edited.set(norm(e.file), e.file);
    if (e.type !== 'command' || e.state !== 'done' || e.exit !== 0 || !edited.size || !/\b(?:rm|rmdir|unlink|del|erase|rd|ri|Remove-Item|mv|move|mi|ren)\b/i.test(e.command)) continue;
    for (const gone of removes(e.command, workFolder(e.command, e.cwd))) for (const [k, file] of edited) {
      if (!inside(gone.file, file) || fs.existsSync(file)) continue;
      edited.delete(k);
      out.splice(gone.late ? out.length : out.lastIndexOf(e), 0, { type: 'edit', file, text: null, by: 'a command', deleted: gone.moved ? 'moved away' : 'deleted', time: e.ended ?? e.time, src: e.src });
    }
  }
  return out;
}
function openTodos(events) {
  let items = new Map();
  for (const e of events) {
    if (e.all) items = new Map(e.all.map((t, i) => [`#${i}`, t]));
    else items.set(e.id, { ...items.get(e.id), ...(e.text ? { text: e.text } : {}), done: e.done });
  }
  return { open: [...items.values()].filter((t) => !t.done && t.text).map((t) => t.text), event: events.at(-1) };
}
