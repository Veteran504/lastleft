/** Tests every statement of a handoff against the project as it is now. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { inside, list, plain, plural, realOr } from './util.js';
import { redact } from './redact.js';
import { commitsBetween, diffSnapshots, gitState, hashFiles, snapshot, statusWord } from './git.js';
import { linesPresent } from './build.js';
import { analyse, display, segments, testOutcome, testsOnly, testSummary } from './commands.js';
import { readerFor } from './readers/index.js';

const ok = (evidence) => ({ status: 'confirmed', evidence });
const changed = (evidence) => ({ status: 'changed', evidence });
const unknown = (evidence) => ({ status: 'unknown', evidence });

export function check(handoff, project) {
  const state = project.git ? gitState(project.root) : null;
  const diff = handoff.project.git === project.git ? diffSnapshots(project.root, handoff.snapshot, snapshot(project, state)) : null;
  const hashes = hashFiles(project.root, handoff.statements.filter((s) => s.check.type === 'file').map((s) => s.check.path), handoff.project.git && project.git);
  const ctx = { project, state, diff, hashes };
  return handoff.statements.map((s) => {
    let r;
    try { r = (CHECKS[s.check.type] ?? (() => unknown('this version of lastleft does not know this kind of check')))(s.check, ctx, s); } catch (e) { r = unknown(`the check itself failed: ${plain(e.message)}`); }
    return { id: s.id, ...r };
  });
}

const needGit = (fn) => (c, x, s) => (x.state ? fn(c, x, s) : unknown(`git can't be used here: ${x.project.why}`));
const recorded = (s) => {
  const r = s.source.app && s.source.sha ? readerFor(s.source.app)?.recheck(s.source) : null;
  return r === 'same' ? { good: true, text: `the record is unchanged (${s.source.text})` }
    : { good: false, text: r === 'different' ? `the record at ${s.source.text} is no longer the same` : `the session record is gone (${s.source.text})` };
};

const CHECKS = {
  branch: needGit((c, { state }) => (state.branch === c.branch ? ok(c.branch ? `git is on ${c.branch}` : 'HEAD is still detached') : changed(state.branch ? `git is now on ${state.branch}` : 'no branch is checked out now'))),
  head: needGit((c, { state, project }) => {
    if (state.head === c.head && c.after) return changed('git moved to it after the session stopped');
    if (state.head === c.head) return ok(c.head ? `HEAD is ${c.head.slice(0, 9)}` : 'there are still no commits');
    if (!state.head) return changed('there are no commits now');
    const now = `HEAD is now ${state.head.slice(0, 9)} "${state.subject}"`;
    if (!c.head) return changed(`${now}; the first commits were made since`);
    const b = commitsBetween(project.root, c.head, state.head);
    if (!b.known) return changed(`${now}; the old commit is not in this repository any more`);
    const n = b.subjects.length, many = n >= 50 ? '50 or more commits' : plural(n, 'commit');
    return changed(b.ancestor ? `${now}; ${many} since: ${list(b.subjects, 4)}` : `${now}; the old commit is not part of this branch`);
  }),
  operation: needGit((c, { state }) => {
    const same = state.operation === c.operation && String(state.conflicts) === String(c.conflicts);
    if (same && c.after) return changed(`it was started after the session stopped, and is still open`);
    if (same) return ok(`${state.operation ? `the ${state.operation} is still open` : 'still so'}${state.conflicts.length ? `; in conflict: ${list(state.conflicts)}` : ''}`);
    if (!state.operation && !state.conflicts.length) return changed('it is finished or was called off; no conflicts are left');
    return changed(state.conflicts.length ? `still in conflict: ${list(state.conflicts)}` : `the ${state.operation} is open but no file is in conflict`);
  }),
  file(c, { project, state, hashes }) {
    const now = hashes[c.path], abs = path.resolve(project.root, c.path), total = c.total ?? c.lines?.length;
    if (c.hash === 'unreadable' || now === 'unreadable') return unknown('the file could not be read');
    if (now === null && c.missing) return unknown('the file is not there; the log does not show whether the agent deleted it or someone else did');
    if (now === c.hash && c.after) return changed(`it is as it was at the handoff, but not as the session left it${total ? `; ${c.present} of ${total} lines from the agent's last edit are in it` : ''}`);
    const word = state && !path.isAbsolute(c.path) ? statusWord(state.files.get(c.path)) ?? 'committed or unchanged in git' : null;
    if (now === c.hash) return { ...ok(now === null ? 'the file is still absent' : `its content is the same as at the handoff${word ? `; ${word}` : ''}`), current: now === null ? 'not there' : word };
    if (now === null) return changed('the file is gone');
    if (c.hash === null) return changed('the file exists again');
    if (/^[0-9a-f]{40}/.test(c.hash) !== /^[0-9a-f]{40}/.test(now)) return unknown('the two fingerprints are of different kinds and cannot be compared');
    return changed(`its content is different from the handoff${total ? `; ${linesPresent(abs, c.lines)} of ${total} lines from the agent's last edit are there now (${c.present} at the handoff)` : ''}`);
  },
  tree(c, { diff }) {
    if (!diff) return unknown('the earlier state of the files is not available to compare with');
    const others = diff.filter((f) => !c.except.includes(f));
    return others.length ? changed(`changed since: ${list(others)}`) : ok(`no ${c.except.length ? 'other ' : ''}file has changed since the handoff`);
  },
  log(c, x, s) { const r = recorded(s); return r.good ? ok(r.text) : unknown(r.text); },
  session(c) {
    const r = readerFor(c.app)?.since(c.mark) ?? null, n = r?.requests;
    if (r === null) return unknown('the session record is gone or was rewritten');
    if (!n && !c.live && r.activity) return changed('the session carried on by itself after this handoff; make a new one with "lastleft rescue"');
    return n ? changed(`the session went on after this handoff, with ${plural(n, 'more request')}; make a new one with "lastleft rescue"`) : ok(c.live ? 'nothing was asked in it after this handoff' : 'nothing was recorded in it after this handoff');
  },
  result(c, { diff }) {
    if (c.outcome === 'unknown') return unknown('the record does not show whether it passed; run it again to find out');
    if (!c.changed || !diff) return unknown('it is not known whether files changed after it ran; run it again to find out');
    const files = [...new Set([...c.changed, ...diff])];
    return files.length ? changed(`${list(files)} changed after it ran, so this result may no longer be true; run it again`)
      : c.gone?.length ? unknown(`${list(c.gone)} ${c.gone.length > 1 ? 'were' : 'was'} deleted, and it is not known whether that was before or after it ran; run it again to find out`)
      : ok('no project file has changed since it ran');
  },
  opinion(c, x, s) {
    const r = c.log ? recorded(s) : null;
    return unknown(`${c.why ?? "a plan or an opinion, which files can't prove"}${r ? `; ${r.text}` : ''}`);
  },
  none: () => unknown('there is nothing to compare; run the tests to find out'),
};

// --- running a recorded command again, only when asked ---
/** Longer commands are cut where they are shown, so they are not run again. */
export const SHOWN = 300;
export function gitBash() {
  if (process.env.CLAUDE_CODE_GIT_BASH_PATH) return process.env.CLAUDE_CODE_GIT_BASH_PATH;
  const r = spawnSync('git', ['--exec-path'], { encoding: 'utf8', windowsHide: true });
  const b = r.status === 0 && path.resolve(r.stdout.trim(), '..', '..', '..', 'bin', 'bash.exe');
  return b && fs.existsSync(b) ? b : null;
}
let pwsh;
/** The newer PowerShell, when it is installed. */
const hasPwsh = () => (pwsh ??= spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0'], { windowsHide: true, timeout: 20000 }).status === 0);
export function shellFor(kind) {
  const win = process.platform === 'win32';
  if (kind === 'powershell') return { name: 'PowerShell', file: win && !hasPwsh() ? 'powershell.exe' : 'pwsh', args: ['-NoProfile', '-NonInteractive', '-Command'] };
  const bash = win ? gitBash() : 'bash';
  return bash ? { name: win ? 'Git Bash' : 'bash', file: bash, args: ['-c'] } : null;
}
export function rerun(statement, project, { timeout, say }) {
  const c = statement.check, start = path.resolve(project.root, c.cwd), isTest = analyse(c.command).isTest;
  if (c.partial) return unknown('part of the command is hidden because it looks like a password or key, so it was not run');
  // A recorded line can also edit files, commit or push. Only its tests are run, or a command that was shown in full.
  const only = isTest ? testsOnly(c.command, c.shell, start) : null, command = only?.command ?? c.command, cwd = only?.dir ?? start;
  if (isTest && !only) return unknown('it is not certain that only tests would run, so they were not run again; run them yourself');
  if (!isTest && (segments(c.command).some((s) => s.doc) || display(c.command).length > SHOWN)) return unknown('the command is longer than what is shown here, so it was not run again; read it in .lastleft/handoff.json and run it yourself');
  if (!fs.existsSync(cwd) || !inside(realOr(project.root), realOr(cwd))) return unknown('it was run in a folder that is gone or outside this project, so it was not run again');
  const sh = shellFor(c.shell);
  if (!sh) return unknown('Git Bash was not found, so it was not run again');
  say(`Running in ${sh.name}, in ${cwd}:\n\n${command.split('\n').map((l) => `    ${l}`).join('\n')}\n${only?.rest ? '\nThe rest of the recorded line is left out.\n' : ''}`);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(sh.file, [...sh.args, command], { cwd, env, encoding: 'utf8', timeout: timeout * 1000, maxBuffer: 1 << 28, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) return unknown(r.error.code === 'ETIMEDOUT' ? `run again now, but stopped after ${timeout} seconds` : `it could not be started: ${plain(r.error.message)}`);
  const output = redact(plain(`${r.stdout}\n${r.stderr}`));
  // The shell didn't know the command: that says nothing about the project.
  if (r.status && !testSummary(output) && (sh.name === 'PowerShell' ? /CommandNotFoundException|PSSecurityException|is not recognized as (?:the|a) name of/.test(output.replace(/\s+/g, ' ')) : r.status === 127)) return { ...unknown(`run again now, but a command was not found or not allowed in ${sh.name}`), output: output.trim().split('\n').slice(0, 3).join('\n').slice(0, 300), ran: true };
  const got = isTest ? testOutcome({ command, state: 'done', exit: r.status, output }) : { outcome: r.status === 0 ? 'passed' : 'failed', why: `exit code ${r.status}` };
  const tail = output.split('\n').filter((l) => l.trim()).slice(-8).join('\n').slice(-700);
  if (got.outcome === 'unknown') return { ...unknown(`run again now, but the result is unclear: ${got.why}`), output: tail, ran: true };
  const same = got.outcome === c.outcome;
  return { ...(same ? ok(`run again now: ${got.outcome} (${got.why})`) : changed(`run again now: ${got.outcome} (${got.why})`)), output: got.outcome === 'failed' ? tail : undefined, ran: true };
}
