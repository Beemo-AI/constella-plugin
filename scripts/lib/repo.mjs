// Which git repo and branch a folder is in, and where a file sits inside it.
// Every function here is safe: on any problem it returns an empty value, never throws.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Run one git command in `cwd`. Returns its trimmed stdout, or '' on any error or timeout. */
function git(cwd, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile(
        'git',
        ['-C', cwd, ...args],
        {
          timeout: timeoutMs,
          windowsHide: true,
          encoding: 'utf8',
          // Never let git prompt for anything, and never take repo locks.
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
        },
        (err, stdout) => resolve(err ? '' : String(stdout || '').trim()),
      );
    } catch {
      resolve('');
    }
  });
}

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const WINDOWS_DRIVE = /^[a-z]:[\\/]/i;
const VALID_REPO_RE = /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)+$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const MAX_REL_PATH_CHARS = 500;
const SENSITIVE_DIR_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker']);
const SENSITIVE_FILE_NAMES = new Set([
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.pgpass',
  '.dockercfg',
  '.htpasswd',
  'htpasswd',
  '.git-credentials',
  '.envrc',
  'credentials.json',
  'service-account.json',
  'service_account.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'secrets.toml',
  'master.key',
  'new_keys',
]);
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx|tfvars)$/i;
const SENSITIVE_SUFFIX_RE = /\.tfvars\.json$/i;
const SENSITIVE_JSON_RE = /(?:^|[-_.])(?:service[-_]?account|firebase[-_]?admin)[-_.\w]*\.json$/i;
const SAFE_ENV_TEMPLATE_RE = /^(?:\.env\.(?:example|sample|template|dist)|(?:example|sample|template|dist)\.env)$/i;

/** True when `value` is a canonical `owner/name` (or multi-segment) repo slug accepted by the backend. */
export function isValidRepoSlug(value) {
  return typeof value === 'string' && VALID_REPO_RE.test(value);
}

/**
 * Normalize one repo-relative file or folder path (forward slashes, no leading `./` or trailing `/`).
 * Returns null on absolute paths, Windows drives/UNC, URL schemes, control chars, any `.git` segment, traversal, or >500 chars.
 */
export function normalizeSafeRelPath(raw) {
  if (typeof raw !== 'string') return null;
  let val = raw.trim();
  if (!val || CONTROL_CHARS_RE.test(val)) return null;
  if (SCHEME.test(val) || WINDOWS_DRIVE.test(val) || val.startsWith('/') || val.startsWith('\\')) return null;
  val = val.replace(/\\/g, '/').replace(/\/+/g, '/');
  while (val.startsWith('./')) val = val.slice(2);
  val = val.replace(/\/+$/, '');
  if (!val || val === '.') return null;
  const segments = val.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.toLowerCase() === '.git')) return null;
  if (val.length > MAX_REL_PATH_CHARS) return null;
  return val;
}

/** True when a repo-relative path names a credential, private key, or secret config file. */
export function isSensitiveRelPath(relPath) {
  const norm = normalizeSafeRelPath(relPath);
  if (!norm) return true;
  const segments = norm.split('/').map((s) => s.toLowerCase());
  for (const seg of segments) {
    if (SENSITIVE_DIR_SEGMENTS.has(seg)) return true;
  }
  const base = segments[segments.length - 1];
  if (
    (base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) &&
    !SAFE_ENV_TEMPLATE_RE.test(base)
  ) {
    return true;
  }
  if (SENSITIVE_FILE_NAMES.has(base)) return true;
  if (SENSITIVE_EXT_RE.test(base) || SENSITIVE_SUFFIX_RE.test(base) || SENSITIVE_JSON_RE.test(base)) return true;
  return false;
}

/**
 * Turn a git remote (or an `owner/name`, or a folder name) into a short lowercase repo name.
 *   https://github.com/Acme/Widget.git      -> acme/widget
 *   git@github.com:Acme/Widget.git          -> acme/widget
 *   ssh://git@github.com:22/Acme/Widget.git -> acme/widget
 *   https://user:token@host/Acme/Widget     -> acme/widget   (any login in the URL is dropped)
 *   /srv/git/widget.git or file:///x/widget -> widget        (a local path keeps only its folder name)
 *   Widget                                  -> widget
 * Empty in, empty out. It matches what the server stores, so a repo name never differs between tools.
 */
export function normalizeRepo(value) {
  let s = String(value ?? '').trim();
  if (!s) return '';
  let localPath = false;
  if (SCHEME.test(s)) {
    let pathname = '';
    try {
      const url = new URL(s);
      pathname = url.pathname;
      localPath = url.protocol === 'file:';
    } catch {
      pathname = s.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
    }
    s = pathname;
  } else if (WINDOWS_DRIVE.test(s) || s.startsWith('/') || s.startsWith('.') || s.startsWith('~')) {
    localPath = true;
  } else {
    // scp-like form: [user@]host:owner/name
    const scp = s.match(/^(?:[^@\s/]+@)?[^:\s/]+:(?!\/\/)(.+)$/);
    if (scp) s = scp[1];
  }
  s = s.replace(/\\/g, '/').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (localPath) s = s.split('/').filter(Boolean).pop() || '';
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep as is */
  }
  return s.toLowerCase();
}

/**
 * Find the repo for a folder.
 * Returns { top, repo, branch }:
 *   top    the git top-level folder ('' when not in git)
 *   repo   normalized `origin` remote; else the top-level folder name; else the folder name of `cwd`
 *   branch the current branch ('' when unknown, 'HEAD' when detached)
 * Runs three quick git commands at the same time; each gives up after `timeoutMs`.
 */
export async function detectRepo(cwd, timeoutMs = 800) {
  const dir = cwd || process.cwd();
  const [top, remote, revBranch] = await Promise.all([
    git(dir, ['rev-parse', '--show-toplevel'], timeoutMs),
    git(dir, ['remote', 'get-url', 'origin'], timeoutMs),
    git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], timeoutMs),
  ]);
  // A brand-new repo with no commit yet has no HEAD to parse; its branch name is still known.
  const branch = revBranch || (top ? await git(dir, ['symbolic-ref', '--short', '-q', 'HEAD'], timeoutMs) : '');
  const repo = normalizeRepo(remote) || normalizeRepo(path.basename(top || '')) || normalizeRepo(path.basename(path.resolve(dir)));
  return { top, repo, branch: top ? branch : '' };
}

/** Real path of `p`, or of its nearest folder that exists (a file being created does not exist yet). */
function realpathNearest(p) {
  let current = p;
  const tail = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      const real = fs.realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return p;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return p;
}

/**
 * The repo-relative path of `filePath` with forward slashes, e.g. "src/api/users.ts".
 * Returns null when the file is outside the repo `top`, is the top folder itself, or sits in `.git/`.
 */
export function relativeToRepo(top, filePath, cwd) {
  if (!top || !filePath || typeof filePath !== 'string') return null;
  try {
    const abs = path.resolve(cwd || top, filePath);
    const rel = path.relative(realpathNearest(top), realpathNearest(abs));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    const posix = rel.split(path.sep).join('/');
    if (posix === '.git' || posix.startsWith('.git/')) return null;
    return posix;
  } catch {
    return null;
  }
}

/** The folder of a repo-relative path: "src/api/users.ts" -> "src/api", "README.md" -> ".". */
export function folderOf(relPath) {
  const dir = path.posix.dirname(relPath);
  return dir || '.';
}

/** The nearest folder of `p` that exists (a file being created may sit in a folder that does not exist yet). */
export function nearestDir(p) {
  let current = p;
  for (let i = 0; i < 64; i += 1) {
    try {
      if (fs.statSync(current).isDirectory()) return current;
    } catch {
      /* keep climbing */
    }
    const parent = path.dirname(current);
    if (parent === current) return '';
    current = parent;
  }
  return '';
}

/** True when a nested git repo or worktree (`.git` dir or file) sits between `top` and `relPosix`. */
function hasNestedGitBoundary(top, relPosix) {
  if (!top || !relPosix) return false;
  const parts = relPosix.split('/');
  let cursor = top;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = path.join(cursor, parts[i]);
    try {
      if (fs.existsSync(path.join(cursor, '.git'))) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

/** True when a path sits under an embedded worktree prefix (e.g. a deleted `.claude/worktrees/<name>/...`). */
function isEmbeddedWorktreePath(relPosix) {
  const low = String(relPosix || '').toLowerCase();
  return low === '.claude/worktrees' || low.startsWith('.claude/worktrees/');
}

/**
 * Group verified files by the git repo each one lives inside.
 * Relative file paths are resolved only when `cwd` is provided; absolute paths outside git repos,
 * traversal escaping a repo, nested-repo boundary crossings, deleted embedded worktrees, and `.git/` paths
 * are never misattributed to an enclosing repo. Never manufactures paths from a working directory.
 * Returns [{ top, detected, rels }].
 */
export async function filesByRepo(files, cwd, { limit = 10 } = {}) {
  const baseCwd = typeof cwd === 'string' && cwd.trim() ? cwd : '';
  const home = baseCwd ? await detectRepo(baseCwd, 500) : { top: '', repo: '', branch: '' };
  const groups = new Map();
  const list = Array.isArray(files) ? files.slice(0, Math.max(0, limit)) : [];
  const relWithoutNested = (candidateTop, file) => {
    if (!candidateTop) return null;
    const rel = relativeToRepo(candidateTop, file, baseCwd);
    if (!rel || hasNestedGitBoundary(candidateTop, rel) || isEmbeddedWorktreePath(rel)) return null;
    return rel;
  };
  for (const file of list) {
    if (typeof file !== 'string' || !file.trim()) continue;
    // Never guess a repo for a relative path when no verified base directory was supplied.
    if (!baseCwd && !path.isAbsolute(file)) continue;
    let top = '';
    let detected = '';
    let rel = relWithoutNested(home.top, file);
    const known = rel ? null : [...groups.values()].find((g) => relWithoutNested(g.top, file));
    if (rel) {
      top = home.top;
      detected = home.repo;
    } else if (known) {
      top = known.top;
      detected = known.detected;
      rel = relWithoutNested(known.top, file);
    } else {
      const targetAbs = baseCwd ? path.resolve(baseCwd, file) : path.resolve(file);
      const dir = nearestDir(path.dirname(targetAbs));
      const found = dir ? await detectRepo(dir, 400) : { top: '' };
      if (!found.top) continue;
      rel = relWithoutNested(found.top, file);
      if (!rel) continue;
      top = found.top;
      detected = found.repo;
    }
    const safeRel = normalizeSafeRelPath(rel);
    if (!safeRel) continue;
    if (!groups.has(top)) groups.set(top, { top, detected, rels: [] });
    const entry = groups.get(top);
    if (!entry.rels.includes(safeRel)) entry.rels.push(safeRel);
  }
  return [...groups.values()];
}

const TEAM_ID_RE = /^(?:team:)?([A-Za-z0-9._-]{2,80})$/;
const LEGACY_TEAM_ID_RE = /^t_[a-z0-9_-]+$/i;
const UUID_HEX_32_RE = /^[0-9a-f]{32}$/i;

/** Normalize a team id or `team:<id>` box string to canonical `team:<id>`, or '' when invalid. */
export function normalizeTeamBox(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const match = raw.match(TEAM_ID_RE);
  if (!match) return '';
  return `team:${match[1]}`;
}

/**
 * Build the request body for `POST /platform/v1/me/teams/invites/accept`.
 * Real team IDs are 32-char lowercase hex UUIDs (or `team:<id>` / legacy `t_...`), whereas invite
 * links carry a URL/query and invite tokens are base64url strings.
 */
export function joinAcceptBody(target, { forceTeamId = false } = {}) {
  const value = String(target ?? '').trim();
  const looksLikeTeamId =
    Boolean(forceTeamId) ||
    value.startsWith('team:') ||
    LEGACY_TEAM_ID_RE.test(value) ||
    UUID_HEX_32_RE.test(value);
  return looksLikeTeamId ? { team_id: value } : { invite: value };
}

/**
 * Read `<repoTop>/.constella.json` safely. Returns null when absent, unreadable, or lacking a valid `team`.
 * Supported fields (no secrets):
 *   { "team": "team:<id>", "repo": "acme/web", "save_to": "team:<id>" | "me" }
 */
export function readRepoConfig(repoTop) {
  if (!repoTop || typeof repoTop !== 'string') return null;
  const file = path.join(repoTop, '.constella.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const team = normalizeTeamBox(raw.team);
    if (!team) return null;
    const repo = typeof raw.repo === 'string' ? normalizeRepo(raw.repo) : '';
    let saveTo = team;
    if (typeof raw.save_to === 'string' && raw.save_to.trim()) {
      const cleaned = raw.save_to.trim().toLowerCase();
      if (cleaned === 'me' || cleaned === 'personal') saveTo = 'me';
      else {
        const box = normalizeTeamBox(raw.save_to);
        if (box) saveTo = box;
      }
    }
    const teamName = typeof raw.team_name === 'string' ? raw.team_name.trim().slice(0, 80) : '';
    return { team, repo, saveTo, teamName, file };
  } catch {
    return null;
  }
}

/** Write `<repoTop>/.constella.json` atomically. Returns the written file path, or '' on failure. */
export function writeRepoConfig(repoTop, { team, repo = '', saveTo = '' } = {}) {
  const box = normalizeTeamBox(team);
  if (!repoTop || !box) return '';
  const file = path.join(repoTop, '.constella.json');
  const payload = { team: box };
  const normRepo = normalizeRepo(repo);
  if (normRepo) payload.repo = normRepo;
  if (saveTo && saveTo.trim().toLowerCase() === 'me') payload.save_to = 'me';
  else if (saveTo) {
    const saveBox = normalizeTeamBox(saveTo);
    if (saveBox && saveBox !== box) payload.save_to = saveBox;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}
