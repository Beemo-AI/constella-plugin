// Sign in to Constella from the terminal, once, in the browser.
//
// Plain version: `constella setup` starts a small helper process (`constella _signin`). The helper listens on
// this computer only (127.0.0.1), opens Constella's own sign-in page, and when the person presses Allow the
// page sends the browser back to the helper with a one-time code. The helper swaps the code for the person's
// API key, saves it (credentials.mjs), ends that sign-in on the server, and exits. On a Mac it first stays up to
// 2 minutes more, so the page's "Back to terminal" button can bring the terminal app to the front.
//
// It is a separate process so the sign-in survives when an AI tool stops the setup command after its time
// limit: run `constella setup` again and it picks the same sign-in up. Its state is one small file,
// ~/.constella/signin.json: { pid, url, started_at, status: waiting | done | error, message }. No secret is
// ever written there, printed, or put in a URL.
//
// The server side is Constella's OAuth sign-in (the one `codex mcp login` uses) with one more scope,
// `constella:key`, which the server only grants to a program on the person's own computer.

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { DEFAULT_API, VERSION } from './api.mjs';
import { homeDir, sameServer, writeCredentials } from './credentials.mjs';

export const SIGN_IN_LIMIT_MS = 10 * 60 * 1000;
export const DESKTOP_APP_URL = 'https://www.constella.app/download';
export const WEB_APP_URL = 'https://the.constella.app';
const SCOPES = 'constella:mcp constella:mcp:write constella:key';
// After the page is shown, the helper stays up this long so its "Back to terminal" button can still work.
export const BACK_WINDOW_MS = 2 * 60 * 1000;
// Names for the button, by macOS app id. Any other app still works: the button then says "your terminal".
const TERMINAL_NAMES = {
  'dev.warp.Warp-Stable': 'Warp',
  'dev.warp.Warp': 'Warp',
  'com.apple.Terminal': 'Terminal',
  'com.googlecode.iterm2': 'iTerm',
  'com.mitchellh.ghostty': 'Ghostty',
  'net.kovidgoyal.kitty': 'kitty',
  'org.alacritty': 'Alacritty',
  'com.github.wez.wezterm': 'WezTerm',
  'co.zeit.hyper': 'Hyper',
  'com.microsoft.VSCode': 'VS Code',
  'com.todesktop.230313mzl4w4u92': 'Cursor',
  'com.exafunction.windsurf': 'Windsurf',
};
const USER_AGENT = `constella-agent-plugin/${VERSION}`;

/** The server to sign in to: CONSTELLA_API_URL, else https://api.constella.app. (Never a saved one: we are signing in fresh.) */
export function signInBase(env = process.env) {
  return String(env.CONSTELLA_API_URL || DEFAULT_API).trim().replace(/\/+$/, '') || DEFAULT_API;
}

/** The MCP address for a base: CONSTELLA_MCP_URL, else <base>/mcp. */
export function mcpUrl(base, env = process.env) {
  const target = String(env.CONSTELLA_MCP_URL || '').trim() || `${base}/mcp`;
  return sameServer(target, base) ? target : '';
}

/** Where the sign-in routes live: the MCP address's own origin + /mcp/oauth. */
export function oauthBase(base, env = process.env) {
  const target = mcpUrl(base, env);
  return target ? `${new URL(target).origin}/mcp/oauth` : '';
}

export function signInFile(env = process.env) {
  return path.join(homeDir(env), 'signin.json');
}

/** The sign-in state file's content, or null. Never throws. */
export function readSignIn(env = process.env) {
  try {
    const raw = JSON.parse(fs.readFileSync(signInFile(env), 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

function writeSignIn(state, env) {
  const dir = homeDir(env);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = signInFile(env);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function clearSignIn(env = process.env) {
  try {
    fs.unlinkSync(signInFile(env));
  } catch {
    /* nothing to clear */
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/** A sign-in that is still waiting for the person (its helper is alive and not too old), or null. */
export function liveSignIn(env = process.env, now = Date.now()) {
  const state = readSignIn(env);
  if (!state || state.status !== 'waiting' || !state.url) return null;
  if (!alive(state.pid) || now - Number(state.started_at || 0) > SIGN_IN_LIMIT_MS) return null;
  return state;
}

function base64url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': USER_AGENT, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { status: res.status, ok: res.ok, data: data && typeof data === 'object' ? data : {} };
}

async function postForm(url, form) {
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': USER_AGENT },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(20000),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { status: res.status, ok: res.ok, data: data && typeof data === 'object' ? data : {} };
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * The app this command runs in, as { id, name }, so the page can bring it back to the front; null when that
 * cannot be done (not a Mac, or no app id). macOS gives every program the id of the app it was started from.
 */
export function terminalApp(env = process.env, platform = process.platform) {
  const id = String(env.__CFBundleIdentifier || '');
  if (platform !== 'darwin' || !/^[A-Za-z0-9][A-Za-z0-9.-]{2,200}$/.test(id)) return null;
  return { id, name: TERMINAL_NAMES[id] || '' };
}

/** Bring that app to the front. Never throws. With CONSTELLA_NO_BROWSER (tests) nothing on the desktop is touched. */
function bringBack(app, env) {
  if (!app) return false;
  if (env.CONSTELLA_NO_BROWSER) return true;
  try {
    const child = spawn('open', ['-b', app.id], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// Inline brand marks (zero external image requests) for the connected-apps row on the sign-in completion page.
const APP_LOGOS_HTML = [
  ['GitHub', '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2c-3.3.7-4-1.6-4-1.6-.6-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1.1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.5-1.3-5.5-5.9 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.1-3.2 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0c2.3-1.5 3.3-1.2 3.3-1.2.6 1.7.2 2.9.1 3.2.8.8 1.2 1.9 1.2 3.2 0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A12 12 0 0 0 12 .3"/></svg>'],
  ['Notion', '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M4.5 4.2c.8.6 1.1.6 2.6.5l13.2-.8c.3 0 .1-.3-.1-.3L18 2.1c-.6-.5-1.5-1-3.1-.9L2.5 2.1c-.5 0-.6.3-.4.5l2.4 1.6zm.8 3.2v13.9c0 .7.4 1 1.2 1l14.6-.8c.8 0 .9-.5.9-1.1V6.6c0-.6-.2-.9-.8-.9l-15 .9c-.6 0-.9.3-.9.8zm14.4.8c.1.4 0 .8-.4.9l-.7.1v10.2c-.6.3-1.1.5-1.6.5-.7 0-.9-.2-1.5-.9L11 11.6v7l1.5.3s0 .8-1.1.8l-3 .2c-.1-.2 0-.6.3-.7l.8-.2V9.8L8.4 9.7c-.1-.4.1-1 .8-1l3.2-.2 4.9 7.5V9.5l-1.3-.1c-.1-.5.3-.9.8-.9l2.9-.3z"/></svg>'],
  ['Slack', '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="#E01E5A" d="M5.4 15.2a2.2 2.2 0 1 1-2.2-2.2h2.2v2.2zm1.1 0a2.2 2.2 0 1 1 4.4 0v5.5a2.2 2.2 0 1 1-4.4 0v-5.5z"/><path fill="#36C5F0" d="M8.7 5.4a2.2 2.2 0 1 1 2.2-2.2v2.2H8.7zm0 1.1a2.2 2.2 0 1 1 0 4.4H3.2a2.2 2.2 0 1 1 0-4.4h5.5z"/><path fill="#2EB67D" d="M18.6 8.7a2.2 2.2 0 1 1 2.2 2.2h-2.2V8.7zm-1.1 0a2.2 2.2 0 1 1-4.4 0V3.2a2.2 2.2 0 1 1 4.4 0v5.5z"/><path fill="#ECB22E" d="M15.3 18.6a2.2 2.2 0 1 1-2.2 2.2v-2.2h2.2zm0-1.1a2.2 2.2 0 1 1 0-4.4h5.5a2.2 2.2 0 1 1 0 4.4h-5.5z"/></svg>'],
  ['Gmail', '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="#EA4335" d="M20 5.5v13a1.5 1.5 0 0 1-1.5 1.5H17V9.7L12 13.5 7 9.7V20H5.5A1.5 1.5 0 0 1 4 18.5v-13c0-1.3 1.5-2 2.5-1.2L12 8.4l5.5-4.1c1-.8 2.5-.1 2.5 1.2z"/><path fill="#4285F4" d="M4 9.7V18.5A1.5 1.5 0 0 0 5.5 20H7V9.7z"/><path fill="#34A853" d="M20 9.7V18.5a1.5 1.5 0 0 1-1.5 1.5H17V9.7z"/></svg>'],
  ['Google Drive', '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="#00AC47" d="M8.7 3.5h6.6l6.2 10.7-3.3 5.7-6.2-10.7z"/><path fill="#0066DA" d="M2.5 14.2h12.4l3.3 5.7H5.8z"/><path fill="#FFBA00" d="M8.7 3.5l3.3 5.7-6.2 10.7-3.3-5.7z"/></svg>'],
  ['Google Calendar', '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><rect x="3" y="4" width="18" height="17" rx="3" fill="#FFFFFF" stroke="#4285F4" stroke-width="2"/><path fill="#4285F4" d="M3 7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v2H3V7z"/><text x="12" y="17.5" text-anchor="middle" font-family="-apple-system,sans-serif" font-size="8.5" font-weight="700" fill="#1A73E8">31</text></svg>'],
].map(([name, svg]) => `<span class="app" title="${name}" aria-label="${name}">${svg}</span>`).join('');

export function page(title, text, { success = false, email = '', back = null, backToken = '' } = {}) {
  // Fixed words only (plus safely escaped verified account email from `/api-key`, never query params).
  const safeEmail = email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? escapeHtml(email) : '';
  // The main thing to do next: go back to the terminal. A button when this computer can bring it to the front.
  const where = back && back.name ? escapeHtml(back.name) : 'terminal';
  const backButton =
    back && /^[A-Za-z0-9_-]{16,}$/.test(backToken)
      ? `<button class="btn primary" id="back" type="button">Back to ${where}</button>
<p class="note" id="back-note" hidden></p>
<script>
document.getElementById('back').addEventListener('click', async () => {
  const note = document.getElementById('back-note');
  let ok = false;
  try { ok = (await fetch('/back?t=${backToken}', { method: 'POST' })).ok; } catch {}
  note.textContent = ok ? 'Done. You can close this tab.' : 'Switch to your terminal. You can close this tab.';
  note.hidden = false;
  window.close();
});
</script>`
      : '';
  // Under the card, small: the rest of Constella, for later.
  const more = success
    ? `<section class="more">
<div class="apps" aria-label="Apps you can connect">${APP_LOGOS_HTML}</div>
<p>See your agents' memories and connect your apps with the same email${safeEmail ? ` (<strong>${safeEmail}</strong>)` : ''}. <a href="${WEB_APP_URL}" target="_blank" rel="noopener">Open Constella</a></p>
</section>`
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Constella</title>
<style>
:root{--bg:#FBFAF7;--card:#FFFFFF;--ink:#141413;--muted:#5E5D59;--line:#E7E4DC;--tile:#F6F4EE;--accent:#17786D;--accent-ink:#FFFFFF}
@media (prefers-color-scheme:dark){:root{--bg:#0B0B0A;--card:#141413;--ink:#F3F1EC;--muted:#A1A09A;--line:#262624;--tile:#1C1C1A;--accent:#239B8D;--accent-ink:#071513}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:20px;padding:24px;background:var(--bg);color:var(--ink);font:15px/1.6 -apple-system,BlinkMacSystemFont,"Inter","Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
.card{width:100%;max-width:460px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:36px 34px 32px;box-shadow:0 1px 2px rgba(20,20,19,.04)}
.brand{display:inline-flex;align-items:center;gap:9px;margin-bottom:22px;color:var(--ink);font-size:12px;font-weight:600;letter-spacing:.14em;text-transform:uppercase}
h1{margin:0 0 10px;font-family:"Iowan Old Style","Palatino Linotype","Book Antiqua",Georgia,"Times New Roman",serif;font-size:28px;font-weight:400;line-height:1.2;letter-spacing:-.01em;overflow-wrap:anywhere}
p{margin:0 0 12px;color:var(--muted)}
strong{color:var(--ink);font-weight:600}
.btn{width:100%;margin-top:14px;display:inline-flex;align-items:center;justify-content:center;padding:13px 18px;border-radius:9px;font:inherit;font-size:16px;font-weight:600;cursor:pointer;transition:opacity .15s ease}
.btn:hover{opacity:.9}
.primary{background:var(--accent);color:var(--accent-ink);border:1px solid var(--accent)}
.note{margin:12px 0 0;font-size:13px;text-align:center}
.more{width:100%;max-width:460px;padding:0 6px;font-size:13px;line-height:1.55}
.more p{margin:0;color:var(--muted)}
.more a{color:var(--ink);font-weight:500;text-decoration:underline;text-underline-offset:3px;white-space:nowrap}
.apps{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin:0 0 8px}
.app{width:26px;height:26px;border-radius:7px;background:var(--tile);border:1px solid var(--line);display:inline-flex;align-items:center;justify-content:center;color:var(--ink)}
</style></head><body><main class="card">
<div class="brand"><svg width="16" height="16" viewBox="0 0 28 28" fill="none" aria-hidden="true"><path d="M14 4v20M4 14h20" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>Constella</div>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(text)}</p>${backButton}
</main>${more}</body></html>`;
}

/** Why the key could not be fetched, in words a person can act on. */
function keyProblem(status, data) {
  const said = typeof data.error_description === 'string' ? data.error_description : '';
  if (status === 404 && !data.error) return 'This Constella server is too old for one-step setup. Use a key instead: see the README, "The key".';
  if (status === 403 && data.error === 'insufficient_scope') return 'The sign-in did not allow fetching your key (was "Allow" pressed with writing on?). Run setup again.';
  return said || `The server answered ${status} when asked for your key.`;
}

/**
 * The helper process: do one whole sign-in, then return. Never throws; the outcome is in signin.json
 * ({status: "done"} with the credentials saved, or {status: "error", message}).
 * `emailHint` only fills the email box on the sign-in page.
 */
export async function runSignIn(env = process.env, { emailHint = '', limitMs = SIGN_IN_LIMIT_MS, backWindowMs = BACK_WINDOW_MS } = {}) {
  const base = signInBase(env);
  const oauth = oauthBase(base, env);
  const started = Date.now();
  const state = { pid: process.pid, started_at: started, status: 'starting', api_url: base };
  const fail = (message) => writeSignIn({ ...state, status: 'error', message, url: undefined }, env);

  if (!oauth) return fail('Check the server addresses. Sign-in and the API must use the same server.');
  const expectedState = base64url(crypto.randomBytes(24));
  const verifier = base64url(crypto.randomBytes(48));
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest());

  let finish;
  const answered = new Promise((resolve) => {
    finish = resolve;
  });
  let reply = null; // set once the outcome is known, so the browser tab shows the true result
  let shown = false; // the browser tab got its page
  // The page's "Back to terminal" button. Only a page this helper served knows the token.
  const app = terminalApp(env);
  const backToken = base64url(crypto.randomBytes(18));
  const pageOptions = { back: app, backToken };
  let wentBack;
  const backClicked = new Promise((resolve) => {
    wentBack = resolve;
  });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/back') {
      const ok = url.searchParams.get('t') === backToken && bringBack(app, env);
      res.writeHead(ok ? 200 : 403, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok }));
      if (ok) wentBack();
      return;
    }
    if (req.method !== 'GET' || url.pathname !== '/callback') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
      return;
    }
    if (url.searchParams.get('state') !== expectedState) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('That link is not for this sign-in', 'Go back to your terminal and run setup again.', pageOptions));
      return;
    }
    if (reply) {
      // The one-time code was already used (a reloaded tab): the first answer stands.
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page('This sign-in was already used', 'Go back to your terminal.', pageOptions));
      return;
    }
    reply = (ok, text, email = '') => {
      shown = true;
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(
        ok
          ? page(email ? `You are signed in as ${email}` : 'You are signed in', 'You can go back to your terminal.', { ...pageOptions, success: true, email })
          : page('Sign-in did not finish', text, pageOptions),
      );
    };
    finish({ code: url.searchParams.get('code') || '', error: url.searchParams.get('error') || '' });
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const redirect = `http://127.0.0.1:${server.address().port}/callback`;

    const reg = await postJson(`${oauth}/register`, {
      client_name: 'Constella setup',
      redirect_uris: [redirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code'],
      scope: SCOPES,
    });
    const clientId = reg.data.client_id;
    if (!reg.ok || typeof clientId !== 'string') {
      fail(`Could not start the sign-in (${oauth} answered ${reg.status}).`);
      return;
    }

    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: expectedState,
      scope: SCOPES,
    });
    if (emailHint) params.set('login_hint', emailHint);
    writeSignIn({ ...state, status: 'waiting', url: `${oauth}/authorize?${params}` }, env);

    const timer = setTimeout(() => finish({ code: '', error: 'timeout' }), Math.max(1000, limitMs));
    const got = await answered;
    clearTimeout(timer);
    if (got.error || !got.code) {
      const why = got.error === 'timeout' ? 'Nobody signed in within 10 minutes.' : got.error === 'access_denied' ? 'The sign-in was cancelled.' : `The sign-in page answered "${got.error || 'no code'}".`;
      if (reply) reply(false, 'Go back to your terminal and run setup again.');
      fail(`${why} Run setup again.`);
      return;
    }

    const token = await postForm(`${oauth}/token`, {
      grant_type: 'authorization_code',
      code: got.code,
      redirect_uri: redirect,
      client_id: clientId,
      code_verifier: verifier,
    });
    const access = token.data.access_token;
    if (!token.ok || typeof access !== 'string') {
      if (reply) reply(false, 'Go back to your terminal and run setup again.');
      fail(`Could not finish the sign-in (the server answered ${token.status}). Run setup again.`);
      return;
    }

    const key = await postJson(`${oauth}/api-key`, undefined, { authorization: `Bearer ${access}` });
    // That sign-in has done its one job: end it on the server, whether or not the key came.
    await postForm(`${oauth}/revoke`, { client_id: clientId, token: access }).catch(() => {});
    if (!key.ok || typeof key.data.api_key !== 'string' || !key.data.api_key) {
      const problem = keyProblem(key.status, key.data);
      if (reply) reply(false, 'Go back to your terminal: it says what to do next.');
      fail(problem);
      return;
    }

    const email = typeof key.data.email === 'string' ? key.data.email : '';
    writeCredentials({ api_key: key.data.api_key, api_url: base, email }, env);
    writeSignIn({ ...state, status: 'done' }, env);
    if (reply) reply(true, '', email);
  } catch (err) {
    if (reply) reply(false, 'Go back to your terminal and run setup again.');
    const reason = err && err.name === 'TimeoutError' ? 'the server took too long to answer' : String((err && err.message) || err);
    fail(`Could not reach ${oauth} (${reason}). A sandbox with no network also causes this.`);
  } finally {
    // Keep answering the page's "Back to terminal" button for a little while (the outcome is already saved).
    if (shown && app && backWindowMs > 0) {
      let timer;
      await Promise.race([backClicked, new Promise((resolve) => (timer = setTimeout(resolve, backWindowMs)))]);
      clearTimeout(timer);
    }
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (server.closeAllConnections) server.closeAllConnections();
    });
  }
}

/** Start the helper as its own process, so it outlives this command. Returns its pid. */
export function startSignInHelper(cliPath, env = process.env, { emailHint = '' } = {}) {
  clearSignIn(env);
  const args = [cliPath, '_signin'];
  if (emailHint) args.push('--email', emailHint);
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', env, windowsHide: true });
  child.unref();
  return child.pid;
}

/** Open a URL in the person's browser. Returns false when no opener could be started. Never throws. */
export function openBrowser(url, env = process.env) {
  if (env.CONSTELLA_NO_BROWSER) return false;
  const [cmd, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}
