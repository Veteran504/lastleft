import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { plain, plural, realOr, slash, time, UserError, writeFileSafe } from './util.js';
import { changeSettings, cutOff, HOOK_LIMIT, isRunning, reasonToBrief, settingsFile, SINCE } from './auto.js';
import { DIR, excludeFromGit, isIgnored, openProject } from './git.js';
import { findSessions, isCurrent, openSession, prepare, readerFor } from './readers/index.js';
import { build, FORMAT, nextStep } from './build.js';
import { bare, segments } from './commands.js';
import { check, rerun } from './check.js';
import { redact } from './redact.js';
import { briefing, checkText, counts, handoffText } from './render.js';

const HELP = `lastleft: pick up a coding session that stopped, and see what is still true.

Usage: lastleft <command> [options]

  rescue   Make a handoff from git and the latest saved session of this folder.
  save     The same, for the session you are in, with your own notes added.
  check    Test every statement in the handoff against the project now.
  resume   Check, then print a short briefing for the next session.
  setup    Let Claude Code do both by itself: when a session starts and the last one
           was cut off, it gets the briefing. Changes one settings file.

Options for rescue and save
  --session <id|file>  Use this session instead of the latest one
  --app <name>         Only look at claude-code or opencode, or "none" for git alone
  --goal <text>        (save) What this work is for
  --next <text>        (save) The next step
  --dead-end <text>    (save) Something tried that did not work; can be repeated
  --note <text>        (save) Anything else; can be repeated

Options for check and resume
  --rerun              Show the recorded test command, then run it again
  --rerun=<S12>        The same for one statement, by its number
  --timeout <seconds>  Time limit for a command that is run again (600)
  --full               (resume) The whole briefing, however long; normally at most 9,000 characters

Options for setup
  --user               For all your projects, not only this one
  --show               Print what would be added, and change nothing
  --remove             Take it out again

Everywhere
  --dir <folder>       The project folder (default: this one)
  --json               Print JSON
  --help, --version

Handoffs are kept in ${DIR}/ and out of git. Reads Claude Code and OpenCode sessions
without changing them. Uses no AI and no network.
Exit codes: 0 fine, 2 it could not be done; check also gives 1 when something changed.`;

const OPTIONS = {
  session: { type: 'string' }, app: { type: 'string' }, goal: { type: 'string' }, next: { type: 'string' },
  'dead-end': { type: 'string', multiple: true }, note: { type: 'string', multiple: true },
  rerun: { type: 'string' }, timeout: { type: 'string' }, dir: { type: 'string' }, json: { type: 'boolean' },
  full: { type: 'boolean' }, user: { type: 'boolean' }, show: { type: 'boolean' }, remove: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
};
const ALLOWED = {
  rescue: ['session', 'app'], save: ['session', 'app', 'goal', 'next', 'dead-end', 'note'],
  check: ['rerun', 'timeout'], resume: ['rerun', 'timeout', 'full'], setup: ['user', 'show', 'remove'], hook: [],
};

export async function main(argv, { env = process.env, out = (s) => process.stdout.write(s + '\n'), err = (s) => process.stderr.write(s + '\n'), input = () => fs.readFileSync(0, 'utf8') } = {}) {
  if (argv[0] === 'hook') return hook({ env, out, err, input });
  try {
    let args;
    try { args = parseArgs({ args: argv.map((a) => (a === '--rerun' ? '--rerun=tests' : a)), options: OPTIONS, allowPositionals: true }); } catch (e) { throw new UserError(`${e.message.split('. ')[0]}. See "lastleft --help".`); }
    const { values: o, positionals: [cmd, ...rest] } = args;
    if (o.version) { out(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version); return 0; }
    if (o.help || cmd === 'help' || !cmd) { out(HELP); return cmd || o.help ? 0 : 2; }
    if (!Object.hasOwn(ALLOWED, cmd)) throw new UserError(`"${cmd}" is not a command. Use rescue, save, check, resume or setup.`);
    if (rest.length) throw new UserError(`"${rest[0]}" was not expected after "${cmd}". Put quotes around text with spaces.`);
    for (const k of Object.keys(o)) if (!['dir', 'json', ...ALLOWED[cmd]].includes(k)) throw new UserError(`--${k} does not work with "${cmd}".`);
    const dir = path.resolve(o.dir ?? process.cwd());
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new UserError(`There is no folder "${dir}".`);
    await prepare();
    const project = openProject(dir), io = { env, out, err };
    if (cmd === 'setup') return setup(o, project, io);
    return cmd === 'rescue' || cmd === 'save' ? make(cmd, o, project, io) : verify(cmd, o, project, io);
  } catch (e) {
    if (e instanceof UserError) { err(`lastleft: ${e.message}`); return 2; }
    err(`lastleft: something unexpected went wrong: ${e.message}`);
    err(env.LASTLEFT_DEBUG ? e.stack : 'Set LASTLEFT_DEBUG=1 to see where. Reports are welcome: https://github.com/Veteran504/lastleft/issues');
    return 2;
  }
}

function chooseSession(cmd, o, project, env, problems, auto = null) {
  if (o.app && !['claude', 'claude-code', 'opencode', 'none'].includes(o.app)) throw new UserError('--app must be claude-code, opencode or none.');
  if (o.app === 'none') { problems.push('saved sessions were left out, as asked'); return {}; }
  if (o.session) { const s = readerFor(openSession(o.session, env).app).read(openSession(o.session, env)); return { session: s, others: 0 }; }
  const all = findSessions({ project, env, app: o.app, problems, ...auto });
  const own = all.filter((r) => isCurrent(r, env));
  // Rescue is run from a new session about an old one; save is run from the session it is about.
  const order = cmd === 'save' ? [...own, ...all.filter((r) => !own.includes(r))] : [...all.filter((r) => !own.includes(r)), ...own];
  const use = (ref, s, idle = 0) => ({ ref, session: s, others: all.length - 1, own: own.includes(ref), skipped: cmd === 'rescue' && own.length > 0 && !own.includes(ref), idle });
  // Trying again after a limit leaves newer sessions in which nothing happened. The work is in an older one.
  let asked = null, idle = 0, talk = null;
  const did = (s) => s.events.some((e) => e.type === 'edit' || e.type === 'command') || s.planned || s.events.some((e) => e.type === 'todo') ;
  // Files were read and a next step was announced: perhaps a plan, perhaps an answer. An older session that was cut off comes first.
  const plan = (s) => (s.tools ?? 0) > 2 && nextStep(s.events)?.stated;
  let maybe = null;
  for (const ref of order.slice(0, 10)) {
    try {
      const s = readerFor(ref.app).read(ref);
      if (cmd === 'save' && own.includes(ref)) return use(ref, s, idle);
      if (!did(s) && !cutOff(s) && plan(s)) { maybe ??= use(ref, s, idle); continue; }
      if (did(s) && maybe && !(cutOff(s) && maybe.ref.updated - ref.updated < 3 * 864e5)) return maybe;
      if (did(s) && maybe) talk ??= maybe;
      if (did(s)) { if (talk && talk.ref.updated - ref.updated > 3 * 864e5) return talk; if (talk) problems.push(`a newer session (${readerFor(talk.ref.app).label} ${talk.ref.id}) was passed over, because it seems to have only answered a question`); return { ...use(ref, s, idle), talk: talk?.ref }; }
      // A question that was answered is not the work. Remember it, and look for the session that did something.
      if (s.events.some((e) => e.type === 'say')) { if (cutOff(s)) return use(ref, s, idle); talk ??= use(ref, s, idle); continue; }
      if (s.events.some((e) => e.type === 'request')) { asked ??= use(ref, s); idle++; }
      // Someone is already at work here in another window: an automatic briefing would send two agents after one task.
      if (auto && !own.includes(ref) && isRunning(ref, env)) return {};
    } catch (e) { problems.push(`${readerFor(ref.app).label} session ${ref.id} could not be read (${plain(e.message)})`); }
  }
  if (maybe ?? talk) return maybe ?? talk;
  if (asked) return asked;
  problems.push(all.length ? 'the saved sessions for this folder have nothing in them that could be used' : 'no saved Claude Code or OpenCode session was found that was started in this folder. If it was started somewhere else, give its ID or file with --session');
  return {};
}

/** Builds a handoff and writes it. `choice` is a session that was already chosen. */
function create(cmd, o, project, env, choice) {
  const problems = [];
  if (!project.git) problems.push(`${project.why}, so branch, commits and uncommitted changes are unknown`);
  const { session, others, skipped, own, idle, talk } = choice ?? chooseSession(cmd, o, project, env, problems);
  const folder = path.join(project.root, DIR), file = path.join(folder, 'handoff.json');
  const now = Date.now();
  const old = readSound(file);
  // Notes can't be rebuilt from a log, so a later handoff of the same session keeps them.
  const noted = old?.format === FORMAT && Array.isArray(old.statements) ? old.statements.filter((s) => s.note).map((s) => s.note) : [];
  const prior = before(folder, old, session, realOr(project.root)), same = (old?.session?.id ?? null) === (session?.id ?? null);
  // Notes of an earlier session stay when this one went on from its handoff.
  const spoke = session?.events.some((e) => e.type === 'say');
  const kept = same ? noted : prior ? (prior.notes ?? []).filter((n) => !(n.kind === 'next' && spoke)).map((n) => ({ ...n, prior: true })) : [];
  const left = same || prior ? 0 : noted.length;
  const given = [['goal', o.goal], ['next', o.next], ...(o['dead-end'] ?? []).map((t) => ['dead', t]), ...(o.note ?? []).map((t) => ['note', t])].filter(([, t]) => t?.trim()).map(([kind, text]) => ({ kind, text: text.trim(), time: now }));
  const single = new Set(given.map((n) => n.kind).filter((k) => k === 'goal' || k === 'next'));
  const notes = [...kept.filter((n) => !single.has(n.kind) && !given.some((g) => g.text === n.text)), ...given];
  const h = build({ project, session, notes, problems, live: cmd === 'save' && Boolean(own), prior, now });
  if (same && old?.briefed) h.briefed = old.briefed;
  for (const s of h.statements) if (s.note) s.note = { ...s.note, text: s.quote };
  if (prior) { h.prior = prior.session; h.priorRead = prior.read; h.priorSure = prior.sure; h.priorFiles = [...prior.files]; }

  try {
    fs.mkdirSync(folder, { recursive: true });
    if (project.git && !excludeFromGit(project.root)) h.problems.push(`${DIR}/ could not be added to git's exclude file; don't commit it`);
    if (fs.existsSync(file)) {
      const prev = path.join(folder, 'previous');
      fs.mkdirSync(prev, { recursive: true });
      const stamp = new Date(fs.statSync(file).mtimeMs).toISOString().replace(/[:.]/g, '-');
      fs.renameSync(file, path.join(prev, `${stamp}.json`));
      for (const f of fs.readdirSync(prev).filter((f) => /^\d{4}-.*\.json$/.test(f)).sort().slice(0, -10)) fs.unlinkSync(path.join(prev, f));
    }
    writeFileSafe(file, JSON.stringify(h, null, 1));
    writeFileSafe(path.join(folder, 'HANDOFF.md'), handoffText(h));
  } catch (e) { throw new UserError(`The handoff could not be written to ${folder}: ${e.message}`); }

  return { h, file, folder, others, skipped, idle, left, talk };
}

const isSound = (h) => h?.tool === 'lastleft' && h.format === FORMAT && h.project && Array.isArray(h.statements) && Array.isArray(h.problems) && h.statements.every((s) => s && typeof s.id === 'string' && typeof s.text === 'string' && s.check && s.source);
/** A handoff file, or null when there is none or it is damaged. */
function readSound(file) { try { const h = JSON.parse(fs.readFileSync(file, 'utf8')); return isSound(h) ? h : null; } catch { return null; } }

const RESUME = /^(?:node(?:\.exe)?\s+)?(?:"(?:[^"]*[\\/])?lastleft(?:\.js)?"|'(?:[^']*[\\/])?lastleft(?:\.js)?'|(?:\S*[\\/])?lastleft(?:\.js)?)\s+(?:resume|check)(?=\s|$)/;
const GO_ON = String.raw`(?:carry(?:ing)? on|continue(?! button)|go on|go ahead|pick(?:ing)? (?:it |this )?up|keep going|proceed|do the next step|resume(?= (?:the )?(?:work|task|session)|\W*$)|weiter|mach\w* .{0,12}weiter|weitermachen|fortsetzen|contin[u\u00fa]a\w*|sigue|reprends|riprendi)\b`;
/** Does this request ask to go on with the work? Only if it opens with that, or is hardly more than that; not when it quotes a label. */
function carriesOn(text) {
  const t = text.replace(/["\u201c\u201d\u00ab\u00bb`][^"\u201c\u201d\u00ab\u00bb`]*["\u201c\u201d\u00ab\u00bb`]/g, ' ').trim();
  return new RegExp(`^\\W*(?:(?:yes|ok|okay|please|now|so|let'?s|can you|could you|just|and|then|bitte|ja)\\W+){0,3}${GO_ON}`, 'i').test(t) || (t.length <= 45 && new RegExp(`\\b${GO_ON}|\\bleft off\\b`, 'i').test(t));
}
const HANDOFF = /\.lastleft[\\/](?:HANDOFF\.md|handoff\.json)/i;
/** The handoff this session went on from, if it did: that session, its requests, notes and files. */
function before(folder, now, session, root) {
  if (!session) return null;
  let all = [];
  try { all = fs.readdirSync(path.join(folder, 'previous')).filter((f) => f.endsWith('.json')).map((f) => readSound(path.join(folder, 'previous', f))); } catch { /* none yet */ }
  all = [now, ...all].filter((h) => h?.session).sort((a, b) => b.created - a.created);
  // Worked out before, for an earlier handoff of this same session: that stands.
  const mine = all.find((h) => h.session.id === session.id && h.prior);
  if (mine) return { session: mine.prior, read: mine.priorRead, sure: mine.priorSure !== false, requests: mine.statements.filter((s) => s.prior), notes: mine.statements.filter((s) => s.note?.prior).map((s) => s.note), files: new Set(Array.isArray(mine.priorFiles) ? mine.priorFiles : []) };
  // It read a handoff if it ran `lastleft resume` or was given the briefing: the newest one that was there by the end of that command.
  const reads = session.events.filter((e) => (e.type === 'command' ? segments(e.command).some((g) => RESUME.test(g.text.trim()) || RESUME.test(bare(g.text)) || (HANDOFF.test(g.text) && !/^(?:grep|rg|git|ls|rm|find)\b/.test(g.text))) : e.type === 'request' && (/^\W*(?:please\s+)?run\s+\W*(?:npx\s+(?:-\S+\s+)*)?\S*lastleft\S*\s+resume/i.test(e.text) || HANDOFF.test(e.text) || e.text.includes('# Briefing: carry on from where the last session stopped'))));
  const by = Math.max(0, session.readHandoff ? session.readHandoff + 1000 : 0, ...reads.map((e) => (e.ended ?? e.time ?? 0) + 1000)), theirs = all.filter((h) => h.session.id !== session.id);
  let old = by ? theirs.find((h) => h.created <= by) : null, sure = Boolean(old);
  if (!old) {
    // Told by the hook, whether it wanted to or not. Losing the task costs more than a line too many: when unsure, keep it and say so.
    old = theirs.find((h) => Array.isArray(h.briefed) && h.briefed.includes(session.id));
    if (!old) return null;
    const first = session.events.find((e) => e.type === 'request')?.text ?? '', files = new Set(old.statements.filter((s) => s.kind === 'file').map((s) => s.path));
    sure = carriesOn(first) || session.events.some((e) => e.type === 'edit' && files.has(slash(path.relative(root, realOr(e.file)))));
  }
  const label = `From the session before${sure ? '' : ', perhaps unrelated'} (${old.session.label}, ${time(old.session.end)}): `;
  // Something unsure is passed on once, not from session to session.
  const requests = old.statements.filter((s) => s.kind === 'request' && s.of !== session.id && (sure || !s.prior)).map((s) => (s.prior ? s : { ...s, prior: true, text: label + s.text.slice(0, 1).toLowerCase() + s.text.slice(1) }));
  return { session: old.session, read: by > 0 && sure, sure, requests: requests.length > 4 ? [requests[0], ...requests.slice(-3)] : requests, notes: sure ? old.statements.filter((s) => s.note).map((s) => s.note) : [],
    files: new Set(sure ? [...(Array.isArray(old.priorFiles) ? old.priorFiles : []), ...old.statements.filter((s) => s.kind === 'file' && s.path && /: edited /.test(s.text)).map((s) => s.path)] : []) };
}

function make(cmd, o, project, { env, out }) {
  const { h, file, folder, others, skipped, idle, left, talk } = create(cmd, o, project, env);
  if (o.json) { out(JSON.stringify({ file, ...h }, null, 2)); return 0; }
  out(`Handoff written to ${path.join(folder, 'HANDOFF.md')} with ${plural(h.statements.length, 'statement')}.`);
  out(h.session ? `Session: ${h.session.label} ${h.session.id}, last active ${time(h.session.end)}${others ? ` (the latest of ${others + 1} for this folder; choose another with --session)` : ''}` : 'Session: none; made from the project alone.');
  if (idle) out(`${idle === 1 ? 'A newer session was' : `${idle} newer sessions were`} passed over, because the agent did nothing in ${idle === 1 ? 'it' : 'them'}.`);
  if (talk) out('A newer session was passed over, because it only answered a question.');
  if (!o.session) listOthers(project, env, h.session?.id, out);
  if (skipped) out('The session you are running this in was left out. Use "lastleft save" to hand that one over.');
  const brief = (kind, name) => { const s = h.statements.find((x) => x.kind === kind); if (s) out(`${name}: ${s.text}${s.quote && kind !== 'test' ? `: "${s.quote.replace(/\s+/g, ' ').slice(0, 140)}"` : ''}`); };
  brief('test', 'Tests'); brief('next', 'Next');
  if (left) out(`Note: ${plural(left, 'note')} from the handoff of another session ${left > 1 ? 'were' : 'was'} not carried over; the old handoff is in ${DIR}/previous.`);
  for (const p of h.problems) out(`Note: ${p}`);
  out('\nIn the next session, run: lastleft resume');
  return 0;
}

/** The other sessions of this folder, so that another one can be chosen. */
function listOthers(project, env, used, out) {
  const rest = findSessions({ project, env, problems: [] }).filter((r) => r.id !== used && !isCurrent(r, env)).slice(0, 3);
  if (!rest.length) return;
  out('Other sessions here (use one with --session <id>):');
  for (const r of rest) {
    let first = '';
    try { first = readerFor(r.app).title(r) ?? ''; } catch { /* only its name, then */ }
    out(`  ${r.id}  ${time(r.updated)}  ${readerFor(r.app).label}${first ? `: ${redact(first).replace(/\s+/g, ' ').slice(0, 60)}` : ''}`);
  }
}

function load(project) {
  const file = path.join(project.root, DIR, 'handoff.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { throw new UserError(`There is no handoff in ${project.root}. Make one with "lastleft rescue".`); }
  let h = null;
  try { h = JSON.parse(raw); } catch { /* handled below */ }
  if (h?.tool === 'lastleft' && h.format > FORMAT) throw new UserError('This handoff was made by a newer version of lastleft.');
  if (!isSound(h)) throw new UserError(`${file} is damaged. Make a new handoff with "lastleft rescue"; earlier ones are in ${DIR}/previous.`);
  return h;
}

function verify(cmd, o, project, { env, out, err }) {
  const timeout = Number(o.timeout ?? 600);
  if (!(timeout > 0)) throw new UserError('--timeout must be a number of seconds.');
  const h = load(project), extra = [];
  let target = null;
  if (o.rerun) {
    target = h.statements.find((s) => s.check.type === 'result' && (o.rerun === 'tests' ? s.kind === 'test' : s.id.toLowerCase() === o.rerun.toLowerCase()));
    if (!target) throw new UserError(o.rerun === 'tests' ? 'The handoff has no recorded test command to run again.' : `${o.rerun} is not a statement with a command that can be run again.`);
  }
  const results = check(h, project);
  if (target) { const i = results.findIndex((r) => r.id === target.id); results[i] = { id: target.id, ...rerun(target, project, { timeout, say: err }) }; }
  const newer = findSessions({ project, env, problems: [] }).filter((r) => !isCurrent(r, env) && r.id !== h.session?.id && r.updated > h.created);
  if (newer.length) extra.push(`${plural(newer.length, 'other session')} in this folder ${newer.length === 1 ? 'was' : 'were'} active after this handoff was made (latest: ${readerFor(newer[0].app).label} ${newer[0].id}); this may be the one you are in`);
  const c = counts(results), code = c.changed ? 1 : 0;
  if (o.json) {
    const by = new Map(results.map((r) => [r.id, r]));
    out(JSON.stringify({ created: h.created, session: h.session, counts: c, statements: h.statements.map(({ id, kind, text, quote, command, source }) => ({ id, kind, text, quote, command, source: source.text, ...by.get(id) })), problems: [...h.problems, ...extra] }, null, 2));
  } else if (cmd === 'check') {
    out(checkText(h, results, process.stdout.isTTY && !env.NO_COLOR));
    for (const p of extra) out(`Note: ${p}`);
  } else out(briefing(h, results, extra, { limit: o.full ? Infinity : HOOK_LIMIT }));
  return cmd === 'resume' ? 0 : code;
}

function setup(o, project, { env, out }) {
  // Claude Code reads a project's settings from the folder it is started in.
  const file = settingsFile({ user: o.user, root: path.resolve(o.dir ?? process.cwd()), env });
  const r = changeSettings(file, { remove: o.remove, show: o.show });
  if (o.json) { out(JSON.stringify({ file, action: o.show ? 'nothing' : r.action, hook: r.entry }, null, 2)); return 0; }
  const where = o.user ? 'all your projects' : path.resolve(o.dir ?? process.cwd());
  if (o.show) {
    out(o.remove ? `This would take lastleft's hook out of ${file}.` : `This would go into ${file}:\n\n${JSON.stringify({ hooks: { SessionStart: [r.entry] } }, null, 2)}`);
    out('\nNothing was changed.');
    return 0;
  }
  if (r.action === 'absent') { out(`lastleft's hook is not in ${file}. Nothing was changed.`); return 0; }
  if (r.action === 'removed') { out(`lastleft's hook was taken out of ${file}.`); return 0; }
  // The file names a folder on this computer, so it doesn't belong in the project's history.
  if (!o.user && project.git) for (const f of [file, `${file}.before-lastleft`]) if (!isIgnored(project.root, f)) excludeFromGit(project.root, slash(path.relative(realOr(project.root), realOr(f))));
  out(r.action === 'present' ? `Already set up in ${file}.` : `Set up for ${where}, in ${file}.`);
  if (r.backup) out(`Your settings as they were are in ${r.backup}. Removing the hook deletes that copy.`);
  out(`From now on, when you start Claude Code ${o.user ? '' : 'in this folder '}and the last session was cut off, or handed over with "lastleft save", the new one gets the checked briefing.`);
  out(`To take it out again: lastleft setup --remove${o.user ? ' --user' : ''}`);
  return 0;
}

/** Run by Claude Code when a session starts. Whatever goes wrong here must never disturb that session. */
async function hook({ env, out, err, input }) {
  if (env.LASTLEFT_QUIET) return 0;
  try {
    const d = JSON.parse(input());
    if (d.hook_event_name !== 'SessionStart' || d.source !== 'startup' || typeof d.cwd !== 'string') return 0;
    await prepare();
    const project = openProject(d.cwd), own = { ...env, CLAUDE_CODE_SESSION_ID: d.session_id };
    const choice = chooseSession('rescue', {}, project, own, [], { since: SINCE(), startedIn: d.cwd });
    // The newest session only answered something and ended: whoever was here last knew about the older work.
    if (choice.talk) return 0;
    const handoff = readSound(path.join(project.root, DIR, 'handoff.json'));
    const why = reasonToBrief({ ...choice, handoff, env: own });
    if (!why) return 0;
    const { h, left } = create('rescue', {}, project, own, choice);
    // Remember who was told, so that the next handoff knows where the task came from.
    writeFileSafe(path.join(project.root, DIR, 'handoff.json'), JSON.stringify({ ...h, briefed: [...(Array.isArray(h.briefed) ? h.briefed : []), d.session_id] }, null, 1));
    const text = briefing(h, check(h, project), left ? [`${plural(left, 'note')} from an earlier session's handoff, now in ${DIR}/previous`] : [], { limit: HOOK_LIMIT - 500 });
    out(JSON.stringify({
      systemMessage: `lastleft: ${why} Its checked briefing was given to this session.`,
      hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `${why} The tool lastleft wrote the briefing below from its log and from git. Use it only if the user wants to go on with that work.\n\n${text}` },
    }));
  } catch (e) { if (env.LASTLEFT_DEBUG) err(e.stack); }
  return 0;
}
