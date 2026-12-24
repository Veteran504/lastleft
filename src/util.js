import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/** An error whose message is meant for the user; shown without a stack trace. */
export class UserError extends Error {}

export const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

const winLike = process.platform === 'win32' || process.platform === 'darwin';
/** Comparable form of a path (case-insensitive where the system usually is). */
export const norm = (p) => {
  const r = path.resolve(p);
  return winLike ? r.toLowerCase().normalize('NFC') : r;
};
export const realOr = (p) => {
  try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
};
export const samePath = (a, b) => norm(a) === norm(b);
export const inside = (parent, child) => {
  const rel = path.relative(norm(parent), norm(child));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
};
export const slash = (p) => p.split(path.sep).join('/');

/** Removes terminal colours and control characters, so quoted output can't act on a terminal. */
export const plain = (s) =>
  String(s ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');

export const time = (ms) => {
  if (!ms || Number.isNaN(ms)) return 'at an unknown time';
  const d = new Date(ms), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
export const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
export const list = (items, max = 6) =>
  items.length <= max ? items.join(', ') : `${items.slice(0, max).join(', ')} and ${items.length - max} more`;

export function writeFileSafe(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
