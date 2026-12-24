/** The automatic briefing for Claude Code: "lastleft setup" adds a hook, and Claude Code runs "lastleft hook" when a session starts. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realOr, slash, UserError } from './util.js';
import * as claude from './readers/claude.js';

const DAYS = 7;
/** Claude Code cuts anything longer than 10,000 characters down to a preview. */
export const HOOK_LIMIT = 9000;

/** Why a session looks cut off, or null when it came to an end of its own (or the user stopped it with Esc). */
export function cutOff(session) {
  switch (session.last) {
    case 'stop': return session.events.findLast((e) => e.type === 'stop')?.limit ? 'it reached the usage limit' : 'it ended with an error';
    case 'request': return 'the last request got no answer';
    case 'tool': return session.events.at(-1)?.state === 'open' ? 'a command was still running' : 'a step was still running';
    case 'result': return 'it stopped in the middle of a step';
    default: return null;
  }
}

/** Is this session open in another window right now? Claude Code keeps one small file per running process. */
export function isRunning(ref, env, now = Date.now()) {
  // OpenCode keeps no such list. A session that ended with an error is not running; otherwise a few quiet seconds must do.
  if (ref.app !== claude.app) return now - ref.updated < 20e3;
  const dir = path.join(path.dirname(claude.home(env)), 'sessions');
  let files;
  try { files = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)); } catch { return now - ref.updated < 3 * 60e3; }
  for (const f of files) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (d.sessionId !== ref.id) continue;
      try { process.kill(d.pid, 0); return true; } catch (e) { if (e.code === 'EPERM') return true; }
    } catch { /* unreadable: ignore */ }
  }
  return false;
}
export const SINCE = (now = Date.now()) => now - DAYS * 864e5;

/** Decides whether a new session should be told about the last one. Returns the reason, or null to stay silent. */
export function reasonToBrief({ ref, session, handoff, env, now = Date.now() }) {
  if (!session || (session.end ?? ref.updated) < SINCE(now)) return null;
  const cut = cutOff(session);
  if (session.last !== 'stop' && isRunning(ref, env, now)) return null;
  if (cut) return `The last session here was cut off: ${cut}.`;
  // Notes from "save" count until the session itself goes on after them.
  const notes = handoff?.session?.id === session.id ? handoff.statements?.filter((s) => s.note) ?? [] : [];
  return notes.length && session.end <= Math.max(...notes.map((s) => s.note.time ?? 0)) + 120e3 ? 'The last session here was handed over with notes.' : null;
}

// --- the hook in Claude Code's settings ---
const OURS = /[\\/]bin[\\/]lastleft\.js"? hook(?:\s|$)/;
const command = () => {
  const bin = slash(fileURLToPath(new URL('../bin/lastleft.js', import.meta.url)));
  if (/[\\/]_npx[\\/]/.test(bin)) throw new UserError('"npx" keeps lastleft only for a while, so a hook would stop working. Install it first: npm install -g github:Veteran504/lastleft');
  if (/["$`\n]/.test(bin)) throw new UserError(`lastleft is installed in a folder whose name can't be used safely in a command: ${bin}`);
  return `node "${bin}" hook`;
};

export function settingsFile({ user, root, env }) {
  return user ? path.join(path.dirname(claude.home(env)), 'settings.json') : path.join(root, '.claude', 'settings.local.json');
}

/** Adds or removes the hook. Returns {file, action, before, after}; writes nothing when `show` is set. */
export function changeSettings(file, { remove = false, show = false } = {}) {
  let text = null, data = {};
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw new UserError(`${file} could not be read: ${e.message}`); }
  if (text?.trim()) {
    try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) { throw new UserError(`${file} is not valid JSON (${e.message}). Nothing was changed.`); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new UserError(`${file} does not hold settings. Nothing was changed.`);
  }
  const hooks = data.hooks ?? {}, groups = hooks.SessionStart ?? [];
  if (typeof hooks !== 'object' || Array.isArray(hooks) || !Array.isArray(groups)) throw new UserError(`The hooks in ${file} have a shape lastleft doesn't know. Nothing was changed.`);
  const mine = (h) => typeof h?.command === 'string' && OURS.test(h.command);
  const had = groups.some((g) => g?.hooks?.some?.(mine));
  // Only groups that held our hook are touched; one left empty by that is dropped.
  const rest = groups.flatMap((g) => { if (!g?.hooks?.some?.(mine)) return [g]; const h = g.hooks.filter((x) => !mine(x)); return h.length ? [{ ...g, hooks: h }] : []; });
  const entry = remove ? null : { matcher: 'startup', hooks: [{ type: 'command', command: command(), timeout: 60 }] };
  const next = { ...data, hooks: { ...hooks, SessionStart: entry ? [...rest, entry] : rest } };
  if (!next.hooks.SessionStart.length) delete next.hooks.SessionStart;
  if (!Object.keys(next.hooks).length) delete next.hooks;
  const same = JSON.stringify(next) === JSON.stringify(data);
  const action = remove ? (had ? 'removed' : 'absent') : same ? 'present' : had ? 'updated' : 'added';
  let kept = null;
  if (!show && !same && action !== 'absent') {
    const real = text === null ? file : realOr(file), indent = /^([ \t]+)\S/m.exec(text ?? '')?.[1] ?? '  ';
    const backup = `${real}.before-lastleft`, tmp = `${real}.${process.pid}.tmp`, crlf = text?.includes('\r\n');
    try {
      fs.mkdirSync(path.dirname(real), { recursive: true });
      if (remove && !Object.keys(next).length && !fs.existsSync(backup)) fs.unlinkSync(real);
      else {
        const mode = text === null ? 0o600 : fs.statSync(real).mode;
        // The first version is the one worth keeping; setting up twice must not replace it.
        if (!remove && text !== null && !fs.existsSync(backup)) { fs.writeFileSync(backup, text, { mode }); kept = backup; }
        const body = JSON.stringify(next, null, indent) + '\n';
        fs.writeFileSync(tmp, crlf ? body.replaceAll('\n', '\r\n') : body, { mode });
        fs.renameSync(tmp, real);
        if (remove) fs.rmSync(backup, { force: true });
      }
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      if (kept) fs.rmSync(kept, { force: true });
      throw new UserError(`${file} could not be written: ${e.message}. Nothing was changed.`);
    }
  }
  return { file, action, entry, backup: kept, had: text !== null };
}
