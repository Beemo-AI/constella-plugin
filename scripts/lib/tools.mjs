// What `constella setup` does inside each AI tool it finds on this computer.
//
//   Claude Code  installs the plugin with the tool's own commands. The plugin's MCP server reads the saved key
//                by itself (scripts/mcp-headers.mjs), so nothing secret is written into Claude Code's settings.
//   Codex        installs the plugin, and writes one table, [mcp_servers.constella], into ~/.codex/config.toml
//                with the key in a header (Codex has no helper to fetch it, and an app opened from the Dock
//                sees no shell variables). Hook trust stays with the person: Codex wants a human to do it.
//   Cursor       adds the server to ~/.cursor/mcp.json.
//
// Every function is async (so a spinner can move while a tool's own command runs), resolves to
// { state: 'ok' | 'skip' | 'FAIL', text, short?, todo? } and never throws. `text` is the full line for plain
// mode, `short` the few words the guided screen shows, `todo` a step only the person can do. The key is never
// printed and never passed on a command line.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { hasSuperagent } from './code-map.mjs';
import { homeDir, sameServer } from './credentials.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OPENCODE_PLUGIN_ID = 'constella-memory';
const OPENCODE_PLUGIN_FILES = ['index.mjs', 'plugin.mjs', 'client.mjs', 'conflicts.mjs', 'format.mjs', 'relevance.mjs', 'servers.mjs', 'transcript.mjs', 'package.json'];

export const MARKETPLACE_SOURCE = 'Beemo-AI/constella-plugin';
const PLUGIN = 'constella@constella';

/** Run a command and collect what it printed. Never throws or rejects; a missing program gives code 127. */
export function run(cmd, args, { env = process.env, timeoutMs = 180000 } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, out });
    };
    let child;
    try {
      child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ code: err && err.code === 'ENOENT' ? 127 : 1, out: String((err && err.message) || err) });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done(1);
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (out += chunk));
    child.on('error', (err) => {
      out += String((err && err.message) || '');
      done(err && err.code === 'ENOENT' ? 127 : 1);
    });
    child.on('close', (code) => done(code === null ? 1 : code));
  });
}

async function found(cmd, env) {
  return (await run(cmd, ['--version'], { env, timeoutMs: 20000 })).code === 0;
}

/**
 * Which AI tools are on this computer: { claude, codex, cursor, opencode }, each true or false.
 * The same checks the setup steps make, so a tool shown as "found" is one setup can connect.
 */
export async function detectTools(env = process.env) {
  const [claude, codex, opencode] = await Promise.all([found('claude', env), found('codex', env), found('opencode', env)]);
  const cursor = fs.existsSync(env.CONSTELLA_CURSOR_HOME || path.join(os.homedir(), '.cursor'));
  const openCodeDir = Boolean(env.CONSTELLA_OPENCODE_HOME && fs.existsSync(env.CONSTELLA_OPENCODE_HOME));
  return { claude, codex, cursor, opencode: opencode || openCodeDir };
}

function lastLine(text) {
  const lines = String(text || '').trim().split('\n').filter((l) => l.trim());
  return (lines[lines.length - 1] || '').trim().slice(0, 200);
}

function writeFileAtomic(file, text, mode) {
  const tmp = `${file}.${process.pid}.constella-tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

function modeOf(file, fallback) {
  try {
    return fs.statSync(file).mode & 0o777;
  } catch {
    return fallback;
  }
}

// ----------------------------------------------------------------------------------------------- Claude Code

/**
 * Install (or update) the plugin in Claude Code. `source` is the marketplace to add: the GitHub repo by
 * default, or a local folder (CONSTELLA_PLUGIN_SOURCE) when trying a copy that is not pushed yet.
 */
export async function setUpClaudeCode({ env = process.env, mcp, source = MARKETPLACE_SOURCE } = {}) {
  if (!(await found('claude', env))) return { state: 'skip', text: 'not found on this computer' };

  // Add the marketplace (a no-op or an error when it is already there), then always bring it up to date.
  const added = await run('claude', ['plugin', 'marketplace', 'add', source], { env });
  const updated = await run('claude', ['plugin', 'marketplace', 'update', 'constella'], { env });
  if (added.code !== 0 && updated.code !== 0) {
    return { state: 'FAIL', text: `could not add the plugin marketplace: ${lastLine(added.out) || lastLine(updated.out)}` };
  }
  const installed = await run('claude', ['plugin', 'install', PLUGIN], { env });
  if (installed.code !== 0 && !/already installed/i.test(installed.out)) {
    return { state: 'FAIL', text: `could not install the plugin: ${lastLine(installed.out)}` };
  }
  await run('claude', ['plugin', 'update', PLUGIN], { env }); // a no-op when it is already the newest
  await run('claude', ['plugin', 'enable', PLUGIN], { env }); // a no-op when it is already on

  // Turn on auto-update, so a push to the plugin repo reaches this person without running setup again.
  const auto = turnOnClaudeAutoUpdate(env, source);
  const done = (first) => {
    let result = first;
    if (auto === 'on' && !result.todo) result = { ...result, short: `${result.short} · updates itself` };
    if (result.todo) result = { ...result, short: `${result.short} · one step left for you (below)` };
    if (auto === 'off') return { ...result, text: `${result.text} (auto-update is off: you turned it off)` };
    if (auto === 'unreadable') {
      const todo = 'Claude Code: type /plugin, open Marketplaces, pick "constella" and turn auto-update on (setup could not change ~/.claude/settings.json)';
      const short = result.todo ? result.short : `${result.short} · one step left for you (below)`;
      return { ...result, short, todo: result.todo ? `${result.todo}. Also: ${todo}` : todo };
    }
    return result;
  };

  // A `constella` server the person added themselves wins over the plugin's copy (Claude Code keeps one per
  // address). With a key and no catalog header that server gives the older tool names, and the skills can't save.
  const own = await run('claude', ['mcp', 'get', 'constella'], { env, timeoutMs: 60000 });
  const ownUrl = (own.out.match(/^\s*URL:\s*(\S+)/m) || [])[1] || '';
  if (own.code === 0 && ownUrl && sameServer(ownUrl, mcp)) {
    const scope = /Scope:\s*Local/i.test(own.out) ? 'local' : /Scope:\s*Project/i.test(own.out) ? 'project' : 'user';
    if (/Authorization:/i.test(own.out) && !/X-Constella-Tools:\s*catalog/i.test(own.out)) {
      return done({
        state: 'ok',
        text: 'plugin installed, but your own "constella" server is used and it gives the older tool names',
        short: 'plugin installed',
        todo: `Claude Code: remove your older Constella server so the plugin's own one is used: claude mcp remove constella -s ${scope}`,
      });
    }
    return done({ state: 'ok', text: 'plugin installed (skills and hooks); the memory tools come from the "constella" server you already added', short: 'plugin installed' });
  }
  return done({ state: 'ok', text: 'plugin installed; its memory tools, skills and hooks use your saved key', short: 'plugin installed' });
}

/** Claude Code's own folder: CLAUDE_CONFIG_DIR, else ~/.claude. */
export function claudeConfigDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

/**
 * Return Claude Code user `settings` with auto-update on for our marketplace, or null when nothing should change.
 *
 * Claude Code updates plugins by itself only from Anthropic's own marketplaces. For any other marketplace it waits
 * until `extraKnownMarketplaces.<name>.autoUpdate` is true (the same switch as /plugin > Marketplaces), and a
 * plugin cannot turn that on from its own files. `claude plugin marketplace add` already writes our entry there
 * (with its `source`); we only add `autoUpdate`. An `autoUpdate: false` the person set is their choice and is kept.
 * With a local test copy (CONSTELLA_PLUGIN_SOURCE) and no entry yet, nothing is written.
 */
export function withClaudeAutoUpdate(settings, source = MARKETPLACE_SOURCE) {
  const all = settings.extraKnownMarketplaces;
  if (all !== undefined && (!all || typeof all !== 'object' || Array.isArray(all))) return null;
  const ours = all ? all.constella : undefined;
  if (ours && typeof ours === 'object' && !Array.isArray(ours)) {
    if (ours.autoUpdate !== undefined) return null;
    return { ...settings, extraKnownMarketplaces: { ...all, constella: { ...ours, autoUpdate: true } } };
  }
  if (source !== MARKETPLACE_SOURCE) return null;
  return {
    ...settings,
    extraKnownMarketplaces: { ...(all || {}), constella: { source: { source: 'github', repo: MARKETPLACE_SOURCE }, autoUpdate: true } },
  };
}

/**
 * Set auto-update on in Claude Code's user settings file. Every other setting is kept as it was, and a file that
 * is not plain JSON is never touched. Returns 'on' (now on, or already on), 'off' (the person turned it off),
 * 'skip' (local test copy) or 'unreadable'. Never throws.
 */
function turnOnClaudeAutoUpdate(env, source) {
  const file = path.join(claudeConfigDir(env), 'settings.json');
  let settings = {};
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (raw.trim()) settings = JSON.parse(raw);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') return 'unreadable';
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return 'unreadable';
  const next = withClaudeAutoUpdate(settings, source);
  if (!next) {
    const ours = settings.extraKnownMarketplaces?.constella;
    if (ours?.autoUpdate === false) return 'off';
    return ours?.autoUpdate === true ? 'on' : 'skip';
  }
  try {
    // Write through a symbolic link (dotfile setups) instead of replacing it with a plain file.
    const real = fs.existsSync(file) ? fs.realpathSync(file) : file;
    fs.mkdirSync(path.dirname(real), { recursive: true });
    writeFileAtomic(real, `${JSON.stringify(next, null, 2)}\n`, modeOf(real, 0o644));
    return 'on';
  } catch {
    return 'unreadable';
  }
}

// ------------------------------------------------------------------------------------------------------ Codex

export function codexHome(env = process.env) {
  return env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

const TABLE_LINE = /^\s*\[\[?[^\]]+\]\]?\s*(#.*)?$/;
const OUR_TABLE = /^\s*\[\s*mcp_servers\s*\.\s*(constella|"constella")\s*(\.[^\]]*)?\]\s*(#.*)?$/;
const OUR_NOTE = '# Added by `constella setup`. It holds your Constella key: keep this file private.';

/**
 * Return `text` (a config.toml) with the [mcp_servers.constella] table set to `block`.
 * Any older table of that name (and its sub-tables) is taken out first; every other line is kept as it was.
 */
export function withCodexServer(text, block) {
  const kept = [];
  let skipping = false;
  for (const line of String(text || '').split('\n')) {
    if (TABLE_LINE.test(line)) skipping = OUR_TABLE.test(line);
    if (skipping) continue;
    kept.push(line);
  }
  const body = kept.filter((line) => line.trim() !== OUR_NOTE).join('\n').trimEnd();
  return `${body ? `${body}\n\n` : ''}${OUR_NOTE}\n${block.trim()}\n`;
}

function codexBlock(mcp, key) {
  const q = JSON.stringify; // these values are plain ASCII, so a JSON string is also a TOML string
  return `[mcp_servers.constella]\nurl = ${q(mcp)}\nhttp_headers = { Authorization = ${q(`Bearer ${key}`)}, "X-Constella-Client" = "codex", "X-Constella-Tools" = "catalog" }`;
}

/** Install the plugin in Codex and point its `constella` server at the saved key. */
export async function setUpCodex({ env = process.env, mcp, key, source = MARKETPLACE_SOURCE } = {}) {
  if (!(await found('codex', env))) return { state: 'skip', text: 'not found on this computer' };

  // Codex makes ~/.codex by itself, but when CODEX_HOME names a folder that does not exist yet it stops every
  // command except --version ("failed to resolve CODEX_HOME"). Make that folder, as Codex does for its default.
  if (env.CODEX_HOME) {
    try {
      fs.mkdirSync(env.CODEX_HOME, { recursive: true });
    } catch {
      /* Codex then says why below */
    }
  }

  const added = await run('codex', ['plugin', 'marketplace', 'add', source], { env });
  if (added.code !== 0) return { state: 'FAIL', text: `could not add the plugin marketplace: ${lastLine(added.out)}` };
  await run('codex', ['plugin', 'marketplace', 'upgrade', 'constella'], { env });
  const installed = await run('codex', ['plugin', 'add', PLUGIN], { env });
  if (installed.code !== 0) return { state: 'FAIL', text: `could not install the plugin: ${lastLine(installed.out)}` };

  const file = path.join(codexHome(env), 'config.toml');
  let before = '';
  try {
    before = fs.readFileSync(file, 'utf8');
  } catch {
    before = '';
  }
  const mode = modeOf(file, 0o600);
  try {
    writeFileAtomic(file, withCodexServer(before, codexBlock(mcp, key)), mode);
  } catch (err) {
    return { state: 'FAIL', text: `plugin installed, but ${file} could not be written (${String((err && err.message) || err)})` };
  }
  // Let Codex read its own settings back. If it can't, put the file back exactly as it was.
  const check = await run('codex', ['mcp', 'list'], { env, timeoutMs: 60000 });
  if (check.code !== 0 || !/^constella\s/m.test(check.out)) {
    try {
      writeFileAtomic(file, before, mode);
    } catch {
      /* the check below reports it */
    }
    return { state: 'FAIL', text: `plugin installed, but Codex did not accept the new server entry; ${file} was put back as it was` };
  }

  const trusted = /\[hooks\.state\."constella@constella:[^\]]*session_start/.test(before);
  return {
    state: 'ok',
    text: `plugin installed; the memory tools use your saved key (written to ${file})`,
    short: trusted ? 'plugin installed' : 'plugin installed · one step left for you (below)',
    todo: trusted
      ? 'Codex: if a new session does not load your Constella memory, type /hooks and trust the Constella hooks again (Codex asks again after a plugin update).'
      : 'Codex: start Codex, type /hooks, and trust the Constella hooks. In the Codex app: Settings > Hooks. Until then memory does not load by itself.',
  };
}

// ----------------------------------------------------------------------------------------------------- Cursor

/** Add the server to ~/.cursor/mcp.json, when Cursor has been used on this computer. */
export async function setUpCursor({ env = process.env, mcp, key } = {}) {
  const dir = env.CONSTELLA_CURSOR_HOME || path.join(os.homedir(), '.cursor');
  if (!fs.existsSync(dir)) return { state: 'skip', text: 'not found on this computer' };
  const file = path.join(dir, 'mcp.json');
  let config = {};
  if (fs.existsSync(file)) {
    try {
      config = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return { state: 'FAIL', text: `${file} is not valid JSON, so it was left alone; fix it and run setup again` };
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) return { state: 'FAIL', text: `${file} is not a JSON object, so it was left alone` };
  }
  const servers = config.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers : {};
  servers.constella = { url: mcp, headers: { Authorization: `Bearer ${key}`, 'X-Constella-Client': 'cursor', 'X-Constella-Tools': 'catalog' } };
  config.mcpServers = servers;
  try {
    writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`, modeOf(file, 0o600));
  } catch (err) {
    return { state: 'FAIL', text: `${file} could not be written (${String((err && err.message) || err)})` };
  }
  return { state: 'ok', text: `memory tools added to ${file} (Cursor has no hooks: its skills are a copy step, see cursor/README.md)`, short: 'memory tools added' };
}

// --------------------------------------------------------------------------------------------------- OpenCode

/** Folder where OpenCode reads its user config (`opencode.json` / `opencode.jsonc`). */
export function openCodeHome(env = process.env) {
  if (env.CONSTELLA_OPENCODE_HOME) return env.CONSTELLA_OPENCODE_HOME;
  const xdg = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'opencode');
}

/**
 * Parse JSON or JSONC (line `//`, block `/* *\/`, and trailing commas outside string literals).
 * Throws SyntaxError on invalid input.
 */
export function parseJsonc(raw) {
  // Pieces of the text outside string literals (comments already removed) and the literals themselves,
  // kept apart so the trailing-comma cleanup never touches what is inside a string.
  const parts = [];
  let out = '';
  let inString = false;
  let escape = false;
  let i = 0;
  const text = String(raw || '');
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') {
        inString = false;
        parts.push(out);
        out = '';
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      parts.push(dropTrailingCommas(out));
      out = ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      if (i === text.length) throw new SyntaxError('Unterminated block comment');
      // A comment separates tokens like whitespace; deleting it can make invalid JSON valid.
      out += ' ';
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  // What is left is code after the last string, or a string that never closed (JSON.parse rejects it).
  parts.push(inString ? out : dropTrailingCommas(out));
  return JSON.parse(parts.join(''));
}

/** Remove a comma that is followed only by white space and a closing `}` or `]`. For text outside strings. */
function dropTrailingCommas(code) {
  return code.replace(/,(\s*[}\]])/g, '$1');
}

/** Format a local plugin folder path as a `file://` URL for OpenCode v2 `plugins[].package`. */
function toOpenCodePluginPackage(pluginSource) {
  const raw = String(pluginSource || '').trim();
  if (!raw) return raw;
  if (raw.startsWith('file://') || raw.startsWith('http://') || raw.startsWith('https://')) return raw;
  if (path.isAbsolute(raw) || raw.startsWith('./') || raw.startsWith('../')) {
    return pathToFileURL(path.resolve(raw)).href;
  }
  return raw;
}

function isConstellaPluginSpec(value) {
  const s = String(value || '');
  return (
    s === OPENCODE_PLUGIN_ID ||
    s === '@constella/opencode-plugin' ||
    s.includes('constella-plugin') ||
    s.includes('opencode-plugin')
  );
}

/** Return a copy of OpenCode's config object with `constella-memory` registered once under `plugins`. */
export function withOpenCodePlugin(config, pluginSource) {
  const base = config && typeof config === 'object' && !Array.isArray(config) ? { ...config } : {};
  const existing = Array.isArray(base.plugins) ? base.plugins : [];
  let prevOptions = null;
  const kept = [];
  for (const entry of existing) {
    if (typeof entry === 'string') {
      if (isConstellaPluginSpec(entry)) continue;
      kept.push(entry);
      continue;
    }
    if (entry && typeof entry === 'object') {
      const isOldShape = entry.id === OPENCODE_PLUGIN_ID || isConstellaPluginSpec(entry.source);
      const isNewShape = isConstellaPluginSpec(entry.package);
      if (isOldShape || isNewShape) {
        if (entry.options && typeof entry.options === 'object' && !Array.isArray(entry.options)) {
          prevOptions = { ...entry.options };
        }
        continue;
      }
    }
    kept.push(entry);
  }
  const options = { recallMode: 'hybrid', ...(prevOptions || {}) };
  kept.push({ package: toOpenCodePluginPackage(pluginSource), options });
  base.plugins = kept;
  return base;
}

/** Copy the self-contained `opencode/` plugin files into `~/.constella/opencode-plugin` (stable across npx runs). */
function installOpenCodeFiles(env) {
  const srcDir = path.join(REPO_ROOT, 'opencode');
  const destDir = path.join(homeDir(env), 'opencode-plugin');
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const name of OPENCODE_PLUGIN_FILES) {
    const src = path.join(srcDir, name);
    if (!fs.existsSync(src)) continue;
    const content = fs.readFileSync(src, 'utf8');
    writeFileAtomic(path.join(destDir, name), content, 0o644);
  }
  return destDir;
}

/**
 * Install the Constella OpenCode v2 plugin when OpenCode is installed on this computer.
 * Writes NO secrets into `opencode.json` — the plugin reads `~/.constella/credentials.json` directly.
 */
export async function setUpOpenCode({ env = process.env, source } = {}) {
  const explicitDir = Boolean(env.CONSTELLA_OPENCODE_HOME && fs.existsSync(env.CONSTELLA_OPENCODE_HOME));
  if (!explicitDir && !(await found('opencode', env))) return { state: 'skip', text: 'not found on this computer' };

  const dir = openCodeHome(env);
  fs.mkdirSync(dir, { recursive: true });
  const jsoncPath = path.join(dir, 'opencode.jsonc');
  const jsonPath = path.join(dir, 'opencode.json');
  const file = fs.existsSync(jsoncPath) ? jsoncPath : jsonPath;

  let config = {};
  if (fs.existsSync(file)) {
    try {
      config = parseJsonc(fs.readFileSync(file, 'utf8'));
    } catch {
      return { state: 'FAIL', text: `${file} is not valid JSON/JSONC, so it was left alone; fix it and run setup again` };
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return { state: 'FAIL', text: `${file} is not a JSON object, so it was left alone` };
    }
  }

  let pluginSource = env.CONSTELLA_OPENCODE_SOURCE || (source && source !== MARKETPLACE_SOURCE ? source : '');
  if (!pluginSource) {
    try {
      pluginSource = installOpenCodeFiles(env);
    } catch (err) {
      return { state: 'FAIL', text: `could not copy OpenCode plugin files (${String((err && err.message) || err)})` };
    }
  }

  const updated = withOpenCodePlugin(config, pluginSource);
  // Nothing to change (setup was run before): do not rewrite the file. A rewrite is plain JSON, so it
  // would drop the person's comments and formatting for no gain.
  if (JSON.stringify(updated) === JSON.stringify(config)) {
    return { state: 'ok', text: `plugin already registered in ${file} (reads your saved key from ~/.constella/credentials.json)`, short: 'plugin installed' };
  }
  try {
    writeFileAtomic(file, `${JSON.stringify(updated, null, 2)}\n`, modeOf(file, 0o600));
  } catch (err) {
    return { state: 'FAIL', text: `${file} could not be written (${String((err && err.message) || err)})` };
  }
  return { state: 'ok', text: `plugin registered in ${file} (reads your saved key from ~/.constella/credentials.json)`, short: 'plugin installed' };
}

// ------------------------------------------------------------------------------- Superagent Code Map MCP

const CODE_MAP_TABLE = /^\s*\[\s*mcp_servers\s*\.\s*(constella-code-map|"constella-code-map")\s*(\.[^\]]*)?\]\s*(#.*)?$/;
const CODE_MAP_NOTE = '# Added by `constella setup` (Superagent local Code Map MCP).';

/**
 * Copy the self-contained local Code Map MCP server (`constella-graph-mcp.mjs` + `lib/code-map.mjs`)
 * into `~/.constella/code-map-mcp/` so the registered path stays stable across npx cache cleanups.
 */
export function installCodeMapMcpFiles(env = process.env) {
  const destDir = path.join(homeDir(env), 'code-map-mcp');
  const destLib = path.join(destDir, 'lib');
  fs.mkdirSync(destLib, { recursive: true, mode: 0o700 });
  const srcServer = path.join(REPO_ROOT, 'scripts', 'constella-graph-mcp.mjs');
  const srcLib = path.join(REPO_ROOT, 'scripts', 'lib', 'code-map.mjs');
  const destServer = path.join(destDir, 'constella-graph-mcp.mjs');
  writeFileAtomic(destServer, fs.readFileSync(srcServer, 'utf8'), 0o755);
  writeFileAtomic(path.join(destLib, 'code-map.mjs'), fs.readFileSync(srcLib, 'utf8'), 0o644);
  return destServer;
}

/**
 * Return `text` (a Codex config.toml) with `[mcp_servers.constella-code-map]` set to `scriptPath`.
 * Any older table of that name is replaced cleanly; every other line is preserved verbatim.
 */
export function withCodexCodeMapServer(text, scriptPath) {
  const kept = [];
  let skipping = false;
  for (const line of String(text || '').split('\n')) {
    if (TABLE_LINE.test(line)) skipping = CODE_MAP_TABLE.test(line);
    if (skipping) continue;
    kept.push(line);
  }
  const body = kept.filter((line) => line.trim() !== CODE_MAP_NOTE).join('\n').trimEnd();
  const block = `[mcp_servers.constella-code-map]\ncommand = "node"\nargs = [${JSON.stringify(scriptPath)}]`;
  return `${body ? `${body}\n\n` : ''}${CODE_MAP_NOTE}\n${block}\n`;
}

/**
 * Register the local `constella-code-map` stdio MCP server in installed AI tools.
 * Strictly a no-op (`state: 'skip'`, zero files touched) when Superagent is NOT installed.
 */
export async function setUpCodeMapMcp({ env = process.env, only = null } = {}) {
  if (!hasSuperagent(env)) {
    return { state: 'skip', text: 'Superagent not installed' };
  }

  let scriptPath;
  try {
    scriptPath = installCodeMapMcpFiles(env);
  } catch (err) {
    return { state: 'FAIL', text: `could not install local Code Map MCP files (${String((err && err.message) || err)})` };
  }

  const registered = [];

  // 1. Cursor (~/.cursor/mcp.json)
  if (!only || only.has('cursor')) {
    const dir = env.CONSTELLA_CURSOR_HOME || path.join(os.homedir(), '.cursor');
    if (fs.existsSync(dir)) {
      const file = path.join(dir, 'mcp.json');
      try {
        const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
        if (config && typeof config === 'object' && !Array.isArray(config)) {
          const servers = config.mcpServers && typeof config.mcpServers === 'object' ? config.mcpServers : {};
          servers['constella-code-map'] = { command: 'node', args: [scriptPath] };
          config.mcpServers = servers;
          writeFileAtomic(file, `${JSON.stringify(config, null, 2)}\n`, modeOf(file, 0o600));
          registered.push('cursor');
        }
      } catch {
        // leave unreadable Cursor config untouched
      }
    }
  }

  // 2. Codex (~/.codex/config.toml)
  if (!only || only.has('codex')) {
    const dir = codexHome(env);
    if (fs.existsSync(dir) || (await found('codex', env))) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'config.toml');
        const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        writeFileAtomic(file, withCodexCodeMapServer(before, scriptPath), modeOf(file, 0o600));
        registered.push('codex');
      } catch {
        // leave Codex config untouched if unwritable
      }
    }
  }

  // 3. Claude Code (`claude mcp add -s user constella-code-map -- node <scriptPath>`)
  if ((!only || only.has('claude')) && (await found('claude', env))) {
    const existing = await run('claude', ['mcp', 'get', 'constella-code-map'], { env, timeoutMs: 30000 });
    if (existing.code === 0 && existing.out.includes(scriptPath)) {
      registered.push('claude');
    } else {
      if (existing.code === 0) {
        await run('claude', ['mcp', 'remove', 'constella-code-map', '-s', 'user'], { env, timeoutMs: 30000 });
      }
      const added = await run('claude', ['mcp', 'add', '-s', 'user', 'constella-code-map', '--', 'node', scriptPath], {
        env,
        timeoutMs: 30000,
      });
      if (added.code === 0) registered.push('claude');
    }
  }

  if (!registered.length) {
    return { state: 'skip', text: 'no supported AI tool found for local Code Map MCP' };
  }
  return {
    state: 'ok',
    text: `local Code Map MCP registered for ${registered.join(', ')} (${scriptPath})`,
    short: `code-map MCP (${registered.join(', ')})`,
  };
}
