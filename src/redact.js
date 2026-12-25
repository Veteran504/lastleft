/** Hides likely passwords and keys. Errs on the side of hiding. */
const HIDE = '[hidden]';
/** Words that follow "password:" or "token =" in code and in sentences without being one. */
const WORDS = new Set('a an and any are as async at await be before bool boolean but by bytes can cannot char check does empty expired expires false field fields for form from function has hash hashed hashing if in input int integer invalid is it keyof length let login max min missing model must name never new nil no none not null number object of on one only optional option options or page param parameter props reads readonly record required reset return returns self should so str string struct text that the then this to true type types undefined unknown use used user users uuid value values var varchar void was when where which will with without you your'.split(' '));
/** Is this value plainly code or prose? Then hiding it would only damage the text. */
function ordinary(name, value, rest) {
  if (/^\\?["']/.test(value)) return false;
  const v = value.replace(/[;,.)\]}|?!:]+$/, '');
  if (WORDS.has(v.toLowerCase()) || /^(?:<|\{|\[|\(|=>)/.test(v)) return true;
  // getToken(user), req.body.password, Type<T>, Type | null
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*[(<[]/.test(value) || (/^[A-Za-z_$]+(?:\.[A-Za-z_$]+)+$/.test(v) && !/=$/.test(name)) || (/:\s*$/.test(name) && /^[A-Z][A-Za-z]+$/.test(v) && /^\s*(?:[|;,)=]|$)/.test(rest + (value.slice(v.length)))) ;
}
const RULES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, HIDE],
  [/\b(?:sk|pk|rk)[-_](?:[A-Za-z]+[-_])*[A-Za-z0-9_-]{16,}/g, HIDE],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,})/g, HIDE],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, HIDE],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, HIDE],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, HIDE],
  [/\bhf_[A-Za-z0-9]{20,}/g, HIDE],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, HIDE],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, `$1 ${HIDE}`],
  [/([a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:)[^\s/@]+@/gi, `$1${HIDE}@`],
  // --password hunter2, -p is too ambiguous to touch
  [/(--?(?:password|passwd|token|secret|api[-_]?key)(?:\s+|=))("[^"]*"|'[^']*'|[^\s"']+)/gi, `$1${HIDE}`],
  [/(\s(?:-u|--user)[ =]?["']?[^\s:"']+:)[^\s"']+/g, `$1${HIDE}`],
  // NAME_TOKEN=value, "apiKey": "value", \"password\":\"value\", password: value
  [/((?:[A-Za-z0-9]+[_-])*(?:password|passwd|passphrase|pwd|(?<=[_-])pass|secret(?:[_-]?key)?|token|api[_-]?key|(?:access|private|encryption|signing)[_-]?key|client[_-]?secret|credentials?)(?:\\?["'])?\s*(?:=|:)\s*)(\\"[^\n]*?\\"|"[^"\n]{3,}"|'[^'\n]{3,}'|(?!\s)(?:(?!\[hidden\])[^\s"'\\]){4,})/gi,
    (m, name, value, at, all) => (ordinary(name, value, all.slice(at + m.length)) || /^\\?["']?(?:\$|%|process\.|os\.|env\b|true\b|false\b|null\b|undefined\b|none\b)/i.test(value) ? m : `${name}${HIDE}`)],
  // the middle of a key whose first line is missing
  [/(?:^[ \t]*[A-Za-z0-9+/]{60,}={0,2}[ \t]*(?:\n|$)){2,}(?:^[ \t]*[A-Za-z0-9+/]{1,76}={0,2}[ \t]*(?:\n|$))?/gm, `${HIDE}\n`],
];

export function redact(text) {
  let s = String(text ?? '');
  for (const [re, to] of RULES) s = s.replace(re, to);
  return s;
}
