/** The automatic briefing for Claude Code: "lastleft setup" adds a hook, and Claude Code runs "lastleft hook" when a session starts. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realOr, slash, UserError, writeFileSafe } from './util.js';
import * as claude from './readers/claude.js';

const DAYS = 7;
/** Claude Code cuts anything longer than 10,000 characters down to a preview. */
export const HOOK_LIMIT = 9000;

/** Why a session looks cut off, or null when it came to an end of its own. */
export function cutOff(session) {
  const last = session.events.findLast((e) => e.type !== 'todo');
  if (!last) return null;
  if (last.type === 'stop') return last.limit ? 'it reached the usage limit' : 'it ended with an error';
  if (last.type === 'request') return 'the last request got no answer';
  if (last.type === 'command' && last.state === 'open') return 'a command was still running';
  return last.type === 'say' ? null : 'it stopped in the middle of a step';
}

/** Is this session open in another window right now? Claude Code keeps one small file per running process. */
export function isRunning(ref, env, now = Date.now()) {
  if (ref.app === claude.app) {
    const dir = path.join(path.dirname(claude.home(env)), 'sessions');
    let files = null;
    try { files = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)); } catch { /* an older version */ }
    if (files) {
      for (const f of files) {
        try {
          const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          if (d.sessionId !== ref.id) continue;
          try { process.kill(d.pid, 0); return true; } catch (e) { if (e.code === 'EPERM') return true; }
        } catch { /* unreadable: ignore */ }
      }
      return false;
    }
  }
  return now - ref.updated < 3 * 60e3;
}

/** Decides whether a new session should be told about the last one. Returns the reason, or null to stay silent. */
export function reasonToBrief({ ref, session, handoff, env, now = Date.now() }) {
  if (!session || now - (session.end ?? ref.updated) > DAYS * 864e5 || isRunning(ref, env, now)) return null;
  const cut = cutOff(session);
  if (cut) return `The last session in this folder was cut off: ${cut}.`;
  return handoff?.session?.id === session.id && handoff.statements?.some((s) => s.note) ? 'The last session in this folder was handed over on purpose, with notes.' : null;
}

// --- the hook in Claude Code's settings ---
const OURS = /lastleft(?:\.js)?"? hook$/;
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
  if (!show && !same && action !== 'absent') {
    const real = text === null ? file : realOr(file), indent = /^([ \t]+)\S/m.exec(text ?? '')?.[1] ?? '  ';
    try {
      fs.mkdirSync(path.dirname(real), { recursive: true });
      if (text !== null) fs.writeFileSync(`${real}.before-lastleft`, text);
      if (remove && !Object.keys(next).length && text !== null) fs.unlinkSync(real);
      else writeFileSafe(real, JSON.stringify(next, null, indent) + '\n');
    } catch (e) { throw new UserError(`${file} could not be written: ${e.message}`); }
  }
  return { file, action, entry, had: text !== null };
}
