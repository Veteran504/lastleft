/** Reads Claude Code's session files (~/.claude/projects/<folder>/<session>.jsonl). Never writes to them. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { plain as strip, sha } from '../util.js';
import { redact } from '../redact.js';

export const app = 'claude-code';
export const label = 'Claude Code';
const TAIL = 16000;
/** Hidden before anything is cut short: half a key no longer looks like one. */
const plain = (s) => redact(strip(s));

export const home = (env) => path.join(env.CLAUDE_CONFIG_DIR || path.join(env.LASTLEFT_HOME || os.homedir(), '.claude'), 'projects');
export const currentId = (env) => env.CLAUDE_CODE_SESSION_ID || null;

/** Calls onLine(buffer, offset, complete) for each line without loading the file at once. onLine may return false to stop. */
function eachLine(file, onLine, start = 0, step = 1 << 20) {
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(step);
    let parts = [], held = 0, lineStart = start, pos = start, n;
    while ((n = fs.readSync(fd, chunk, 0, chunk.length, pos)) > 0) {
      let from = 0, nl;
      const view = chunk.subarray(0, n);
      while ((nl = view.indexOf(10, from)) !== -1) {
        const piece = view.subarray(from, nl);
        const line = parts.length ? Buffer.concat([...parts, piece]) : Buffer.from(piece);
        if (line.length && onLine(line, lineStart, true) === false) return;
        parts = []; held = 0;
        from = nl + 1; lineStart = pos + from;
      }
      if (from < n) { parts.push(Buffer.from(view.subarray(from))); held += n - from; }
      pos += n;
    }
    if (held) onLine(Buffer.concat(parts), lineStart, false);
  } finally { fs.closeSync(fd); }
}
const parse = (buf) => { try { const v = JSON.parse(buf.toString('utf8')); return v && typeof v === 'object' ? v : null; } catch { return null; } };

function firstCwd(file) {
  let cwd = null, seen = 0;
  eachLine(file, (buf) => {
    seen += buf.length;
    if (buf.includes('"cwd"')) cwd = parse(buf)?.cwd ?? null;
    return typeof cwd === 'string' ? false : seen < 8e6;
  }, 0, 1 << 16);
  return typeof cwd === 'string' ? cwd : null;
}

/** Saved sessions that were started in the project, newest first. */
export function find({ accepts, env, since = 0 }) {
  const base = home(env), out = [];
  let dirs;
  try { dirs = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return []; }
  for (const d of dirs) {
    const dir = path.join(base, d.name);
    let files;
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => {
        const full = path.join(dir, f), s = fs.statSync(full);
        return { full, id: f.slice(0, -6), updated: s.mtimeMs, size: s.size };
      }).filter((f) => f.size > 0 && f.updated >= since).sort((a, b) => b.updated - a.updated);
    } catch { continue; }
    for (const f of files) {
      // "my project" and "my-project" share one of these folders, so each file has to say where it was started.
      let folder = null;
      try { folder = firstCwd(f.full); } catch { /* unreadable */ }
      if (!folder || !accepts(folder)) continue;
      out.push({ app, id: f.id, cwd: folder, updated: f.updated, file: f.full });
    }
  }
  return out;
}

export function open(idOrPath, env) {
  if (idOrPath.endsWith('.jsonl') && fs.existsSync(idOrPath)) {
    const file = path.resolve(idOrPath);
    return { app, id: path.basename(file, '.jsonl'), cwd: firstCwd(file), updated: fs.statSync(file).mtimeMs, file };
  }
  if (!/^[\w-]+$/.test(idOrPath)) return null;
  let dirs = [];
  try { dirs = fs.readdirSync(home(env)); } catch { return null; }
  for (const d of dirs) {
    const file = path.join(home(env), d, `${idOrPath}.jsonl`);
    if (fs.existsSync(file)) return open(file, env);
  }
  return null;
}

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n') : '');

/** The user's choices in a question box of the agent: [{q, a}] */
function answers(r, content) {
  if (r.answers && typeof r.answers === 'object') return Object.entries(r.answers).map(([q, a]) => ({ q, a: [].concat(a).join(', ') + (r.annotations?.[q]?.notes ? ` (${r.annotations[q].notes})` : '') }));
  return [...textOf(content).matchAll(/"((?:[^"\\]|\\.)+)"\s*=\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => ({ q: m[1], a: m[2] }));
}
/** A finished background command, from the message Claude Code puts into the log: {id, exit} or null. */
function background(d) {
  if (d.isSidechain) return null;
  const t = d.type === 'queue-operation' ? d.content : d.type === 'attachment' ? (d.attachment?.commandMode === 'task-notification' ? textOf(d.attachment.prompt) : null) : d.type === 'user' && d.origin?.kind === 'task-notification' ? textOf(d.message?.content) : null;
  if (typeof t !== 'string' || !t.startsWith('<task-notification>')) return null;
  const id = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(t)?.[1], end = /<summary>Background command [\s\S]*\b(?:completed \(exit code (\d+)\)|failed with exit code (\d+))\s*<\/summary>/.exec(t);
  return id && end ? { id, exit: Number(end[1] ?? end[2]) } : null;
}

/** Commands of Claude Code itself: they ask nothing of the agent. */
const BUILT_IN = new Set('add-dir agents bug clear color compact config context copy cost desktop doctor effort exit export extra-usage fast feedback fork help hooks ide insights install-github-app keybindings login logout mcp memory mobile model output-style passes permissions plugin plugins privacy-settings quit release-notes reload-plugins remote-control rename resume rewind sandbox skills stats status statusline tag tasks terminal-setup theme todos upgrade usage vim voice'.split(' '));
/** The words a person typed in this record, or null when it isn't a request from them. */
function requestText(d) {
  let raw = null, images = 0;
  if (d.isSidechain) return null;
  if (d.type === 'user' && d.message) {
    if (d.isMeta || d.isCompactSummary || d.hookText || d.isVisibleInTranscriptOnly) return null;
    const c = d.message.content;
    if (Array.isArray(c)) { if (c.some((b) => b?.type === 'tool_result')) return null; images = c.filter((b) => b?.type === 'image').length; }
    raw = textOf(c);
  } else if (d.type === 'attachment' && d.attachment?.type === 'queued_command' && d.attachment.commandMode === 'prompt' && !d.attachment.isMeta) {
    raw = textOf(d.attachment.prompt);
    d = { origin: d.attachment.origin };
  } else return null;
  if (d.origin?.kind && !['human', 'plugin'].includes(d.origin.kind)) return null;
  let t = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  const cmd = /<command-name>\s*([^<]+?)\s*<\/command-name>/.exec(t);
  if (cmd) t = `${cmd[1].startsWith('/') ? '' : '/'}${cmd[1]} ${/<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1] ?? ''}`.trim();
  if (/^<(?:local-command|task-notification|bash-|conversation-checkpoint|system-update|user-memory)/.test(t) || /^\[Request interrupted/.test(t)) return null;
  if (cmd && BUILT_IN.has(cmd[1].replace(/^\//, ''))) return null;
  if (BUILT_IN.has(/^\/(\S+)/.exec(t)?.[1])) return null;
  if (!t && images) t = `(${images} image${images > 1 ? 's' : ''}, no text)`;
  return t ? plain(t) : null;
}

const EDITS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
const SHELLS = { Bash: 'bash', PowerShell: 'powershell' };

export function read(ref) {
  const s = { app, label, id: ref.id, cwd: ref.cwd, file: ref.file, start: null, end: null, events: [], problems: [] };
  const open = new Map(), away = new Map();
  let byUser = null;
  let lineNo = 0, bad = 0, odd = 0, known = 0, cut = false, end = 0;
  const add = (e, d, buf, offset) => s.events.push({
    ...e, time: Date.parse(d.timestamp) || null,
    src: { app, file: ref.file, line: lineNo, offset, length: buf.length, sha: sha(buf) },
  });
  const shellEdits = (diff, cwd, d, buf, offset) => {
    if (!diff) return;
    const files = new Set([...(diff.changedFiles || []), ...(diff.createdFiles || []), ...(diff.deletedFiles || []), ...(diff.files || []).map((f) => f?.filePath)]);
    for (const f of files) if (typeof f === 'string') add({ type: 'edit', file: path.resolve(cwd, f), text: null, by: 'a command' }, d, buf, offset);
  };
  const record = (buf, offset, complete) => {
    lineNo++; end = offset + buf.length + (complete ? 1 : 0);
    const d = parse(buf);
    if (!d) { if (complete) bad++; else { cut = true; end = offset; } return; }
    const done = background(d), waiting = done && away.get(done.id);
    if (waiting) {
      away.delete(done.id); waiting.away = true;
      Object.assign(waiting, { state: 'done', exit: done.exit, why: null, ended: Date.parse(d.timestamp) || waiting.ended, src: { app, file: ref.file, line: lineNo, offset, length: buf.length, sha: sha(buf) } });
    }
    if (!['user', 'assistant', 'system', 'attachment'].includes(d.type)) return;
    known++;
    const t = Date.parse(d.timestamp);
    if (typeof d.gitBranch === 'string' && d.gitBranch && d.gitBranch !== 'HEAD' && !d.isSidechain) s.branch = d.gitBranch;
    if (t) { s.start ??= t; if (d.type === 'user' || d.type === 'assistant') s.end = Math.max(s.end ?? 0, t); }
    const cwd = typeof d.cwd === 'string' ? d.cwd : ref.cwd || '.';
    if (d.type === 'user' && !d.isSidechain && /^\[Request interrupted/.test(textOf(d.message?.content).trim())) { s.last = 'esc'; return; }
    if (d.isCompactSummary && !d.isSidechain) { const t = plain(textOf(d.message?.content)).trim(); if (t) add({ type: 'summary', text: t }, d, buf, offset); return; }
    // "! npm test": a command the user ran. Its output comes in the next record, an exit code never.
    if (d.type === 'user' && !d.isSidechain) {
      const t = textOf(d.message?.content).trim(), typed = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(t)?.[1];
      if (typed) { add({ type: 'command', command: typed, user: true, cwd, shell: 'bash', state: 'done', exit: null, output: '', why: 'the user ran it, and no exit code is recorded' }, d, buf, offset); byUser = s.events.at(-1); return; }
      if (/^<bash-std(?:out|err)>/.test(t)) { if (byUser) { byUser.output = plain(t.replace(/<\/?bash-std(?:out|err)>/g, '\n')).slice(-TAIL); byUser.ended = Date.parse(d.timestamp) || null; byUser = null; } return; }
    }
    const ask = requestText(d);
    if (ask) { s.last = 'request'; add({ type: 'request', text: ask }, d, buf, offset); return; }
    if (d.type === 'system') { if (d.bashEditDiff) shellEdits(d.bashEditDiff, cwd, d, buf, offset); return; }
    if (d.isSidechain) return;
    const content = Array.isArray(d.message?.content) ? d.message.content : [];
    if (d.type === 'assistant') {
      if (d.isApiErrorMessage) { s.last = 'stop'; add({ type: 'stop', text: plain(textOf(d.message.content)), limit: d.error === 'rate_limit' }, d, buf, offset); return; }
      for (const b of content) {
        if (b?.type === 'text' && b.text?.trim()) s.last = 'say'; else if (b?.type === 'tool_use') { s.last = 'tool'; s.tools = (s.tools ?? 0) + 1; if (b.name === 'ExitPlanMode') s.planned = true; if (b.name === 'Read' && /\.lastleft[\\/](?:HANDOFF\.md|handoff\.json)$/i.test(b.input?.file_path)) s.readHandoff = Date.parse(d.timestamp) || s.readHandoff; }
        if (b?.type === 'text' && b.text?.trim()) add({ type: 'say', text: plain(b.text) }, d, buf, offset);
        if (b?.type !== 'tool_use') continue;
        const i = b.input && typeof b.input === 'object' ? b.input : {};
        if (b.name in SHELLS && typeof i.command === 'string') {
          add({ type: 'command', command: i.command, cwd, shell: SHELLS[b.name], state: 'open', exit: null, output: '', why: 'the session stopped before a result was recorded' }, d, buf, offset);
          open.set(b.id, { event: s.events.at(-1) });
        } else if (EDITS.has(b.name)) open.set(b.id, { edit: { file: i.file_path || i.notebook_path, text: editText(b.name, i) } });
        else if (b.name === 'TodoWrite' && Array.isArray(i.todos)) add({ type: 'todo', all: i.todos.map((x) => ({ text: plain(x?.content), done: x?.status === 'completed' })) }, d, buf, offset);
        else if (b.name === 'AskUserQuestion') open.set(b.id, { asked: Array.isArray(i.questions) ? i.questions : [], at: [d, buf, offset], line: lineNo });
        else if (b.name === 'Task' || b.name === 'Agent') { if (!/^(?:explore|plan|claude-code-guide)$/i.test(i.subagent_type ?? '')) s.worked = true; open.set(b.id, { agent: String(i.description ?? i.prompt ?? ''), at: [d, buf, offset], line: lineNo }); }
        else if (b.name === 'ExitPlanMode') { add({ type: 'plan', text: plain(i.plan), agreed: null }, d, buf, offset); open.set(b.id, { plan: s.events.at(-1) }); }
        else if (b.name === 'TaskCreate' && i.subject) open.set(b.id, { task: plain(i.subject) });
        else if (b.name === 'TaskUpdate' && i.taskId && i.status) add({ type: 'todo', id: String(i.taskId), done: i.status === 'completed' || i.status === 'deleted' }, d, buf, offset);
      }
      return;
    }
    for (const b of content) {
      if (b?.type !== 'tool_result') continue;
      s.last = 'result';
      const o = open.get(b.tool_use_id), r = d.toolUseResult && typeof d.toolUseResult === 'object' ? d.toolUseResult : {};
      open.delete(b.tool_use_id);
      if (r.bashEditDiff) shellEdits(r.bashEditDiff, cwd, d, buf, offset);
      // Turned down, with a word on what to do instead: that is a request.
      const said = b.is_error && /^The user doesn't want to (?:proceed|take)[\s\S]*?\bthe user said:\s*([\s\S]+)$/.exec(textOf(b.content))?.[1]?.trim();
      if (said) add({ type: 'request', text: plain(said) }, d, buf, offset);
      if (!o) continue;
      if (o.asked) { const pairs = b.is_error ? [] : answers(r, b.content).map(({ q, a }) => ({ q: plain(q), a: plain(a), choices: o.asked.flatMap((x) => (Array.isArray(x?.options) ? x.options : [])).map((x) => String(x?.label ?? '')) })); if (pairs.length) add({ type: 'answer', pairs }, d, buf, offset); continue; }
      if (o.plan) { o.plan.agreed = !b.is_error; if (typeof r.plan === 'string' && r.plan.trim()) o.plan.text = plain(r.plan); continue; }
      if (o.agent !== undefined) continue;
      if (o.edit) { if (!b.is_error && o.edit.file) add({ type: 'edit', file: path.resolve(cwd, o.edit.file), text: o.edit.text, by: 'the agent' }, d, buf, offset); continue; }
      if (o.task) { const id = r.task?.id ?? /#(\d+)/.exec(textOf(b.content))?.[1]; add({ type: 'todo', id: String(id ?? o.task), text: o.task, done: false }, d, buf, offset); continue; }
      if (r.backgroundTaskId) away.set(b.tool_use_id, o.event);
      finish(o.event, b, r, d, { app, file: ref.file, line: lineNo, offset, length: buf.length, sha: sha(buf) });
    }
  };
  // One record of an unknown shape must not cost the rest of the session.
  eachLine(ref.file, (...a) => { try { record(...a); } catch (e) { if (!(e instanceof TypeError)) throw e; odd++; } });
  for (const o of open.values()) {
    const text = o.asked ? o.asked.map((q) => plain(q?.question)).filter(Boolean).join('\n') : o.agent;
    // One that was broken off long ago is not what the session was waiting for.
    if (text && o.at && !s.events.some((e) => e.src.line > o.line && ['say', 'request', 'answer'].includes(e.type))) s.events.push({ type: 'open', what: o.asked ? 'question' : 'subagent', text: plain(text).slice(0, 600), time: Date.parse(o.at[0].timestamp) || null, src: { app, file: ref.file, line: o.line, offset: o.at[2], length: o.at[1].length, sha: sha(o.at[1]) } });
  }
  s.mark = { file: ref.file, offset: end };
  if (bad) s.problems.push(`${bad} damaged line${bad > 1 ? 's' : ''} in the session file could not be read and ${bad > 1 ? 'were' : 'was'} skipped`);
  if (odd) s.problems.push(`${odd} record${odd > 1 ? 's' : ''} in the session file had an unexpected shape and may be missing here`);
  if (cut) s.problems.push('the session file ends in the middle of a line; that last record is missing');
  if (!known) s.problems.push('the session file has no records this version understands; its format may have changed');
  return s;
}

function finish(e, b, r, d, src) {
  const text = plain(textOf(b.content) || [r.stdout, r.stderr].filter(Boolean).join('\n'));
  e.ended = Date.parse(d.timestamp) || null;
  e.src = src;
  e.output = text.slice(-TAIL);
  e.why = null;
  const code = /^(?:Error: )?Exit code (\d+)/.exec(text);
  if (r.backgroundTaskId) { e.state = 'background'; e.output = ''; e.why = 'it was sent to the background and its result is not in this record'; }
  else if (r.interrupted || r.timedOutAfterMs) { e.state = 'cut'; e.why = r.timedOutAfterMs ? 'it was stopped by a time limit' : 'it was interrupted'; }
  else if (b.is_error) {
    if (code) { e.state = 'done'; e.exit = Number(code[1]); e.output = e.output.replace(/^(?:Error: )?Exit code \d+\n?/, ''); }
    else { e.state = 'refused'; e.why = 'it did not run or gave no exit code'; }
  } else {
    e.state = 'done'; e.exit = r.returnCodeInterpretation ? null : 0;
    if (r.returnCodeInterpretation) e.why = plain(r.returnCodeInterpretation);
    if (r.hiddenRunFailure) e.masked = true;
  }
}
function editText(name, i) {
  const t = name === 'Write' ? i.content : name === 'NotebookEdit' ? null : Array.isArray(i.edits) ? i.edits.map((x) => x?.new_string ?? '').join('\n') : i.new_string;
  return typeof t === 'string' ? t : null;
}

/** The first words of a session, without reading all of it. */
export function title(ref) {
  let first = null;
  eachLine(ref.file, (buf) => { if (buf.includes('"user"')) { const d = parse(buf); try { first = d && requestText(d); } catch { /* odd record */ } } return first ? false : undefined; }, 0, 1 << 16);
  return first;
}
/** Is the record a statement came from still there and unchanged? same | different | missing */
export function recheck(src) {
  let fd;
  try { fd = fs.openSync(src.file, 'r'); } catch { return 'missing'; }
  try {
    const buf = Buffer.alloc(src.length);
    const n = fs.readSync(fd, buf, 0, src.length, src.offset);
    return n === src.length && sha(buf) === src.sha ? 'same' : 'different';
  } finally { fs.closeSync(fd); }
}

/** What was recorded after the mark: {requests, activity}, or null when the log is gone. */
export function since(mark) {
  try {
    if (fs.statSync(mark.file).size < mark.offset) return null;
    let requests = 0, activity = 0;
    eachLine(mark.file, (buf) => {
      const d = parse(buf);
      if (d && requestText(d)) requests++;
      if (d && !d.isMeta && !d.isApiErrorMessage && (d.type === 'assistant' || d.type === 'user')) activity++;
    }, mark.offset);
    return { requests, activity };
  } catch { return null; }
}
export const where = (src) => `${label} session file, line ${src.line}`;
