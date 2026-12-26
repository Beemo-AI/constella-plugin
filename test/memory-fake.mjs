// A fake Memory API for the read-path suite (test/read-paths.mjs), with switches for known read-path bugs.

/**
 * An in-memory Memory API, one store per user prefix. Bugs to switch on:
 *   leakOnFilesQuery  recall with repo + files + query also returns replaced memories as their own sources
 *   listKindNull      the list route shows kind null for tool-saved memories, so ?kind= skips them
 */
export function memoryFake(bugs = {}) {
  const stores = new Map();
  let n = 0;
  const storeOf = (prefix) => {
    if (!stores.has(prefix)) stores.set(prefix, []);
    return stores.get(prefix);
  };
  const pinned = (m, repo, files) =>
    (m.places || []).some((p) => p.repo === repo && files.some((f) => f.startsWith(String(p.path || '').replace(/\/?$/, '/'))));
  const source = (m, store) => ({
    memory_id: m.id,
    kind: m.kind,
    title: m.text,
    text: m.text,
    status: m.status,
    tier: 'file',
    replaces: store.filter((o) => o.ref === m.replaces).map((o) => ({ text: o.text, status: o.status, history: true })),
  });

  const reply = ({ method, url, body }) => {
    const match = url.match(/^\/platform\/v1\/(me|users\/[^/]+)(\/[^?]*)(?:\?(.*))?$/);
    if (!match) return { status: 404, body: { detail: { code: 'not_found' } } };
    const store = storeOf(match[1]);
    const route = match[2];
    const params = new URLSearchParams(match[3] || '');
    const args = (body && body.arguments) || {};
    const active = store.filter((m) => m.status === 'active');

    if (method === 'POST' && route === '/tools/memory_add') {
      const m = { id: args.id, kind: args.kind, text: args.text, places: args.places, ref: `ref-${(n += 1)}`, status: 'active' };
      if (args.replaces) {
        const old = store.find((o) => o.ref === args.replaces);
        if (!old) return { status: 404, body: { detail: { code: 'not_found' } } };
        old.status = 'superseded';
        m.replaces = old.ref;
        m.places = m.places || old.places;
      }
      store.push(m);
      return { status: 200, body: { result: { id: m.id, ref: m.ref, updated: false } } };
    }
    if (method === 'POST' && route === '/tools/memory_recall') {
      let hits = active;
      if (args.repo) hits = hits.filter((m) => pinned(m, args.repo, args.files || []));
      const sources = hits.map((m) => source(m, store));
      if (bugs.leakOnFilesQuery && args.repo && args.files && args.query) {
        for (const old of store.filter((m) => m.status === 'superseded' && pinned(m, args.repo, args.files))) {
          sources.push({ ...source(old, store), tier: 'search' });
        }
      }
      return { status: 200, body: { result: { sources } } };
    }
    if (method === 'POST' && route === '/tools/memory_forget') {
      const i = store.findIndex((m) => m.id === args.id);
      if (i === -1) return { status: 404, body: { detail: { code: 'not_found' } } };
      store.splice(i, 1);
      return { status: 200, body: { result: { forgotten: true } } };
    }
    if (method === 'GET' && route === '/memories') {
      let items = active.map((m) => ({ id: m.id, title: m.text, text: m.text, kind: bugs.listKindNull ? null : m.kind }));
      if (params.get('kind')) items = items.filter((it) => it.kind === params.get('kind'));
      return { status: 200, body: { items } };
    }
    if (method === 'POST' && route === '/search') {
      return { status: 200, body: { results: active.map((m) => ({ id: m.id, text: m.text, kind: m.kind })) } };
    }
    return { status: 404, body: { detail: { code: 'not_found' } } };
  };
  return { reply, stores };
}
