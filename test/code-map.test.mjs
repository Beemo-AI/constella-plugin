import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  extractL1Metadata,
  graphDbPath,
  graphDir,
  hasSuperagent,
  isCodeMapActive,
  pullLocalNodes,
  queryGraphNeighbors,
  queueDirtyFiles,
  queueMemoryChanged,
  readOverview,
  syncMemoryOverlay,
  traceValue,
} from '../scripts/lib/code-map.mjs';
import { handleRpc } from '../scripts/constella-graph-mcp.mjs';
import { setUpCodeMapMcp, withCodexCodeMapServer } from '../scripts/lib/tools.mjs';

function makeTempGraph() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'constella-codemap-'));
  const repoTop = path.join(root, 'repo');
  const constellaHome = path.join(root, '.constella');
  fs.mkdirSync(repoTop, { recursive: true });
  const env = { ...process.env, CONSTELLA_HOME: constellaHome, CONSTELLA_CODE_MAP: '1' };
  const dir = graphDir(repoTop, env);
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(graphDbPath(repoTop, env));
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE files (id TEXT PRIMARY KEY, rel_path TEXT NOT NULL, language TEXT, loc INTEGER, sha256 TEXT, mtime_ms INTEGER, concept_id TEXT);
    CREATE TABLE nodes (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, subkind TEXT, name TEXT NOT NULL, qualified_name TEXT,
      parent_id TEXT, concept_id TEXT, owner_file_id TEXT, summary TEXT NOT NULL DEFAULT '',
      explanation TEXT NOT NULL DEFAULT '', signature TEXT, color TEXT, origin TEXT NOT NULL DEFAULT 'extracted',
      start_line INTEGER, end_line INTEGER, is_exported INTEGER NOT NULL DEFAULT 0, body_hash TEXT,
      meta_json TEXT NOT NULL DEFAULT '{}', updated_at_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE edges (
      id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL, kind TEXT NOT NULL,
      confidence TEXT NOT NULL DEFAULT 'EXTRACTED', weight REAL NOT NULL DEFAULT 1.0,
      label TEXT NOT NULL DEFAULT '', via_line INTEGER, owner_file_id TEXT, meta_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE VIRTUAL TABLE nodes_fts USING fts5(node_id UNINDEXED, name, summary, explanation, rel_path);
  `);
  db.prepare("INSERT INTO meta VALUES ('repo_slug','demo'),('git_head','abc123')").run();
  db.prepare("INSERT INTO nodes (id,kind,name,summary,color) VALUES ('app:demo','app','demo','Demo app','#20201E')").run();
  db.prepare("INSERT INTO nodes (id,kind,name,parent_id,concept_id,summary,color) VALUES ('concept:sessions','concept','Sessions','app:demo','concept:sessions','Turn loop','#C7D4FC')").run();
  db.prepare("INSERT INTO nodes (id,kind,name,parent_id,concept_id,summary,color) VALUES ('concept:agents','concept','Agents','app:demo','concept:agents','CLI adapters','#FFD2BB')").run();
  db.prepare("INSERT INTO files VALUES ('file:src/sessions.ts','src/sessions.ts','ts',100,'h1',1,'concept:sessions')").run();
  db.prepare("INSERT INTO files VALUES ('file:src/claude.ts','src/claude.ts','ts',80,'h2',1,'concept:agents')").run();
  db.prepare("INSERT INTO nodes (id,kind,name,parent_id,concept_id,owner_file_id,summary) VALUES ('file:src/sessions.ts','file','sessions.ts','concept:sessions','concept:sessions','file:src/sessions.ts','SessionManager')").run();
  db.prepare("INSERT INTO nodes (id,kind,name,parent_id,concept_id,owner_file_id,summary) VALUES ('file:src/claude.ts','file','claude.ts','concept:agents','concept:agents','file:src/claude.ts','ClaudeRunner')").run();
  db.prepare("INSERT INTO nodes (id,kind,subkind,name,qualified_name,parent_id,concept_id,owner_file_id,summary) VALUES ('sym:src/sessions.ts::setStatus','symbol','method','setStatus','src/sessions.ts::setStatus','file:src/sessions.ts','concept:sessions','file:src/sessions.ts','Single door for status')").run();
  db.prepare("INSERT INTO nodes (id,kind,subkind,name,qualified_name,parent_id,concept_id,owner_file_id,summary) VALUES ('val:src/types.ts::Status','value','type','status','src/types.ts::Status','file:src/sessions.ts','concept:sessions','file:src/sessions.ts','Lifecycle status')").run();
  db.prepare("INSERT INTO edges (id,source_id,target_id,kind,label) VALUES ('e1','file:src/sessions.ts','file:src/claude.ts','calls','starts Claude')").run();
  db.prepare("INSERT INTO edges (id,source_id,target_id,kind,label) VALUES ('e2','sym:src/sessions.ts::setStatus','val:src/types.ts::Status','writes','writes status')").run();
  db.prepare("INSERT INTO nodes_fts VALUES ('sym:src/sessions.ts::setStatus','setStatus','Single door for status','','src/sessions.ts')").run();
  db.close();
  return { root, repoTop, env };
}

test('strictly dormant when Superagent is not installed or CONSTELLA_CODE_MAP=0', async () => {
  const { root, repoTop, env } = makeTempGraph();
  try {
    const offEnv = { ...env, CONSTELLA_CODE_MAP: '0', SUPERAGENT_PID: '', SUPERAGENT_MIND: '' };
    assert.equal(hasSuperagent(offEnv), false);
    assert.equal(isCodeMapActive(repoTop, offEnv), false);
    assert.deepEqual(await queryGraphNeighbors(repoTop, ['src/sessions.ts'], offEnv), {
      neighborFiles: [],
      concepts: [],
      callers: [],
      values: [],
    });
    assert.equal(queueDirtyFiles(repoTop, ['src/sessions.ts'], offEnv), false);
    assert.equal(queueMemoryChanged(repoTop, offEnv), false);
    const rpc = await handleRpc({ id: 1, method: 'tools/list' }, offEnv);
    assert.deepEqual(rpc.result.tools, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an app that is only named Superagent does not switch the code map on', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'constella-codemap-app-'));
  try {
    const makeApp = (name, bundleId) => {
      const app = path.join(root, name, 'Superagent.app');
      fs.mkdirSync(path.join(app, 'Contents'), { recursive: true });
      fs.writeFileSync(
        path.join(app, 'Contents', 'Info.plist'),
        `<plist><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>`,
      );
      return app;
    };
    const base = { ...process.env, CONSTELLA_CODE_MAP: '', SUPERAGENT_PID: '', SUPERAGENT_MIND: '' };
    assert.equal(hasSuperagent({ ...base, SUPERAGENT_APP_PATH: makeApp('ours', 'app.constella.superagent') }), true);
    assert.equal(hasSuperagent({ ...base, SUPERAGENT_APP_PATH: makeApp('other', 'com.someone.superagent') }), false);
    assert.equal(hasSuperagent({ ...base, SUPERAGENT_APP_PATH: path.join(root, 'missing', 'Superagent.app') }), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('queries graph neighbors, queues dirty files, syncs Constella overlay, and serves MCP tools when active', async () => {
  const { root, repoTop, env } = makeTempGraph();
  try {
    assert.equal(isCodeMapActive(repoTop, env), true);

    const neighbors = await queryGraphNeighbors(repoTop, ['src/sessions.ts'], env);
    assert.ok(neighbors.neighborFiles.includes('src/claude.ts'));
    assert.ok(neighbors.concepts.includes('sessions'));
    assert.ok(neighbors.concepts.includes('agents'));

    assert.equal(queueDirtyFiles(repoTop, ['src/sessions.ts'], env), true);
    const dirtyFile = path.join(graphDir(repoTop, env), 'dirty.jsonl');
    assert.ok(fs.readFileSync(dirtyFile, 'utf8').includes('src/sessions.ts'));

    // A saved memory leaves one short note (no memory text) after the file lines.
    assert.equal(queueMemoryChanged(repoTop, env), true);
    const lastLine = JSON.parse(fs.readFileSync(dirtyFile, 'utf8').trim().split('\n').pop());
    assert.equal(lastLine.memory, true);
    assert.deepEqual(Object.keys(lastLine).sort(), ['atMs', 'memory']);

    const synced = await syncMemoryOverlay(
      repoTop,
      [
        {
          id: 'rule-1',
          kind: 'rule',
          title: 'Only mutate status in setStatus',
          text: 'Always go through setStatus()',
          places: [{ path: 'src/sessions.ts' }],
        },
      ],
      env,
    );
    assert.equal(synced, 1);

    // Forgotten or replaced memories leave the map, but only when the list is known to be the whole list.
    const memoryIds = () => {
      const db = new DatabaseSync(path.join(graphDir(repoTop, env), 'graph.db'), { readOnly: true });
      try {
        return {
          nodes: db.prepare("SELECT id FROM nodes WHERE id LIKE 'mem:%' ORDER BY id").all().map((r) => r.id),
          pins: db.prepare("SELECT source_id FROM edges WHERE source_id LIKE 'mem:%' ORDER BY source_id").all().map((r) => r.source_id),
          code: db.prepare("SELECT COUNT(*) AS c FROM nodes WHERE id NOT LIKE 'mem:%'").get().c,
        };
      } finally {
        db.close();
      }
    };
    const codeBefore = memoryIds().code;
    const rule2 = { id: 'rule-2', kind: 'rule', text: 'Replaces rule-1: use setStatus() or pause()', places: [{ path: 'src/sessions.ts' }] };
    await syncMemoryOverlay(repoTop, [rule2], env); // a partial list: rule-1 stays
    assert.deepEqual(memoryIds().nodes, ['mem:rule-1', 'mem:rule-2']);
    await syncMemoryOverlay(repoTop, [rule2], env, { complete: true }); // the whole list: rule-1 is gone
    assert.deepEqual(memoryIds(), { nodes: ['mem:rule-2'], pins: ['mem:rule-2'], code: codeBefore });

    const meta = await extractL1Metadata(repoTop, env);
    assert.equal(meta.concepts.length, 2);
    assert.equal(meta.edges.length, 1);
    assert.equal('source' in meta, false);

    const overview = await readOverview(repoTop, env);
    assert.equal(overview.enabled, true);

    const pulled = await pullLocalNodes(repoTop, 'setStatus', 5, env);
    assert.ok(pulled.nodes.some((n) => n.name === 'setStatus'));

    const traced = await traceValue(repoTop, 'status', env);
    assert.equal(traced.values.length, 1);
    assert.ok(traced.values[0].writers.some((w) => w.name === 'setStatus'));

    // MCP JSON-RPC tool list & call
    const listRes = await handleRpc({ id: 1, method: 'tools/list' }, env);
    assert.equal(listRes.result.tools.length, 5);
    const callRes = await handleRpc(
      { id: 2, method: 'tools/call', params: { name: 'code_map_overview', arguments: { repo_path: repoTop } } },
      env,
    );
    const parsed = JSON.parse(callRes.result.content[0].text);
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.concepts.length, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('setUpCodeMapMcp is a strict no-op without Superagent, and registers Cursor + Codex idempotently with Superagent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'constella-codemap-setup-'));
  try {
    const constellaHome = path.join(root, '.constella');
    const cursorHome = path.join(root, '.cursor');
    const codexDir = path.join(root, '.codex');
    fs.mkdirSync(cursorHome, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(cursorHome, 'mcp.json'), JSON.stringify({ mcpServers: { existing: { url: 'https://example.com' } } }, null, 2));
    fs.writeFileSync(path.join(codexDir, 'config.toml'), 'model = "o3"\n');

    // 1. Non-Superagent user: strict skip, zero files written
    const offEnv = {
      ...process.env,
      PATH: '',
      CONSTELLA_HOME: constellaHome,
      CONSTELLA_CURSOR_HOME: cursorHome,
      CODEX_HOME: codexDir,
      CONSTELLA_CODE_MAP: '0',
      SUPERAGENT_PID: '',
      SUPERAGENT_MIND: '',
    };
    const skipRes = await setUpCodeMapMcp({ env: offEnv });
    assert.equal(skipRes.state, 'skip');
    assert.equal(fs.existsSync(path.join(constellaHome, 'code-map-mcp')), false);
    assert.equal('constella-code-map' in JSON.parse(fs.readFileSync(path.join(cursorHome, 'mcp.json'), 'utf8')).mcpServers, false);
    assert.equal(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8'), 'model = "o3"\n');

    // 2. Superagent installed: installs self-contained files and registers Cursor + Codex idempotently
    const onEnv = { ...offEnv, CONSTELLA_CODE_MAP: '1' };
    const okRes = await setUpCodeMapMcp({ env: onEnv });
    assert.equal(okRes.state, 'ok');
    assert.ok(okRes.text.includes('cursor'));
    assert.ok(okRes.text.includes('codex'));

    const mcpScript = path.join(constellaHome, 'code-map-mcp', 'constella-graph-mcp.mjs');
    assert.equal(fs.existsSync(mcpScript), true);
    assert.equal(fs.existsSync(path.join(constellaHome, 'code-map-mcp', 'lib', 'code-map.mjs')), true);

    const cursorJson = JSON.parse(fs.readFileSync(path.join(cursorHome, 'mcp.json'), 'utf8'));
    assert.deepEqual(cursorJson.mcpServers['constella-code-map'], { command: 'node', args: [mcpScript] });
    assert.deepEqual(cursorJson.mcpServers.existing, { url: 'https://example.com' });

    const codexToml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
    assert.ok(codexToml.includes('model = "o3"'));
    assert.ok(codexToml.includes('[mcp_servers.constella-code-map]'));
    assert.ok(codexToml.includes(JSON.stringify(mcpScript)));

    // 3. Re-running withCodexCodeMapServer is idempotent (no duplicate tables)
    const again = withCodexCodeMapServer(codexToml, mcpScript);
    assert.equal((again.match(/\[mcp_servers\.constella-code-map\]/g) || []).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
