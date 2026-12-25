/** The one interface every app's reader offers:
 *  find({accepts, env, problems}) sessions of a project, newest first
 *  open(id, env)                  one session by ID
 *  read(ref)                      {events, start, end, problems, mark, ...}
 *  recheck(src)                   is a record still there: same | different | missing
 *  since(mark)                    {requests, activity} recorded after the handoff, or null
 *  title(ref)                     its first request, quickly
 *  where(src)                     a readable name for a source
 */
import fs from 'node:fs';
import path from 'node:path';
import { inside, norm, realOr, samePath, UserError } from '../util.js';
import * as claude from './claude.js';
import * as opencode from './opencode.js';

export const READERS = { 'claude-code': claude, opencode };
const ALIASES = { claude: 'claude-code' };
export const readerFor = (app) => READERS[app];
export const prepare = () => opencode.ready();

/** Sessions started in the project (or a folder inside it that isn't its own repository), newest first. */
export function findSessions({ project, env, app, problems, since, startedIn }) {
  const roots = [...new Set([norm(project.root), norm(realOr(project.root))])];
  const accepts = (dir) => {
    // Without git nothing says where a project ends, so an automatic briefing sticks to the very folder.
    if (startedIn && !project.git) return samePath(realOr(dir), realOr(startedIn));
    for (const d of new Set([dir, realOr(dir)])) {
      const root = roots.find((r) => inside(r, d));
      if (!root) continue;
      for (let p = path.resolve(d); norm(p) !== root && path.dirname(p) !== p; p = path.dirname(p)) if (fs.existsSync(path.join(p, '.git'))) return false;
      return true;
    }
    return false;
  };
  const out = [];
  for (const [name, r] of Object.entries(READERS)) {
    if (app && (ALIASES[app] ?? app) !== name) continue;
    try { out.push(...r.find({ accepts, env, problems, since })); } catch (e) { problems.push(`${r.label} sessions could not be listed (${e.message})`); }
  }
  return out.sort((a, b) => b.updated - a.updated);
}
export function openSession(id, env) {
  for (const r of Object.values(READERS)) { const hit = r.open(id, env); if (hit) return hit; }
  throw new UserError(`No Claude Code or OpenCode session "${id}" was found.`);
}
export const isCurrent = (ref, env) => READERS[ref.app].currentId(env) === ref.id;
