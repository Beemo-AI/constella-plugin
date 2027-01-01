#!/usr/bin/env node
// A tiny Constella memory command for shells and cloud agents (no npm packages, Node 18+).
// It needs one secret, a Constella key (CONSTELLA_API_KEY, or the one `constella setup` saved on this
// computer), and talks HTTPS to the Constella API. It prints JSON.
//
//   constella setup   [--wait s] [--no-open] [--email a@b.c] [--only claude,codex,cursor] [--file path] [--plain]
//                                                     sign in once in the browser, then set memory up in every AI tool here
//                                                     (guided screens at a keyboard; plain lines for agents, CI and --plain)
//   constella import  <file> [file...]                put text files in your Library and read them into coding memories
//   constella logout                                  forget the key saved on this computer
//   constella where                                   repo, branch and the ready-made handoff id (no key needed)
//   constella doctor                                  setup check: one ok / FAIL / skip line each for node, repo, key, api
//   constella recall  [--repo r] [--query q] [--files a,b] [--limit n]
//   constella recall  --book "Security review" [--query q]
//   constella add     --text "..." [--kind k] [--id i] [--repo r] [--path p] [--replaces id] [--to me] [--title t]
//   constella forget  --id <id> [--to me|team:<id>] [--because "..."]
//   constella handoff --text "..." [--repo r] [--branch b] [--replaces id] [--to me]
//   common: [--client name]  (default "agents"; sent as X-Constella-Client)
//
// With no --repo, the repo is read from git in the current folder (origin remote, else folder name).
// Exit codes: 0 ok, 1 the call failed (or a doctor check failed), 2 wrong usage or no key, 3 setup is still
// waiting for the browser sign-in (run it again). The key is never printed.

import { implicitRepo } from '../opencode/relevance.mjs';
import { conflictCall } from '../opencode/conflicts.mjs';
import { fileURLToPath } from 'node:url';

import { apiCredentials, callCodeMap, callMeTeams, callTool, resolveRepoScope, saveTo } from './lib/api.mjs';
import {
  extractL1Metadata,
  hasSuperagent,
  pullLocalNodes,
  queryGraphNeighbors,
  readOverview,
  traceValue,
} from './lib/code-map.mjs';
import { sessionHandoffId } from './lib/format.mjs';
import { detectRepo, joinAcceptBody, normalizeRepo, normalizeTeamBox, readRepoConfig, writeRepoConfig } from './lib/repo.mjs';
import { canGuide, nodePathNote, runImport, runLogout, runSetup } from './lib/setup.mjs';
import { runSignIn } from './lib/signin.mjs';
import { clearTeamAccessDenied, normalizeSessionId } from './lib/state.mjs';

process.emitWarning = () => {};

const USAGE = `Constella memory from the command line.

  constella setup   (sign in once in your browser, then set memory up in Claude Code, Codex, Cursor and
                    OpenCode on this computer; safe to run again. At a keyboard it asks a few questions;
                    for AI agents, CI or with --plain it prints plain lines. Options: --wait <seconds>
                    --no-open --email <address> --only claude,codex,cursor,opencode --join <link|token>
                    --file <path> (also bring that file in) --plain)
  constella import  <file> [file...]  (.md, .mdx or .txt files, or comma-separated: they go to your Constella
                    Library and are read into memories your coding agents can recall.)
  constella logout  (forget the key saved on this computer)
  constella where   (prints this folder's repo, branch, handoff id and .constella.json binding; needs no key)
  constella doctor  (checks the setup: node, repo, key, api; plain lines, not JSON; exit 1 if one fails)
  constella recall  [--repo owner/name | --context-repos org/api,org/web] [--query "..."] [--files a.ts,b.ts] [--session-id sid] [--scope me|me+team:<id>|all] [--limit 8]
  constella recall  --book "Security review" [--query "..."] [--limit 100]
  constella read    --id <entry_id|handoff_ref> [--scope all|me|team:<id>]
  constella conflicts --scope me|team:<id> [--conflict-id <id>] (omit the id only if asked to list conflicts)
  constella resolve --scope me|team:<id> --conflict-id <id> --resolution keep_held|adopt_competing
                    --choice-token <token> --confirm (only after the user picks one of the options)
  constella add     --text "..." [--kind rule|decision|preference|lesson|fact|todo|question] [--id slug]
                    [--repo owner/name] [--path src/x.ts] [--replaces <id>] [--to me|team:<id>] [--title "..."]
  constella forget  --id <id> [--to me|team:<id>] [--because "..."]
  constella handoff --text "Goal: ... Done: ... Next: ... Open questions: ... Branch and key files: ..."
                    [--repo owner/name] [--branch name] [--session-id sid] [--id <id>] [--replaces <id>] [--to me]
  constella generate-memory  [--repo owner/name ...]  (personal snapshot from the current session only)
  constella share-memory     --id EPISODE_UUID --team TEAM_ID [--revoke]
  constella team    list
                    create --name "<Team Name>"
                    invite <email> [--team <id>] [--team-name "<Team Name>"] [--write-config]
                    join <invite-link|token|team-id>
                    cancel <team-id> <email>
                    link --team <team-id> [--repo owner/name] [--save-to me|team:<id>]

Options for all: --client <name> (default "agents"), --help.
Ids may only use letters, digits and . _ : @ - (at most 128 characters).
Needs a key: run "constella setup" once, or set CONSTELLA_API_KEY (Constella app: Settings > Developer).
For another server, unset CONSTELLA_API_KEY, set CONSTELLA_API_URL and run "constella setup" to sign in there.
`;

const FLAGS = new Set([
  'repo', 'branch', 'query', 'files', 'limit', 'text', 'kind', 'id', 'path', 'replaces', 'to', 'title', 'because',
  'client', 'wait', 'email', 'only', 'no-open', 'join', 'scope', 'team', 'team-name', 'name', 'save-to',
  'write-config', 'file', 'plain', 'context-repos', 'session-id', 'book',
  'conflict-id', 'choice-token', 'resolution', 'confirm',
]);
const SWITCHES = new Set(['no-open', 'write-config', 'plain', 'confirm']); // flags that take no value

/** Split argv into a command, optional positional args (for `team`), and --flag values. */
function parseArgs(argv) {
  const out = { command: '', positionals: [], flags: {}, help: false, error: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = arg.slice(2, eq > 0 ? eq : undefined);
      if (!FLAGS.has(name)) {
        out.error = `unknown option --${name}`;
        return out;
      }
      if (SWITCHES.has(name)) {
        if (name === 'confirm' && eq > 0) {
          out.error = 'Use --confirm only after the user picks one of the options.';
          return out;
        }
        out.flags[name] = true;
      } else if (eq > 0) {
        out.flags[name] = arg.slice(eq + 1);
      } else if (i + 1 < argv.length) {
        out.flags[name] = argv[(i += 1)];
      } else {
        out.error = `--${name} needs a value`;
        return out;
      }
    } else if (!out.command) {
      out.command = arg;
    } else if (out.command === 'team' || out.command === 'import' || out.command === 'map') {
      out.positionals.push(arg);
    } else {
      out.error = `unexpected argument "${arg}"`;
      return out;
    }
  }
  return out;
}

/** "a.ts, b.ts" -> ["a.ts", "b.ts"]. */
function list(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The repo to use (--repo, else .constella.json repo, else git repo), branch, per-session handoff id, and team config. */
async function repoInfo(flags, env = process.env) {
  const found = await detectRepo(process.cwd(), 2000);
  const config = readRepoConfig(found.top);
  const repo = flags.repo ? normalizeRepo(flags.repo) : (config && config.repo) || (found.top ? found.repo : '');
  const branch = flags.branch || found.branch || '';
  const sessionId = normalizeSessionId(flags['session-id'] || env.CONSTELLA_SESSION_ID || '');
  const host = flags.client || 'agents';
  const out = {
    repo,
    branch,
    handoff_id: sessionHandoffId({ host, sessionId }),
    ...(sessionId ? { session_id: sessionId } : {}),
  };
  if (config) {
    out.team = config.team;
    out.save_to = config.saveTo;
  }
  return { ...out, _top: found.top, _config: config, _sessionId: sessionId };
}

/**
 * Turn a parsed command into the tool name and arguments to send.
 * Returns { name, args } or { error }.
 */
async function buildCall(parsed, env = process.env) {
  const { command, flags } = parsed;
  if (command === 'conflicts' || command === 'resolve') {
    return conflictCall(command, {
      scope: flags.scope,
      conflict_id: flags['conflict-id'],
      resolution: flags.resolution,
      choice_token: flags['choice-token'],
      confirm: flags.confirm,
    });
  }
  if (command === 'recall' && 'book' in flags) {
    const book = String(flags.book || '').trim();
    if (!book) return { error: '--book needs the name of a book' };
    // A book is picked by name, wherever the session runs, so no repo or team goes along.
    const args = { book };
    if (flags.query) args.query = flags.query;
    if (flags.limit) args.limit = Math.max(1, Math.min(100, Number(flags.limit) || 100));
    if (flags.scope) args.scope = flags.scope;
    return { name: 'memory_recall', args };
  }
  if (command === 'recall') {
    const info = await repoInfo(flags, env);
    const resolved = resolveRepoScope({ env, repoConfig: info._config, detectedRepo: info.repo });
    const args = {};
    if ('context-repos' in flags) {
      if (flags.repo || flags.files) return { error: '--context-repos cannot be combined with --repo or --files' };
      const targets = [...new Set(list(flags['context-repos']).map(normalizeRepo))];
      if (!targets.length || targets.some(r => !implicitRepo(r).context_repos)) return { error: 'Use owner/name for each task repository' };
      args.context_repos = targets;
      // A different project's search must never inherit the starting checkout's team.
      if (targets.some(r => r !== info.repo)) args.scope = 'me';
    } else if (info.repo && (flags.repo || flags.files)) args.repo = info.repo;
    else Object.assign(args, implicitRepo(info.repo));
    if (!flags.query) args.mode = 'start';
    if (flags.query) args.query = flags.query;
    if (flags.files) args.files = list(flags.files);
    if (flags.limit) args.limit = Math.max(1, Math.min(50, Number(flags.limit) || 8));
    if (!flags.query && info._sessionId) args.session_id = info._sessionId;
    if (flags.scope) args.scope = flags.scope;
    else if (info._config && !args.scope) args.scope = resolved.recallScope;
    return { name: 'memory_recall', args };
  }
  if (command === 'read') {
    const id = String(flags.id || '').trim();
    if (!id) return { error: '--id is required' };
    const args = { entry_id: id };
    if (flags.scope) args.scope = flags.scope;
    return { name: 'memory_read', args };
  }
  if (command === 'add' || command === 'handoff') {
    if (!flags.text || !flags.text.trim()) return { error: '--text is required' };
    const info = await repoInfo(flags, env);
    const resolved = resolveRepoScope({ env, repoConfig: info._config, detectedRepo: info.repo });
    const defaultTo = command === 'handoff' ? saveTo(env) : (info._config ? resolved.saveTo : saveTo(env));
    const to = flags.to || defaultTo;
    const args = { text: flags.text, to };
    if (command === 'handoff') {
      if (!info.repo) return { error: 'no repo found here; pass --repo owner/name' };
      args.kind = 'handoff';
      args.id = flags.id || info.handoff_id;
      if (info._sessionId) args.session_id = info._sessionId;
      args.places = [{ repo: info.repo }];
    } else {
      if (flags.kind) args.kind = flags.kind;
      if (flags.id) args.id = flags.id;
      if (flags.title) args.title = flags.title;
      if (info._sessionId) args.session_id = info._sessionId;
      if (info.repo) args.places = [flags.path ? { repo: info.repo, path: flags.path } : { repo: info.repo }];
      else if (flags.path) return { error: '--path needs a repo; pass --repo owner/name' };
    }
    if (flags.replaces) args.replaces = flags.replaces;
    return { name: 'memory_add', args };
  }
  if (command === 'forget') {
    const id = String(flags.id || '').trim();
    if (!id) return { error: '--id is required' };
    const args = { id, to: flags.to || saveTo(env) };
    if (flags.because) args.because = flags.because;
    return { name: 'memory_forget', args };
  }
  return { error: command ? `unknown command "${command}"` : 'no command given' };
}

/** Handle `constella team <list|create|invite|join|cancel|link>`. */
async function runTeam(parsed, env = process.env) {
  const [sub = '', ...rest] = parsed.positionals;
  const flags = parsed.flags;

  if (sub === 'link') {
    const teamBox = normalizeTeamBox(flags.team || rest[0] || '');
    if (!teamBox) {
      print({ ok: false, error: 'pass --team team:<id> (run "constella team list" to see your teams)' });
      return 2;
    }
    const found = await detectRepo(process.cwd(), 2000);
    if (!found.top) {
      print({ ok: false, error: 'this folder is not inside a git repo' });
      return 2;
    }
    const repo = flags.repo ? normalizeRepo(flags.repo) : found.repo;
    const file = writeRepoConfig(found.top, { team: teamBox, repo, saveTo: flags['save-to'] || '' });
    print({ ok: true, file, config: readRepoConfig(found.top) });
    return 0;
  }

  const { key, base } = apiCredentials(env);
  if (!key) {
    print({ ok: false, error: 'No key found. Run "constella setup", or set CONSTELLA_API_KEY (Constella app: Settings > Developer).' });
    return 2;
  }
  const client = flags.client || 'agents';

  if (sub === 'list') {
    const res = await callMeTeams({ base, key, client, method: 'GET' });
    if (res.ok) {
      for (const team of Array.isArray(res.data?.teams) ? res.data.teams : []) {
        if (team && team.box_id) clearTeamAccessDenied(env, team.box_id);
      }
      print(res.data);
      return 0;
    }
    print({ ok: false, status: res.status, code: res.code, error: res.message || res.error || 'request failed' });
    return 1;
  }

  if (sub === 'create') {
    const name = String(flags.name || flags['team-name'] || rest[0] || '').trim();
    if (!name) {
      print({ ok: false, error: '--name "<Team Name>" is required' });
      return 2;
    }
    const res = await callMeTeams({ base, key, client, method: 'POST', body: { name } });
    if (res.ok) {
      print(res.data);
      return 0;
    }
    print({ ok: false, status: res.status, code: res.code, error: res.message || res.error || 'request failed' });
    return 1;
  }

  if (sub === 'invite') {
    const email = String(flags.email || rest[0] || '').trim();
    if (!email) {
      print({ ok: false, error: 'email is required: constella team invite <email> [--team <id>] [--team-name "<name>"]' });
      return 2;
    }
    const body = { email };
    if (flags.team) body.team_id = flags.team;
    if (flags['team-name'] || flags.name) body.team_name = flags['team-name'] || flags.name;
    const res = await callMeTeams({ base, key, client, method: 'POST', path: '/invites', body });
    if (!res.ok) {
      print({ ok: false, status: res.status, code: res.code, detail: res.detail, error: res.message || res.error || 'request failed' });
      return 1;
    }
    const out = { ...res.data };
    if (flags['write-config'] && out.box_id) {
      const found = await detectRepo(process.cwd(), 2000);
      if (found.top) {
        const repo = flags.repo ? normalizeRepo(flags.repo) : found.repo;
        out.wrote_config = writeRepoConfig(found.top, { team: out.box_id, repo });
      }
    }
    print(out);
    return 0;
  }

  if (sub === 'join') {
    const target = String(flags.join || flags.team || rest[0] || '').trim();
    if (!target) {
      print({ ok: false, error: 'invite link, token, or team id is required: constella team join <link|token|team-id>' });
      return 2;
    }
    const body = joinAcceptBody(target, { forceTeamId: Boolean(flags.team) });
    const res = await callMeTeams({ base, key, client, method: 'POST', path: '/invites/accept', body });
    if (res.ok) {
      clearTeamAccessDenied(env, res.data?.box_id || '');
      print(res.data);
      return 0;
    }
    print({ ok: false, status: res.status, code: res.code, detail: res.detail, error: res.message || res.error || 'request failed' });
    return 1;
  }

  if (sub === 'cancel') {
    const teamId = String(flags.team || rest[0] || '').trim();
    const email = String(flags.email || rest[1] || '').trim();
    if (!teamId || !email) {
      print({ ok: false, error: 'usage: constella team cancel <team-id> <email>' });
      return 2;
    }
    const res = await callMeTeams({
      base,
      key,
      client,
      method: 'POST',
      path: `/${encodeURIComponent(teamId)}/invites/cancel`,
      body: { email },
    });
    if (res.ok) {
      print(res.data);
      return 0;
    }
    print({ ok: false, status: res.status, code: res.code, error: res.message || res.error || 'request failed' });
    return 1;
  }

  print({ ok: false, error: sub ? `unknown team subcommand "${sub}"` : 'usage: constella team <list|create|invite|join|cancel|link>' });
  return 2;
}

/**
 * The setup check: one line per check, "ok", "FAIL" or "skip", then what was found and how to fix it.
 * It makes one small recall to prove the key works. The key itself is never printed.
 * Returns the exit code: 0 when nothing failed, 1 otherwise.
 */
async function doctor(flags, env = process.env) {
  const lines = [];
  const say = (state, name, text) => lines.push(`${state.padEnd(5)} ${name.padEnd(5)} ${text}`);

  const major = Number(process.versions.node.split('.')[0]);
  const pathNote = nodePathNote(env);
  say(major >= 18 ? 'ok' : 'FAIL', 'node', major >= 18 ? `v${process.versions.node}${pathNote ? ` (${pathNote})` : ''}` : `v${process.versions.node} is too old; Node 18 or newer is needed`);

  const found = await detectRepo(process.cwd(), 2000);
  const repo = flags.repo ? normalizeRepo(flags.repo) : found.top ? found.repo : '';
  if (repo) say('ok', 'repo', `${repo}${found.branch ? ` (branch ${found.branch})` : ''}`);
  else say('FAIL', 'repo', 'this folder is not inside a git repo; run this inside your project, or pass --repo owner/name');

  const { key, base } = apiCredentials(env);
  if (!key) {
    say('FAIL', 'key', 'no key found here; run "constella setup" (it signs you in once in the browser), or set CONSTELLA_API_KEY');
    say('skip', 'api', `${base} was not called, because there is no key`);
  } else {
    say('ok', 'key', 'a key was found (not shown)');
    const args = { limit: 1 };
    if (repo) args.repo = repo;
    const res = await callTool({ base, key, client: flags.client || 'agents', name: 'memory_recall', args, timeoutMs: 10000 });
    if (res.ok) say('ok', 'api', `${base} answered; the key works`);
    else if (res.status === 401 || res.status === 403) say('FAIL', 'api', `${base} did not accept the key (${res.status}); make a new one in Settings > Developer`);
    else if (res.status) say('FAIL', 'api', `${base} answered ${res.status}${res.message ? `: ${res.message}` : ''}`);
    else say('FAIL', 'api', `${base} could not be reached (${res.error || 'network error'}); a sandbox with no network also causes this`);
  }

  process.stdout.write(`${lines.join('\n')}\n`);
  return lines.some((line) => line.startsWith('FAIL')) ? 1 : 0;
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** `constella map <status|pull|impact|trace|sync>` — Superagent-gated local Mind Map CLI. */
async function runMap(parsed, env = process.env) {
  const sub = parsed.positionals[0] || 'status';
  if (!hasSuperagent(env)) {
    print({ ok: false, enabled: false, error: 'Code Map commands require Superagent (or CONSTELLA_CODE_MAP=1).' });
    return 1;
  }
  const found = await detectRepo(process.cwd(), 2000);
  const repoTop = found.top || process.cwd();

  if (sub === 'status') {
    print(await readOverview(repoTop, env));
    return 0;
  }
  if (sub === 'pull') {
    const q = parsed.flags.query || parsed.positionals.slice(1).join(' ');
    if (!q) {
      print({ ok: false, error: 'usage: constella map pull --query "..."' });
      return 2;
    }
    print(await pullLocalNodes(repoTop, q, Number(parsed.flags.limit || 12), env));
    return 0;
  }
  if (sub === 'impact') {
    const files = list(parsed.flags.files || parsed.positionals.slice(1).join(','));
    print(await queryGraphNeighbors(repoTop, files, env));
    return 0;
  }
  if (sub === 'trace') {
    const val = parsed.flags.query || parsed.positionals[1] || '';
    print(await traceValue(repoTop, val, env));
    return 0;
  }
  if (sub === 'sync') {
    const { key, base } = apiCredentials(env);
    if (!key) {
      print({ ok: false, error: 'No key found. Run "constella setup" first.' });
      return 2;
    }
    const meta = await extractL1Metadata(repoTop, env);
    if (!meta) {
      print({ ok: false, error: 'No local Mind Map index found for this repository.' });
      return 1;
    }
    const info = await repoInfo(parsed.flags);
    const resolved = resolveRepoScope({ env, repoConfig: info._config, detectedRepo: info.repo });
    const res = await callCodeMap({
      base,
      key,
      client: 'superagent',
      method: 'POST',
      path: '/sync',
      body: { repo: resolved.repo || meta.repo_slug, to: resolved.saveTo, ...meta },
      timeoutMs: 15000,
    });
    print(res.ok ? res.data : { ok: false, status: res.status, code: res.code, error: res.message || res.error });
    return res.ok ? 0 : 1;
  }
  print({ ok: false, error: `unknown map subcommand "${sub}" (expected: status, pull, impact, trace, sync)` });
  return 2;
}

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  if (['generate-memory', 'share-memory'].includes(command) && !argv.includes('--help')) {
    const { runSnapshot } = await import('./lib/snapshots.mjs');
    const result = await runSnapshot(command, argv);
    print(result);
    return result.ok ? 0 : 1;
  }
  const parsed = parseArgs(process.argv.slice(2));
  // Bare `constella` at a keyboard starts setup. Without one it prints the usage, as before.
  if (!parsed.command && !parsed.error && !parsed.help && canGuide({ flags: parsed.flags })) parsed.command = 'setup';
  if (parsed.help || (!parsed.command && !parsed.error)) {
    process.stdout.write(USAGE);
    return parsed.help ? 0 : 2;
  }
  if (parsed.error) {
    print({ ok: false, error: parsed.error });
    return 2;
  }
  if (parsed.command === 'where') {
    const { _top, _config, _sessionId, ...publicInfo } = await repoInfo(parsed.flags);
    print(publicInfo);
    return 0;
  }
  if (parsed.command === 'doctor') return doctor(parsed.flags);
  if (parsed.command === 'setup') return runSetup({ flags: parsed.flags, cliPath: fileURLToPath(import.meta.url) });
  if (parsed.command === 'import') {
    const files = parsed.flags.file ? [parsed.flags.file, ...parsed.positionals] : parsed.positionals;
    return runImport({ flags: parsed.flags, file: files.length > 1 ? files : files[0] || '' });
  }
  if (parsed.command === 'logout') return runLogout();
  if (parsed.command === 'team') return runTeam(parsed);
  if (parsed.command === 'map') return runMap(parsed);
  if (parsed.command === '_signin') {
    // The browser sign-in's helper process (started by setup; not for people to run).
    await runSignIn(process.env, { emailHint: parsed.flags.email || '' });
    return 0;
  }
  const { key, base } = apiCredentials();
  if (!key) {
    print({ ok: false, error: 'No key found. Run "constella setup", or set CONSTELLA_API_KEY (Constella app: Settings > Developer).' });
    return 2;
  }
  const call = await buildCall(parsed);
  if (call.error) {
    print({ ok: false, error: call.error });
    return 2;
  }
  const res = await callTool({
    base,
    key,
    client: parsed.flags.client || 'agents',
    name: call.name,
    args: call.args,
    approved: call.approved,
    timeoutMs: 30000,
  });
  if (res.ok) {
    print(res.result ?? null);
    return 0;
  }
  print({ ok: false, status: res.status, code: res.code, error: res.message || res.error || 'request failed' });
  return 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    print({ ok: false, error: 'unexpected error' });
    process.exitCode = 1;
  },
);
