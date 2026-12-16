#!/usr/bin/env node
// Local stdio MCP server for Superagent Code Map tools (`code_map_overview`, `code_map_zoom`,
// `code_map_pull`, `code_map_impact`, `code_map_trace`).
// Zero external dependencies; reads the local ~/.constella/graphs/<repo-hash>/graph.db directly.

import readline from 'node:readline';
import { hasSuperagent, pullLocalNodes, queryGraphNeighbors, readOverview, readZoom, traceValue } from './lib/code-map.mjs';

process.emitWarning = () => {};

const TOOLS = [
  {
    name: 'code_map_overview',
    description: 'Return the outer L1 modules, summaries, file counts, and cross-module connections from the local Superagent Mind Map.',
    inputSchema: {
      type: 'object',
      properties: { repo_path: { type: 'string', description: 'Absolute path to the repository root (defaults to cwd).' } },
    },
  },
  {
    name: 'code_map_zoom',
    description: 'Zoom into a module, file, function, or value node in the local Mind Map to see its children and attached Constella decisions.',
    inputSchema: {
      type: 'object',
      properties: {
        repo_path: { type: 'string' },
        node_id: { type: 'string', description: 'Deterministic node ID (e.g. concept:sessions, file:src/main/sessions.ts). Omit for app root.' },
      },
    },
  },
  {
    name: 'code_map_pull',
    description: 'Pull a focused subgraph of relevant modules, files, functions, and edges matching a natural-language question.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        repo_path: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'code_map_impact',
    description: 'List upstream callers, downstream callees, shared state values, and modules impacted by editing one or more repo-relative file paths.',
    inputSchema: {
      type: 'object',
      required: ['files'],
      properties: {
        repo_path: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'code_map_trace',
    description: 'Trace every writer and reader of a shared state value/type (e.g. Session.status) across the codebase.',
    inputSchema: {
      type: 'object',
      required: ['value_name'],
      properties: {
        repo_path: { type: 'string' },
        value_name: { type: 'string' },
      },
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

export async function handleRpc(req, env = process.env) {
  const { id, method, params = {} } = req || {};
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'constella-code-map', version: '0.1.0' },
      },
    };
  }
  if (method === 'notifications/initialized') return null;
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: hasSuperagent(env) ? TOOLS : [] } };
  }
  if (method === 'tools/call') {
    const name = params.name;
    const args = params.arguments || {};
    const repoPath = args.repo_path || process.cwd();
    let payload;
    if (!hasSuperagent(env)) {
      payload = { enabled: false, reason: 'Superagent is not installed on this computer.' };
    } else if (name === 'code_map_overview') {
      payload = await readOverview(repoPath, env);
    } else if (name === 'code_map_zoom') {
      payload = await readZoom(repoPath, args.node_id || '', env);
    } else if (name === 'code_map_pull') {
      payload = await pullLocalNodes(repoPath, args.query || '', args.limit || 12, env);
    } else if (name === 'code_map_impact') {
      payload = await queryGraphNeighbors(repoPath, Array.isArray(args.files) ? args.files : [], env);
    } else if (name === 'code_map_trace') {
      payload = await traceValue(repoPath, args.value_name || '', env);
    } else {
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] },
    };
  }
  if (id !== undefined) {
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
  return null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const req = JSON.parse(trimmed);
      const res = await handleRpc(req);
      if (res) send(res);
    } catch {
      /* ignore malformed lines */
    }
  });
}
