/** Hides likely passwords and keys. Errs on the side of hiding. */
const HIDE = '[hidden]';
/** Words that follow "password:" in code and in sentences without being one. Anything else is hidden: when in doubt, hide. */
const WORDS = new Set('any as async await bool boolean bytes char const expired field fields function hash hashed hashing int integer invalid keyof missing must never new nil none not null number object optional props readonly required reset self should str string struct text the this type types undefined unknown uuid varchar void'.split(' '));
const TYPES = 'Field|Column|String|Number|Boolean|Buffer|Bytes|Str|Text|Integer|Any|None|Object|SecretStr|Optional|Union|List|Array|Record|Promise|Map|Maybe|Option|Annotated|Literal|Readonly|Partial|Ref|Uint8Array';
const PLAIN_TYPE = new RegExp(`^(?:${TYPES})(?:[<[(].*)?$`), OWNERS = /^(?:req|res|request|response|this|self|config|cfg|user|props|state|params|options|opts|ctx|data|body|settings|session|event|args|form|input|result|row|account)(?:\.[A-Za-z_$]+)+$/;
/** Is this value plainly code or prose, so that hiding it would only damage the text? */
function ordinary(name, value, rest) {
  const word = /([\w-]+)(?:\\?["'])?\s*[=:]\s*$/.exec(name)?.[1] ?? '';
  // NAME=value, SCREAMING_NAMES and Header-Names carry real values. So does anything in quotes.
  if (/[^\s=:]=$/.test(name) || /^\\?["']/.test(value) || word.includes('-') || (/[A-Z]/.test(word) && word === word.toUpperCase())) return false;
  const v = value.replace(/[;,.)\]}|?]+$/, ''), line = `${value.slice(0, 300)}${rest.slice(0, 300)}`.split('\n')[0];
  return WORDS.has(v.toLowerCase()) || PLAIN_TYPE.test(v) || OWNERS.test(v) || /^(?:[{[(]\s*$|\{\s*\}|\[\s*\]|=>)/.test(line)
    // a whole call, getToken(user), with nothing but punctuation after it
    || /^[a-z_$][A-Za-z_$]*(?:\.[A-Za-z_$]+)*\((?:[^()]|\([^()]*\))*\)(?:[;,)\]}\s]|$)/.test(line);
}
/** $NAME, ${name}, $(command), ${{ secrets.X }}, %NAME%: these name a secret without holding it. `$up3rS3cret` does hold one. */
const REFERENCE = /^\\?["']?(?:\$\{?(?:[A-Z_][A-Z0-9_]*|[a-z_]+)\}?(?:["';,)]|$)|\$\(|\$\{\{|%\w+%)/;
const RULES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, HIDE],
  [/\b(?:sk|pk|rk)[-_](?:[A-Za-z]+[-_])*[A-Za-z0-9_-]{16,}/g, HIDE],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,})/g, HIDE],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, HIDE],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, HIDE],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, HIDE],
  [/\bhf_[A-Za-z0-9]{20,}/g, HIDE],
  [/\bhttps:\/\/hooks\.slack\.com\/services\/[\w/]+/g, HIDE],
  [/\bSG\.[\w-]{16,}\.[\w-]{16,}/g, HIDE],
  [/\bwhsec_[A-Za-z0-9+/=]{16,}/g, HIDE],
  [/(\*\*(?:password|passwort|token|secret|api key)\s*:?\s*\*\*\s*:?\s*)[^\s*]{4,}/gi, `$1${HIDE}`],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, HIDE],
  [/\b(Token)\s+(?=[\w-]*\d)[A-Za-z0-9_-]{16,}/g, `$1 ${HIDE}`],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, `$1 ${HIDE}`],
  [/((?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@]{0,200}:)[^\s/@]{1,500}@/gi, `$1${HIDE}@`],
  // --password hunter2, -p is too ambiguous to touch
  [/(--?(?:password|passwd|token|secret|api[-_]?key)(?:\s+|=))("[^"]*"|'[^']*'|[^\s"']+)/gi, `$1${HIDE}`],
  [/(\s(?:-u|--user)[ =]?["']?[^\s:"']+:)[^\s"']+/g, `$1${HIDE}`],
  // NAME_TOKEN=value, "apiKey": "value", \"password\":\"value\", password: value
  [/((?:password|passwort|kennwort|passwd|passphrase|pwd|(?<=[_-])pass|secret(?:[_-]?key)?|token|api[_-]?key|(?:access|private|encryption|signing|app|master|account|shared)[_-]?key|client[_-]?secret|credentials?)(?:\\?["'])?\s*(?:=|:)\s*)(\\"[^\n]*?\\"|"[^"\n]{3,}"|'[^'\n]{3,}'|(?!\s)(?:(?!\[hidden\])[^\s"'\\]){4,})/gi,
    (m, name, value, at, all) => (REFERENCE.test(value) || ordinary(all.slice(Math.max(0, at - 60), at).match(/[\w-]*$/)[0] + name, value, all.slice(at + m.length, at + m.length + 300)) || /^\\?["']?(?:process\.|os\.|env\b|true\b|false\b|null\b|undefined\b|none\b)/i.test(value) ? m : `${name}${HIDE}`)],
  // SQL: PASSWORD 'x', IDENTIFIED BY 'x'. Kubernetes and compose: name: DB_PASSWORD, and value: x on the next line
  [/\b(PASSWORD|IDENTIFIED BY)(\s+)(?:'[^'\n]*'|"[^"\n]*")/gi, `$1$2${HIDE}`],
  [/(\bname:\s*["']?[\w.-]*(?:pass(?:word|wort|wd)?|secret|token|key|credentials?)[\w.-]*["']?\s*\n\s*value:[ \t]*)[^\s][^\n]*/gi, `$1${HIDE}`],
  // the middle of a key whose first line is missing
  [/(?:^[ \t]*[A-Za-z0-9+/]{60,}={0,2}[ \t]*(?:\n|$)){2,}(?:^[ \t]*[A-Za-z0-9+/]{1,76}={0,2}[ \t]*(?:\n|$))?/gm, `${HIDE}\n`],
];

export function redact(text) {
  let s = String(text ?? '');
  for (const [re, to] of RULES) s = s.replace(re, to);
  return s;
}
