// Read-path consistency checks for the Memory API: one set of writes, then every read path asked the same
// question and held to the same expected result.
//
//   writes (per trial):  A = a decision pinned to <repo>/api/
//                        B = a decision with replaces=<ref of A>
//   expected, on every read path:
//     - B comes back
//     - A does not come back as its own item (it may still show inside B's `replaces` history)
//     - B's kind is "decision" wherever the route shows a kind
//
// Each trial uses its own user (app key, /platform/v1/users/<uid>) or, with a personal key, its own made-up repo
// and ids under /platform/v1/me. Everything a trial saves is forgotten at the end. The key is only ever sent in
// the Authorization header and is never part of a result or a report.
//
// Used by test/read-paths.live.mjs (real server, needs a key) and test/read-paths.test.mjs (fake server).

// Routes, relative to the user prefix (/platform/v1/me or /platform/v1/users/<uid>). The tool route is the one
// the plugin already uses. `list` takes ?kind= and ?limit=; `search` is called as POST { query, limit }.
export const ROUTES = {
  tool: (name) => `/tools/${encodeURIComponent(name)}`,
  list: '/memories',
  search: '/search',
};

export const QUERY = 'Where do API handlers read secrets from?';
export const FILE = 'api/auth.ts';

/** The read paths, in the order they are reported. */
export const READ_PATHS = [
  'recall: repo+files+query',
  'recall: repo+files',
  'recall: query only',
  'search',
  'list',
  'list ?kind=decision',
];

/**
 * A tiny client for one user. `user` set: /platform/v1/users/<user> (app key). Unset: /platform/v1/me.
 * Every call resolves { status, body, error } and never throws.
 */
export function memoryClient({ base, key, user, client = 'read-path-check', timeoutMs = 30000 }) {
  const root = String(base || '').replace(/\/+$/, '');
  const prefix = user ? `/platform/v1/users/${encodeURIComponent(user)}` : '/platform/v1/me';

  async function request(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { authorization: `Bearer ${key}`, accept: 'application/json', 'x-constella-client': client };
      const init = { method, headers, signal: controller.signal };
      if (body !== undefined) {
        headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const response = await fetch(`${root}${prefix}${path}`, init);
      const text = await response.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        return { status: response.status, body: null, error: 'bad_json' };
      }
      return { status: response.status, body: parsed };
    } catch (err) {
      return { status: 0, body: null, error: controller.signal.aborted ? 'timeout' : String((err && err.message) || err) };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    user: user || 'me',
    tool: (name, args) => request('POST', ROUTES.tool(name), { arguments: args || {} }),
    list: (params = {}) => request('GET', `${ROUTES.list}?${new URLSearchParams(params)}`),
    search: (query) => request('POST', ROUTES.search, { query, limit: 20 }),
  };
}

/** The list of items in any read answer: result.sources (recall), items (list), results / hits (search). */
export function itemsOf(body) {
  let root = body;
  if (root && typeof root === 'object' && !Array.isArray(root) && root.result !== undefined) root = root.result;
  if (Array.isArray(root)) return root;
  if (!root || typeof root !== 'object') return [];
  for (const k of ['sources', 'items', 'results', 'hits', 'memories']) if (Array.isArray(root[k])) return root[k];
  return [];
}

/** True when the item's own title or text carries `marker` (not text nested in its `replaces` history). */
export function hasMarker(item, marker) {
  return [item && item.text, item && item.title].some((v) => typeof v === 'string' && v.includes(marker));
}

/** One trial's writes: names, markers and texts, all unique to `tag`. */
export function trialPlan(tag) {
  const markA = `RPA-${tag}`;
  const markB = `RPB-${tag}`;
  return {
    tag,
    repo: `constella-e2e/read-paths-${tag}`,
    idA: `dec:read-paths-a-${tag}`,
    idB: `dec:read-paths-b-${tag}`,
    markA,
    markB,
    textA: `API handlers read secrets from env only. (${markA})`,
    textB: `API handlers read secrets from the vault client only. (${markB})`,
  };
}

/** The read calls, by path name. Every path asks about the same decision. */
function readCalls(api, plan) {
  return {
    'recall: repo+files+query': () => api.tool('memory_recall', { repo: plan.repo, files: [FILE], query: QUERY }),
    'recall: repo+files': () => api.tool('memory_recall', { repo: plan.repo, files: [FILE] }),
    'recall: query only': () => api.tool('memory_recall', { query: QUERY }),
    search: () => api.search(QUERY),
    list: () => api.list({ limit: 100 }),
    'list ?kind=decision': () => api.list({ kind: 'decision', limit: 100 }),
  };
}

/** Hold one read answer to the expected result. Returns { path, ok, problems, ... }. */
export function judge(path, response, plan) {
  const out = { path, status: response.status, problems: [] };
  if (response.status < 200 || response.status >= 300 || response.error) {
    out.problems.push(`HTTP ${response.status}${response.error ? ` (${response.error})` : ''}`);
    out.ok = false;
    return out;
  }
  const items = itemsOf(response.body);
  const bIndex = items.findIndex((it) => hasMarker(it, plan.markB));
  const aIndex = items.findIndex((it) => hasMarker(it, plan.markA));
  if (bIndex === -1) out.problems.push('B (the current decision) is missing');
  if (aIndex !== -1) {
    const a = items[aIndex];
    const how = [`rank ${aIndex + 1}`, a.status && `status "${a.status}"`, a.tier && `tier "${a.tier}"`].filter(Boolean);
    out.problems.push(`A (the replaced decision) came back as its own item (${how.join(', ')})`);
    out.aReturned = { rank: aIndex + 1, status: a.status ?? null, tier: a.tier ?? null };
  }
  if (bIndex !== -1) {
    const b = items[bIndex];
    if (Object.prototype.hasOwnProperty.call(b, 'kind')) {
      out.bKind = b.kind;
      if (b.kind !== 'decision') out.problems.push(`B's kind is ${JSON.stringify(b.kind)}, expected "decision"`);
    }
  }
  out.ok = out.problems.length === 0;
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One trial: write A, replace it with B, wait until B is visible (so nothing below is indexing lag), read every
 * path, then forget what was saved. Never throws.
 */
export async function runTrial(api, plan, { waitMs = 30000, pollMs = 1000 } = {}) {
  const trial = { tag: plan.tag, user: api.user, writes: {}, paths: [], cleanup: [] };
  const saved = [];
  try {
    const a = await api.tool('memory_add', {
      id: plan.idA,
      kind: 'decision',
      text: plan.textA,
      places: [{ repo: plan.repo, path: 'api/' }],
    });
    trial.writes.a = a.status;
    const refA = a.body && a.body.result && a.body.result.ref;
    if (a.status !== 200 || !refA) {
      trial.writeError = `saving A answered HTTP ${a.status}${refA ? '' : ' with no ref'}`;
      return trial;
    }
    saved.push(plan.idA);

    const b = await api.tool('memory_add', { id: plan.idB, kind: 'decision', text: plan.textB, replaces: refA });
    trial.writes.b = b.status;
    if (b.status !== 200) {
      trial.writeError = `saving B (replaces A) answered HTTP ${b.status}`;
      return trial;
    }
    saved.push(plan.idB);

    const started = Date.now();
    trial.bVisible = false;
    for (;;) {
      const r = await api.tool('memory_recall', { query: QUERY });
      if (itemsOf(r.body).some((it) => hasMarker(it, plan.markB))) {
        trial.bVisible = true;
        break;
      }
      if (Date.now() - started >= waitMs) break;
      await sleep(pollMs);
    }
    trial.waitedMs = Date.now() - started;

    const calls = readCalls(api, plan);
    for (const path of READ_PATHS) trial.paths.push(judge(path, await calls[path](), plan));
    return trial;
  } finally {
    // Forget the newest first. A 404 means it is already gone.
    for (const id of saved.reverse()) {
      const r = await api.tool('memory_forget', { id });
      const gone = r.status === 404 || (r.status === 200 && r.body && r.body.result && r.body.result.forgotten !== false);
      trial.cleanup.push({ id, ok: gone, status: r.status });
    }
  }
}

/**
 * Run `trials` trials. `appKey`: a fresh user per trial (/platform/v1/users/<uid>). Otherwise the personal key's
 * own space (/platform/v1/me), kept apart by a made-up repo and ids per trial.
 */
export async function runSuite({ base, key, appKey = false, trials = 3, stamp, waitMs, pollMs, timeoutMs }) {
  const run = stamp || new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14) + Math.random().toString(36).slice(2, 6);
  const out = { stamp: run, mode: appKey ? 'fresh user per trial' : 'personal key', trials: [] };
  for (let i = 0; i < trials; i += 1) {
    const plan = trialPlan(`${run}-${i}`);
    const api = memoryClient({ base, key, user: appKey ? `rp-${run}-${i}` : undefined, timeoutMs });
    out.trials.push(await runTrial(api, plan, { waitMs, pollMs }));
  }
  return out;
}

/** The trials where `path` failed, each as one line. */
export function failuresFor(run, path) {
  const lines = [];
  for (const t of run.trials) {
    const r = t.paths.find((p) => p.path === path);
    if (r && !r.ok) lines.push(`trial ${t.tag}: ${r.problems.join('; ')}`);
  }
  return lines;
}

/** A plain-text table: one row per read path, how many trials failed it and why. */
export function report(run) {
  const ran = run.trials.filter((t) => !t.writeError);
  const width = Math.max(...READ_PATHS.map((p) => p.length));
  const rows = [`  ${'path'.padEnd(width)} | trials | failed | first problem`, `  ${'-'.repeat(width)}-|--------|--------|--------------`];
  for (const path of READ_PATHS) {
    const failed = failuresFor(run, path);
    const first = failed.length ? failed[0].replace(/^trial [^:]+: /, '') : '';
    rows.push(`  ${path.padEnd(width)} | ${String(ran.length).padStart(6)} | ${String(failed.length).padStart(6)} | ${first}`);
  }
  const visible = ran.filter((t) => t.bVisible).length;
  rows.push(`  mode: ${run.mode}; B visible before counting in ${visible}/${ran.length} trials`);
  for (const t of run.trials) if (t.writeError) rows.push(`  trial ${t.tag}: ${t.writeError}`);
  return rows.join('\n');
}
