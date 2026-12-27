// What a key or a password looks like: the one place for these patterns.
//   SECRET          refuse a text that holds one (generate-memory, snapshots.mjs)
//   blankSecrets    keep the text and blank the secret out (a cloud session's copy, cloud-lines.mjs)
// Patterns find common shapes only, so both can miss one.

export const SECRET = /-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----|\b(?:cps_|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA)[\w-]{8,}|(?:password|token|api[_-]?key|secret)["']?\s*[:=]\s*["']?[^\s"']{4,}/i;

export const BLANK = '[hidden by Constella]';

const PRIVATE_KEY = /-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[\w ]+ )?PRIVATE KEY-----|$)/g;
const KEYS = /\b(?:cps_|csk_|cot_|cak_|sk-|sk_live_|sk_test_|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[\w-]{8,}|\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;
const BEARER = /\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi;
// user:password in an address, such as postgres://me:pass@host
const IN_URL = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s/@]+(@)/gi;
const NAMED = /((?:password|passwd|token|api[_-]?key|secret(?:[_-]?(?:access[_-]?)?key)?)\\?["']?\s*[:=]\s*\\?["']?)[^\s"'\\]{4,}/gi;
const SECRET_NAME = /(?:password|passwd|token|api[_-]?key|secret)$/i;

/** The text with every key, token and password that can be recognised blanked out. */
export function blankSecrets(text) {
  return String(text ?? '')
    .replace(PRIVATE_KEY, BLANK)
    .replace(BEARER, `$1 ${BLANK}`)
    .replace(KEYS, BLANK)
    .replace(IN_URL, `$1${BLANK}$2`)
    .replace(NAMED, `$1${BLANK}`);
}

/** The same for every text inside a JSON value; a text under a name such as "password" goes as a whole. */
export function blankSecretsIn(value, name = '') {
  if (typeof value === 'string') return value && SECRET_NAME.test(name) ? BLANK : blankSecrets(value);
  if (Array.isArray(value)) return value.map((one) => blankSecretsIn(one, name));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, one]) => [blankSecrets(key), blankSecretsIn(one, key)]));
  }
  return value;
}
