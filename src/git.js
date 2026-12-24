import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sha, slash, UserError } from './util.js';

export const DIR = '.lastleft';
const BIG = 64 * 1024 * 1024;

function git(cwd, args, input) {
  const r = spawnSync('git', ['-c', 'core.quotepath=off', '-c', 'core.fsmonitor=false', ...args], {
    cwd, input, encoding: 'utf8', maxBuffer: 1 << 30, windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
  });
  return { ok: r.status === 0, out: r.stdout ?? '', err: (r.stderr || r.error?.message || '').trim(), missing: r.error?.code === 'ENOENT' };
}

/** {root, git: true} for a work tree, otherwise {root: cwd, git: false, why}. */
export function openProject(cwd) {
  const r = git(cwd, ['rev-parse', '--show-toplevel']);
  if (r.ok && r.out.trim()) return { root: path.resolve(r.out.replace(/\r?\n$/, '')), git: true };
  if (!r.missing && git(cwd, ['rev-parse', '--is-inside-git-dir']).out.trim() === 'true') throw new UserError('This is git\'s own folder, or a repository without files. Go to the project\'s folder first.');
  const why = r.missing ? 'git is not installed or not on the PATH'
    : /not a git repository/i.test(r.err) ? 'this folder is not in a git repository'
    : `git could not read this folder: ${r.err.split('\n')[0]}`;
  return { root: path.resolve(cwd), git: false, why };
}

const OPERATIONS = [['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['BISECT_LOG', 'bisect']];

export function gitState(root) {
  const headRef = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const log = git(root, ['log', '-1', '--format=%H%x00%ct%x00%s', '--no-show-signature']);
  const [head = null, ct, subject = ''] = log.ok ? log.out.replace(/\n$/, '').split('\0') : [];
  const paths = git(root, ['rev-parse', ...OPERATIONS.flatMap(([f]) => ['--git-path', f])]).out.split(/\r?\n/);
  const at = OPERATIONS.findIndex((_, i) => paths[i] && fs.existsSync(path.resolve(root, paths[i]))), op = OPERATIONS[at];
  let opTime = null;
  if (op) { try { opTime = fs.statSync(path.resolve(root, paths[at])).mtimeMs; } catch { /* just finished */ } }
  // The reflog's own dates say when HEAD last moved here, whatever the commit's date is.
  const moved = /@\{(\d+)[^}]*\}/.exec(git(root, ['reflog', '-1', '--date=unix', '--format=%gd', 'HEAD', '--']).out);
  const st = git(root, ['status', '--porcelain=v1', '-z', '-uall', '--no-renames', '--ignore-submodules=none']);
  if (!st.ok) throw new Error(`git status failed: ${st.err}`);
  const files = new Map();
  for (const e of st.out.split('\0')) {
    if (!e) continue;
    const p = e.slice(3);
    if (p !== DIR && !p.startsWith(DIR + '/')) files.set(p, e.slice(0, 2));
  }
  const conflicts = [...files].filter(([, c]) => /U|^AA$|^DD$/.test(c)).map(([p]) => p);
  return { branch: headRef.ok ? headRef.out.trim() : null, head, headTime: moved ? moved[1] * 1000 : ct ? ct * 1000 : null, opTime, subject, operation: op ? op[1] : null, conflicts, files };
}

export function statusWord(code) {
  if (!code) return null;
  if (/U|^AA$|^DD$/.test(code)) return 'in conflict';
  if (code === '??') return 'new, not in git yet';
  if (code.includes('D')) return 'deleted, not committed';
  if (code[0] === 'A') return 'new, not committed';
  return 'modified, not committed';
}

/** Content hashes for project-relative paths: a string, or null when the file is absent. */
export function hashFiles(root, rels, useGit) {
  const out = {}, batch = [];
  for (const rel of rels) {
    const abs = path.resolve(root, rel);
    let st;
    try { st = fs.lstatSync(abs); } catch (e) { out[rel] = e.code === 'ENOENT' || e.code === 'ENOTDIR' ? null : 'unreadable'; continue; }
    if (st.isSymbolicLink()) { try { out[rel] = 'link:' + sha(fs.readlinkSync(abs)); } catch { out[rel] = 'unreadable'; } }
    else if (st.isDirectory()) out[rel] = submodule(abs) ?? 'folder';
    else if (!st.isFile()) out[rel] = 'special';
    else if (st.size > BIG) out[rel] = `big:${st.size}:${Math.round(st.mtimeMs)}`;
    else if (useGit && !path.isAbsolute(rel) && !/[\n\r"]/.test(rel)) batch.push(rel);
    else out[rel] = plainHash(abs);
  }
  if (batch.length) {
    const r = git(root, ['hash-object', '--stdin-paths'], batch.join('\n') + '\n');
    const ids = r.out.split(/\r?\n/).filter(Boolean);
    if (r.ok && ids.length === batch.length) batch.forEach((p, i) => { out[p] = ids[i]; });
    else for (const p of batch) { const one = git(root, ['hash-object', '--', p]); out[p] = one.ok ? one.out.trim() : 'unreadable'; }
  }
  return out;
}
/** A submodule's fingerprint: its commit, and its uncommitted content if there is any. */
function submodule(abs) {
  if (!fs.existsSync(path.join(abs, '.git'))) return null;
  const head = git(abs, ['rev-parse', 'HEAD']).out.trim(), st = git(abs, ['status', '--porcelain', '-z', '-uall', '--no-renames']);
  if (!st.ok) return 'unreadable';
  const files = st.out.split('\0').filter(Boolean).map((e) => e.slice(3));
  return files.length ? `${head}+${sha(JSON.stringify(hashFiles(abs, files, true)))}` : head;
}
function plainHash(abs) { try { return 'sha256:' + sha(fs.readFileSync(abs)); } catch { return 'unreadable'; } }

const SKIP = new Set(['.git', 'node_modules', DIR, '.venv', 'venv', '__pycache__', '.cache']);
const MAX_WALK = 3000;
/** Files of a folder without git, or null when there are too many to fingerprint. */
export function walk(root) {
  const out = [], todo = [''];
  while (todo.length) {
    const d = todo.pop();
    let entries;
    try { entries = fs.readdirSync(path.join(root, d), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const rel = d ? `${d}/${e.name}` : e.name;
      if (e.isDirectory()) todo.push(rel);
      else if (out.push(rel) > MAX_WALK) return null;
    }
  }
  return out;
}

/** The project's content now: a commit plus everything that differs from it. */
export function snapshot(project, state) {
  if (project.git) return { base: state.head, over: hashFiles(project.root, [...state.files.keys()], true) };
  const files = walk(project.root);
  return files ? { base: null, over: hashFiles(project.root, files, false) } : null;
}

const tree = (root, commit) => {
  if (!commit) return new Map();
  const r = git(root, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  if (!r.ok) return null;
  return new Map(r.out.split('\0').filter(Boolean).map((e) => { const t = e.indexOf('\t'); return [e.slice(t + 1), e.slice(0, t).split(' ')[2]]; }));
};
/** Paths whose content differs between two snapshots, or null when that can't be known. */
export function diffSnapshots(root, a, b) {
  if (!a || !b) return null;
  let ta = null, tb = null;
  const paths = new Set([...Object.keys(a.over), ...Object.keys(b.over)]);
  if (a.base !== b.base) {
    ta = tree(root, a.base); tb = tree(root, b.base);
    if (!ta || !tb) return null;
    for (const [p, h] of ta) if (tb.get(p) !== h) paths.add(p);
    for (const p of tb.keys()) if (!ta.has(p)) paths.add(p);
  } else if ([...paths].some((p) => !(p in a.over) || !(p in b.over))) {
    ta = tb = tree(root, a.base);
    if (!ta) return null;
  }
  const get = (s, t, p) => (p in s.over ? s.over[p] : t?.get(p) ?? null);
  return [...paths].filter((p) => p !== DIR && !p.startsWith(DIR + '/') && get(a, ta, p) !== get(b, tb, p)).sort();
}

export function commitsBetween(root, from, to) {
  if (!git(root, ['cat-file', '-e', `${from}^{commit}`]).ok) return { known: false };
  const ancestor = git(root, ['merge-base', '--is-ancestor', from, to]).ok;
  const subjects = git(root, ['log', '--format=%h %s', '-n', '50', `${from}..${to}`, '--']).out.split('\n').filter(Boolean);
  return { known: true, ancestor, subjects };
}

/** The project's files (tracked or new) with their modification times: [{path, mtime}], or null. */
export function modified(project) {
  let files;
  if (project.git) {
    const r = git(project.root, ['ls-files', '-z', '-c', '-o', '--exclude-standard']);
    if (!r.ok) return null;
    files = [...new Set(r.out.split('\0').filter(Boolean))];
  } else files = walk(project.root);
  return files && files.flatMap((f) => {
    if (f === DIR || f.startsWith(DIR + '/')) return [];
    try { const s = fs.statSync(path.join(project.root, f)); return s.isFile() ? [{ path: slash(f), mtime: s.mtimeMs }] : []; } catch { return []; }
  });
}

export const isIgnored = (root, file) => git(root, ['check-ignore', '-q', '--', file]).ok;
/** Keeps the handoff folder (or another path) out of git without touching the project's own .gitignore. */
export function excludeFromGit(root, what = `${DIR}/`) {
  const r = git(root, ['rev-parse', '--git-path', 'info/exclude']);
  if (!r.ok) return false;
  const file = path.resolve(root, r.out.replace(/\r?\n$/, ''));
  try {
    const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!old.split(/\r?\n/).includes(what)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${old && !old.endsWith('\n') ? '\n' : ''}${what}\n`);
    }
    return true;
  } catch { return false; }
}
