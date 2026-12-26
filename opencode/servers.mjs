// Shared with the CLI. OpenCode also installs this folder on its own.
export const DEFAULT_API = 'https://api.constella.app';
const PRODUCTION = new Set([DEFAULT_API, 'https://fastfind.app', 'https://www.fastfind.app']);

/** Compare origins, including scheme and port. Only local development can use plain HTTP. */
function originOf(value) {
  try {
    if (!/^https?:\/\//i.test(value) || /[\\\s]/.test(value)) return '';
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return '';
    const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (!local && url.protocol !== 'https:') return '';
    return PRODUCTION.has(url.origin) ? DEFAULT_API : url.origin;
  } catch {
    return '';
  }
}

/** The three production HTTPS addresses serve the same API. Other origins must match exactly. */
export function sameServer(a, b) {
  const origin = originOf(a);
  return Boolean(origin && origin === originOf(b));
}

/** URL overrides select a destination. They cannot establish which server owns an existing key. */
export function credentialsFor(wanted, supplied, saved) {
  const key = supplied || saved?.api_key || '';
  const owner = key && saved?.api_key === key ? saved.api_url : DEFAULT_API;
  const base = wanted || owner;
  return { base, key: sameServer(base, owner) ? key : '' };
}
