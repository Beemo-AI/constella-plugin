// Superagent-gated local Code Map reader/writer for constella-agent-plugin.
// Strictly dormant (zero SQLite opens, zero network, <0.5ms no-op) unless Superagent is installed
// AND the target repo has an enabled Truth Graph at ~/.constella/graphs/<repo-hash>/graph.db.
// Privacy guarantee: only metadata (concept names, summaries, file paths, cross-module edges) ever
// leaves the machine; raw source code stays strictly local.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let _sqlitePromise = null;
async function loadSqlite() {
  if (!_sqlitePromise) {
    _sqlitePromise = import('node:sqlite').catch(() => null);
  }
  return _sqlitePromise;
}

/** Deterministic 16-char hash matching Superagent Desktop's src/shared/mind.ts repoHash(). */
export function repoHash(repoPath) {
  return createHash('sha256')
    .update(String(repoPath || '').replace(/\/+$/, ''))
    .digest('hex')
    .slice(0, 16);
}

/** Base Constella home dir (~/.constella or CONSTELLA_HOME). */
export function constellaHome(env = process.env) {
  return env.CONSTELLA_HOME || path.join(os.homedir(), '.constella');
}

export function graphDir(repoTop, env = process.env) {
  return path.join(constellaHome(env), 'graphs', repoHash(path.resolve(repoTop)));
}

export function graphDbPath(repoTop, env = process.env) {
  return path.join(graphDir(repoTop, env), 'graph.db');
}

/** Superagent's bundle id. Another app may be called "Superagent" too, so the name alone is not enough. */
const SUPERAGENT_BUNDLE_ID = 'app.constella.superagent';

/** True when the app at `appPath` is our Superagent: its Info.plist carries our bundle id. */
function isOurSuperagentApp(appPath) {
  try {
    return fs.readFileSync(path.join(appPath, 'Contents', 'Info.plist'), 'utf8').includes(SUPERAGENT_BUNDLE_ID);
  } catch {
    return false;
  }
}

/**
 * True only when Superagent is running/installed on this computer (or explicitly opted in via CONSTELLA_CODE_MAP=1).
 * Regular Constella plugin users without Superagent always get `false` in <0.5ms.
 */
export function hasSuperagent(env = process.env) {
  if (env.CONSTELLA_CODE_MAP === '0') return false;
  if (env.CONSTELLA_CODE_MAP === '1' || env.SUPERAGENT_PID || env.SUPERAGENT_MIND === '1') return true;
  if (env.SUPERAGENT_APP_PATH) return isOurSuperagentApp(env.SUPERAGENT_APP_PATH);
  try {
    if (isOurSuperagentApp('/Applications/Superagent.app')) return true;
    if (isOurSuperagentApp(path.join(os.homedir(), 'Applications', 'Superagent.app'))) return true;
    const dataFile = path.join(os.homedir(), 'Library', 'Application Support', 'Superagent', 'state.json');
    if (fs.existsSync(dataFile)) return true;
  } catch {
    /* ignore fs errors */
  }
  return false;
}

/** True only when Superagent is installed AND this specific repo has an initialized graph.db. */
export function isCodeMapActive(repoTop, env = process.env) {
  if (!repoTop || !hasSuperagent(env)) return false;
  try {
    return fs.existsSync(graphDbPath(repoTop, env));
  } catch {
    return false;
  }
}

function normalizeRel(rel) {
  return String(rel || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function sha1Short(text) {
  return createHash('sha1').update(text).digest('hex').slice(0, 14);
}

async function openDb(repoTop, env = process.env, readOnly = true) {
  const mod = await loadSqlite();
  if (!mod || !mod.DatabaseSync) return null;
  const dbFile = graphDbPath(repoTop, env);
  if (!fs.existsSync(dbFile)) return null;
  try {
    const db = new mod.DatabaseSync(dbFile, readOnly ? { readOnly: true } : {});
    if (!readOnly) db.exec('PRAGMA busy_timeout = 1500;');
    return db;
  } catch {
    return null;
  }
}

/**
 * Look up 1-hop structural neighbors (upstream callers, downstream callees, value readers/writers,
 * and L1 concept slugs) for a list of repo-relative file paths from local graph.db.
 */
export async function queryGraphNeighbors(repoTop, relPaths, env = process.env) {
  const empty = { neighborFiles: [], concepts: [], callers: [], values: [] };
  if (!isCodeMapActive(repoTop, env) || !Array.isArray(relPaths) || !relPaths.length) return empty;
  const db = await openDb(repoTop, env, true);
  if (!db) return empty;
  try {
    const allFiles = db.prepare('SELECT id, rel_path, concept_id FROM files').all();
    const matchedFileIds = new Set();
    const conceptIds = new Set();
    const inputSet = new Set(relPaths.map(normalizeRel));

    for (const f of allFiles) {
      const rp = normalizeRel(f.rel_path);
      const stripped = rp.startsWith('desktop/') ? rp.slice('desktop/'.length) : rp;
      for (const req of inputSet) {
        const reqStripped = req.startsWith('desktop/') ? req.slice('desktop/'.length) : req;
        if (rp === req || stripped === reqStripped || rp.endsWith(`/${reqStripped}`)) {
          matchedFileIds.add(String(f.id));
          if (f.concept_id) conceptIds.add(String(f.concept_id));
        }
      }
    }
    if (!matchedFileIds.size) return empty;

    const ownedNodes = new Set([...matchedFileIds]);
    const ph = [...matchedFileIds].map(() => '?').join(',');
    for (const row of db.prepare(`SELECT id, concept_id FROM nodes WHERE owner_file_id IN (${ph})`).all(...matchedFileIds)) {
      ownedNodes.add(String(row.id));
      if (row.concept_id) conceptIds.add(String(row.concept_id));
    }

    const nodeList = [...ownedNodes];
    const nph = nodeList.map(() => '?').join(',');
    const fph = [...matchedFileIds].map(() => '?').join(',');
    const kindFilter = "kind IN ('calls','imports','reads','writes','ipc_channel','handles','routes_to','emits','extends','implements')";
    // Query incoming external callers/importers and outgoing external targets separately so
    // intra-file calls inside large files never crowd out real cross-file callers.
    const incomingEdges = db
      .prepare(
        `SELECT source_id, target_id, kind, label FROM edges
         WHERE target_id IN (${nph})
           AND (owner_file_id IS NULL OR owner_file_id NOT IN (${fph}))
           AND ${kindFilter}
         LIMIT 120`,
      )
      .all(...nodeList, ...matchedFileIds);
    const outgoingEdges = db
      .prepare(
        `SELECT source_id, target_id, kind, label FROM edges
         WHERE source_id IN (${nph})
           AND target_id NOT IN (${nph})
           AND ${kindFilter}
         LIMIT 60`,
      )
      .all(...nodeList, ...nodeList);
    const edges = [...incomingEdges, ...outgoingEdges];

    const extIds = new Set();
    const callerNodeIds = new Set();
    for (const e of edges) {
      const s = String(e.source_id);
      const t = String(e.target_id);
      if (ownedNodes.has(s) && !ownedNodes.has(t)) extIds.add(t);
      if (ownedNodes.has(t) && !ownedNodes.has(s)) {
        extIds.add(s);
        callerNodeIds.add(s);
      }
    }

    const neighborFiles = new Set();
    const callers = new Set();
    const values = new Set();
    if (extIds.size) {
      const extList = [...extIds].slice(0, 120);
      const eph = extList.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT id, kind, name, qualified_name, owner_file_id, concept_id FROM nodes WHERE id IN (${eph})`)
        .all(...extList);
      const fileRelById = new Map(allFiles.map((f) => [String(f.id), normalizeRel(f.rel_path)]));
      // Prioritize production callers/files over test files
      rows.sort((a, b) => {
        const aTest = String(a.concept_id || '') === 'concept:tests' ? 1 : 0;
        const bTest = String(b.concept_id || '') === 'concept:tests' ? 1 : 0;
        return aTest - bTest;
      });
      for (const r of rows) {
        const id = String(r.id);
        const rel = r.owner_file_id ? fileRelById.get(String(r.owner_file_id)) : '';
        if (r.owner_file_id && !matchedFileIds.has(String(r.owner_file_id))) {
          if (rel && !inputSet.has(rel)) neighborFiles.add(rel);
        }
        if (r.concept_id && String(r.concept_id) !== 'concept:tests') conceptIds.add(String(r.concept_id));
        if (callerNodeIds.has(id)) callers.add(rel ? `${r.name} (${rel})` : String(r.name));
        if (r.kind === 'value') values.add(String(r.name));
      }
    }

    const concepts = [...conceptIds].map((c) => c.replace(/^concept:/, '')).slice(0, 8);
    return {
      neighborFiles: [...neighborFiles].slice(0, 16),
      concepts,
      callers: [...callers].slice(0, 16),
      values: [...values].slice(0, 6),
    };
  } catch {
    return empty;
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Append dirty repo-relative file paths to ~/.constella/graphs/<repo-hash>/dirty.jsonl (<2ms, non-blocking).
 * Superagent's MindService watcher drains this file to keep the local Truth Graph synced within <100ms.
 */
export function queueDirtyFiles(repoTop, relPaths, env = process.env) {
  if (!isCodeMapActive(repoTop, env) || !Array.isArray(relPaths) || !relPaths.length) return false;
  try {
    const dir = graphDir(repoTop, env);
    const file = path.join(dir, 'dirty.jsonl');
    const now = Date.now();
    const lines = [...new Set(relPaths.map(normalizeRel).filter(Boolean))].map((rel) =>
      JSON.stringify({ relPath: rel, atMs: now }),
    );
    if (!lines.length) return false;
    fs.appendFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * A session just saved or forgot a Constella memory: leave a one-line note in dirty.jsonl so Superagent
 * pulls the repo's decisions again now, instead of at the next session start. No memory text is written.
 */
export function queueMemoryChanged(repoTop, env = process.env) {
  if (!isCodeMapActive(repoTop, env)) return false;
  try {
    fs.appendFileSync(path.join(graphDir(repoTop, env), 'dirty.jsonl'), `${JSON.stringify({ memory: true, atMs: Date.now() })}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Mirror recalled Constella memories (decisions, rules, lessons, questions, handoffs) into local graph.db
 * so Superagent Mind IDE and local code_map_* MCP tools immediately see live Constella reasoning.
 */
export async function syncMemoryOverlay(repoTop, sources, env = process.env, opts = {}) {
  if (!isCodeMapActive(repoTop, env) || !Array.isArray(sources) || !sources.length) return 0;
  const db = await openDb(repoTop, env, false);
  if (!db) return 0;
  const allowed = new Set(['decision', 'rule', 'lesson', 'question', 'handoff']);
  let count = 0;
  try {
    const allFiles = db.prepare('SELECT id, rel_path, concept_id FROM files').all();
    const findFile = (p) => {
      const clean = normalizeRel(p);
      if (!clean) return null;
      const stripped = clean.startsWith('desktop/') ? clean.slice('desktop/'.length) : clean;
      return (
        allFiles.find((f) => {
          const rp = normalizeRel(f.rel_path);
          return rp === clean || rp === stripped || rp.endsWith(`/${stripped}`);
        }) || null
      );
    };

    const upsertNode = db.prepare(`
      INSERT INTO nodes (
        id, kind, subkind, name, qualified_name, parent_id, concept_id, owner_file_id,
        summary, explanation, signature, color, origin, start_line, end_line, is_exported,
        body_hash, meta_json, updated_at_ms
      ) VALUES (
        ?, ?, NULL, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, 'constella', NULL, NULL, 0, NULL, ?, ?
      )
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        summary = excluded.summary,
        explanation = excluded.explanation,
        concept_id = COALESCE(excluded.concept_id, nodes.concept_id),
        owner_file_id = COALESCE(excluded.owner_file_id, nodes.owner_file_id),
        meta_json = excluded.meta_json,
        updated_at_ms = excluded.updated_at_ms
    `);
    const upsertEdge = db.prepare(`
      INSERT INTO edges (id, source_id, target_id, kind, confidence, weight, label, via_line, owner_file_id, meta_json)
      VALUES (?, ?, ?, ?, 'CONSTELLA', 0.95, ?, NULL, NULL, '{}')
      ON CONFLICT(id) DO UPDATE SET label = excluded.label
    `);

    const now = Date.now();
    for (const src of sources) {
      if (!src || !src.id) continue;
      const kind = String(src.kind || src.type || 'decision').toLowerCase();
      if (!allowed.has(kind)) continue;
      const nodeId = String(src.id).startsWith('mem:') ? String(src.id) : `mem:${src.id}`;
      const text = String(src.text || src.content || src.summary || '').trim();
      if (!text) continue;
      const title = String(src.title || text.split('\n')[0]).slice(0, 80);

      const places = Array.isArray(src.places)
        ? src.places
        : src.place && typeof src.place === 'object'
          ? [src.place]
          : [];
      let primaryConcept = null;
      let primaryFile = null;
      const anchorTargets = [];

      for (const pl of places) {
        if (!pl || typeof pl !== 'object') continue;
        if (pl.path) {
          const hit = findFile(pl.path);
          if (hit) {
            primaryFile = primaryFile || String(hit.id);
            primaryConcept = primaryConcept || (hit.concept_id ? String(hit.concept_id) : null);
            anchorTargets.push(String(hit.id));
          }
        }
        const conceptSlug = pl.concept || (pl.place_kind === 'concept' ? pl.place_key : '');
        if (conceptSlug) {
          const cId = String(conceptSlug).startsWith('concept:') ? String(conceptSlug) : `concept:${conceptSlug}`;
          primaryConcept = primaryConcept || cId;
          anchorTargets.push(cId);
        }
      }

      upsertNode.run(
        nodeId,
        kind,
        title,
        nodeId,
        primaryConcept,
        primaryFile,
        text.slice(0, 120),
        text,
        JSON.stringify({ status: src.status || 'active', reach: src.reach || 'me', places }),
        now,
      );
      count += 1;

      const edgeKind = kind === 'rule' ? 'governs' : 'decided_why';
      for (const targetId of [...new Set(anchorTargets)]) {
        const eId = `edge:${sha1Short(`${nodeId}|${targetId}|${edgeKind}|${edgeKind}`)}`;
        upsertEdge.run(eId, nodeId, targetId, edgeKind, edgeKind === 'governs' ? 'governs' : 'decided why');
      }

      // Mirror Constella decision-tree links (replaces / exceptions / disagrees_with)
      for (const [field, linkKind] of [
        ['replaces', 'replaces'],
        ['exceptions', 'exception_to'],
        ['disagrees_with', 'disagrees_with'],
      ]) {
        const rels = Array.isArray(src[field]) ? src[field] : [];
        for (const r of rels) {
          const otherId = r && r.id ? (String(r.id).startsWith('mem:') ? String(r.id) : `mem:${r.id}`) : '';
          if (!otherId) continue;
          const eId = `edge:${sha1Short(`${nodeId}|${otherId}|${linkKind}|${linkKind}`)}`;
          upsertEdge.run(eId, nodeId, otherId, linkKind, linkKind.replace('_', ' '));
        }
      }
    }
    // `opts.complete`: `sources` is the WHOLE list of active memories for this repo. The recall only returns
    // active ones, so a memory that was forgotten or replaced is missing from it: take it off the map too.
    if (opts.complete) pruneMemoryOverlay(db, sources);
    return count;
  } catch {
    return count;
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

/** Remove every Constella memory on the map that is not in `sources`. Never touches code nodes or the demo map. */
function pruneMemoryOverlay(db, sources) {
  const seeded = db.prepare("SELECT value FROM meta WHERE key = 'seeded_ideal'").get();
  if (seeded && seeded.value === 'true') return 0;
  const keep = new Set(
    sources.filter((s) => s && s.id).map((s) => (String(s.id).startsWith('mem:') ? String(s.id) : `mem:${s.id}`)),
  );
  const gone = db
    .prepare("SELECT id FROM nodes WHERE origin = 'constella' AND id LIKE 'mem:%'")
    .all()
    .map((r) => String(r.id))
    .filter((id) => !keep.has(id));
  // The search tables are extras: a map without them must still lose the card and its pins.
  const extra = (fn) => {
    try {
      fn();
    } catch {
      /* table not there in this map */
    }
  };
  for (const id of gone) {
    extra(() => {
      const row = db.prepare('SELECT fts_rowid FROM fts_rowids WHERE node_id = ?').get(id);
      if (row) {
        db.prepare('DELETE FROM nodes_fts WHERE rowid = ?').run(row.fts_rowid);
        db.prepare('DELETE FROM fts_rowids WHERE node_id = ?').run(id);
      }
    });
    extra(() => db.prepare('DELETE FROM node_vectors WHERE node_id = ?').run(id));
    db.prepare('DELETE FROM edges WHERE source_id = ? OR target_id = ?').run(id, id);
    db.prepare("DELETE FROM nodes WHERE id = ? AND origin = 'constella'").run(id);
  }
  return gone.length;
}

/**
 * Extract strictly metadata-only L1 concepts & cross-module edges from local graph.db for cloud sync.
 * Zero source code, zero symbol bodies, zero raw file contents.
 */
export async function extractL1Metadata(repoTop, env = process.env) {
  if (!isCodeMapActive(repoTop, env)) return null;
  const db = await openDb(repoTop, env, true);
  if (!db) return null;
  try {
    const metaRows = db.prepare('SELECT key, value FROM meta').all();
    const meta = Object.fromEntries(metaRows.map((r) => [String(r.key), String(r.value)]));
    const concepts = db
      .prepare("SELECT id, name, summary, explanation, color, body_hash FROM nodes WHERE kind = 'concept' ORDER BY name")
      .all();
    const files = db.prepare('SELECT id, rel_path, concept_id FROM files').all();
    const countByConcept = new Map();
    for (const f of files) {
      if (!f.concept_id) continue;
      const cid = String(f.concept_id);
      countByConcept.set(cid, (countByConcept.get(cid) || 0) + 1);
    }

    const nodeConcept = new Map();
    for (const r of db.prepare('SELECT id, concept_id FROM nodes WHERE concept_id IS NOT NULL').all()) {
      nodeConcept.set(String(r.id), String(r.concept_id));
    }
    const edgeAgg = new Map();
    for (const e of db
      .prepare("SELECT source_id, target_id, kind, label FROM edges WHERE kind IN ('calls','imports','reads','writes','ipc_channel','handles','routes_to')")
      .all()) {
      const sc = nodeConcept.get(String(e.source_id));
      const tc = nodeConcept.get(String(e.target_id));
      if (!sc || !tc || sc === tc) continue;
      const key = `${sc}|${tc}`;
      const cur = edgeAgg.get(key) || { source_concept_id: sc, target_concept_id: tc, weight: 0, label: String(e.label || e.kind) };
      cur.weight += 1;
      edgeAgg.set(key, cur);
    }

    const contentHash = createHash('sha256')
      .update(
        JSON.stringify({
          concepts: concepts.map((c) => [c.id, c.name, c.summary, c.body_hash]),
          edges: [...edgeAgg.values()].map((e) => [e.source_concept_id, e.target_concept_id, e.weight]),
        }),
      )
      .digest('hex')
      .slice(0, 16);

    return {
      repo_slug: meta.repo_slug || path.basename(path.resolve(repoTop)),
      git_head: meta.git_head || '',
      content_hash: contentHash,
      file_count: files.length,
      concepts: concepts.map((c) => ({
        id: String(c.id),
        name: String(c.name),
        summary: String(c.summary || '').slice(0, 140),
        explanation: String(c.explanation || '').slice(0, 400),
        color: String(c.color || '#C7D4FC'),
        file_count: countByConcept.get(String(c.id)) || 0,
      })),
      edges: [...edgeAgg.values()].sort((a, b) => b.weight - a.weight).slice(0, 60),
    };
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

/** Read L0/L1 overview for `code_map_overview` MCP tool and `constella map status`. */
export async function readOverview(repoTop, env = process.env) {
  const meta = await extractL1Metadata(repoTop, env);
  if (!meta) return { enabled: false, reason: 'No local Mind Map index for this repo (enable it in Superagent Mind IDE).' };
  const db = await openDb(repoTop, env, true);
  let nodeCount = 0;
  let edgeCount = 0;
  if (db) {
    try {
      nodeCount = Number(db.prepare('SELECT COUNT(*) AS c FROM nodes').get()?.c || 0);
      edgeCount = Number(db.prepare('SELECT COUNT(*) AS c FROM edges').get()?.c || 0);
    } finally {
      db.close();
    }
  }
  return { enabled: true, ...meta, node_count: nodeCount, edge_count: edgeCount };
}

/** Zoom into a specific node ID (or app root) for `code_map_zoom`. */
export async function readZoom(repoTop, nodeId = '', env = process.env) {
  if (!isCodeMapActive(repoTop, env)) return { enabled: false, reason: 'Code map not active for this repo.' };
  const db = await openDb(repoTop, env, true);
  if (!db) return { enabled: false, reason: 'Could not open local graph.db.' };
  try {
    const center = nodeId
      ? db.prepare('SELECT id, kind, subkind, name, qualified_name, parent_id, concept_id, summary, explanation, signature FROM nodes WHERE id = ?').get(nodeId)
      : db.prepare("SELECT id, kind, subkind, name, qualified_name, parent_id, concept_id, summary, explanation, signature FROM nodes WHERE kind = 'app' LIMIT 1").get();
    if (!center) return { enabled: true, error: `Node not found: ${nodeId}` };
    const children = db
      .prepare("SELECT id, kind, subkind, name, summary FROM nodes WHERE parent_id = ? AND kind NOT IN ('decision','rule','lesson','question','handoff') ORDER BY name LIMIT 40")
      .all(center.id);
    const decisions = db
      .prepare(
        `SELECT n.id, n.kind, n.name, n.summary FROM edges e
         JOIN nodes n ON n.id = e.source_id
         WHERE e.target_id = ? AND e.kind IN ('governs','decided_why') LIMIT 15`,
      )
      .all(center.id);
    return { enabled: true, center, children, decisions };
  } finally {
    db.close();
  }
}

/** Search nodes + 1-hop connections for `code_map_pull`. */
export async function pullLocalNodes(repoTop, query, limit = 12, env = process.env) {
  if (!isCodeMapActive(repoTop, env)) return { enabled: false, nodes: [], edges: [] };
  const db = await openDb(repoTop, env, true);
  if (!db) return { enabled: false, nodes: [], edges: [] };
  try {
    const STOP = new Set([
      'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'when', 'where', 'why', 'how',
      'does', 'did', 'can', 'could', 'should', 'would', 'will', 'must', 'never', 'always', 'only',
      'into', 'about', 'are', 'was', 'were', 'have', 'has', 'not', 'but', 'all', 'any', 'change',
      'changes', 'breaks', 'update', 'add', 'remove', 'fix', 'using', 'modules', 'module',
    ]);
    const rawTokens =
      String(query || '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .match(/[a-z0-9_]{2,}/g) || [];
    const tokens = [...new Set(rawTokens.filter((t) => !STOP.has(t)))];
    const usedTokens = tokens.length ? tokens : [...new Set(rawTokens)];
    const wantsTests = /\b(test|tests|pytest|vitest|spec)\b/i.test(String(query || ''));
    const maxLim = Math.min(30, Math.max(1, limit));
    const safeFts = usedTokens.slice(0, 10).map((t) => `"${t}"*`).join(' OR ');

    const isTestRow = (r) =>
      String(r.concept_id || '') === 'concept:tests' ||
      /(^|\/)(tests?[_-]?[a-z0-9]*|__tests__|spec)\//i.test(String(r.qualified_name || r.owner_file_id || '')) ||
      /^test_/i.test(String(r.name || ''));

    let hits = [];
    if (safeFts) {
      try {
        const rawHits = db
          .prepare(
            `SELECT n.id, n.kind, n.name, n.qualified_name, n.owner_file_id, n.concept_id, n.summary, bm25(nodes_fts) AS rank
             FROM nodes_fts f JOIN nodes n ON n.id = f.node_id
             WHERE nodes_fts MATCH ?
             ORDER BY rank
             LIMIT ?`,
          )
          .all(safeFts, wantsTests ? maxLim : maxLim * 4);
        hits = rawHits.filter((r) => wantsTests || !isTestRow(r)).slice(0, maxLim);
      } catch {
        hits = [];
      }
    }
    if (!hits.length && usedTokens.length) {
      const like = `%${usedTokens[0]}%`;
      hits = db
        .prepare('SELECT id, kind, name, qualified_name, owner_file_id, concept_id, summary FROM nodes WHERE lower(name) LIKE ? OR lower(qualified_name) LIKE ? OR lower(summary) LIKE ? LIMIT ?')
        .all(like, like, like, maxLim);
    }
    const ids = hits.map((h) => String(h.id));
    let edges = [];
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      edges = db
        .prepare(`SELECT source_id, target_id, kind, label FROM edges WHERE source_id IN (${ph}) OR target_id IN (${ph}) LIMIT 50`)
        .all(...ids, ...ids);
    }
    return { enabled: true, query, nodes: hits, edges };
  } finally {
    db.close();
  }
}

/** Trace all writers & readers of a state value (e.g. `status`) for `code_map_trace`. */
export async function traceValue(repoTop, valueName, env = process.env) {
  if (!isCodeMapActive(repoTop, env)) return { enabled: false, values: [] };
  const db = await openDb(repoTop, env, true);
  if (!db) return { enabled: false, values: [] };
  try {
    const vals = db
      .prepare("SELECT id, name, qualified_name, signature, summary FROM nodes WHERE kind = 'value' AND (lower(name) LIKE ? OR lower(qualified_name) LIKE ?) LIMIT 5")
      .all(`%${String(valueName || '').toLowerCase()}%`, `%${String(valueName || '').toLowerCase()}%`);
    const out = vals.map((v) => {
      const writers = db
        .prepare("SELECT n.id, n.name, n.qualified_name, e.label FROM edges e JOIN nodes n ON n.id = e.source_id WHERE e.target_id = ? AND e.kind = 'writes'")
        .all(v.id);
      const readers = db
        .prepare("SELECT n.id, n.name, n.qualified_name, e.label FROM edges e JOIN nodes n ON n.id = e.source_id WHERE e.target_id = ? AND e.kind = 'reads'")
        .all(v.id);
      return { value: v, writers, readers };
    });
    return { enabled: true, values: out };
  } finally {
    db.close();
  }
}
