import { repoBadge, REPO_GUIDANCE } from './relevance.mjs';

// Prompt-cache-safe formatting for OpenCode v2 context injection.
//
// Design rules:
// - The session-start block is computed ONCE per session and pushed identically on every turn so
//   provider prompt caching stays warm.
// - It shows every memory the server sent, in full: a cut or missing one is one the agent does not know about.
// - The recall on every turn stays small (`TURN_CAP`), because each message adds another one.
// - Works identically for coding repos (repo/files) and non-code teams (role/client/task/topic).

// A safety stop, not a size to aim for: one memory may hold 100,000 characters, and a start text larger than the
// model's window fails every call of the session. About 50,000 tokens, or 500 memories of 300 characters. In UTF-8
// bytes, because those follow tokens more closely than characters do: a Japanese character is about one token.
export const START_CAP = 200000;
export const TURN_CAP = 1200;
// The short form of a memory, for the recall on every turn and for a start text that would pass START_CAP.
const HANDOFF_CUT = 900;
const TITLE_CUT = 100;
const ITEM_CUT = 220;
const INDEX_CUT = 180;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** Collapse control characters and whitespace into a single line. */
export function oneLine(text) {
  return String(text ?? '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
}

/** Clip text to a single line of at most `max` characters. */
export function clip(text, max) {
  const t = oneLine(text);
  if (t.length <= max) return t;
  return `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Keep single newlines (useful for handoff sections), clipped to `max`. */
function clipLines(text, max) {
  const t = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  if (t.length <= max) return t;
  return `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function whoSaved(src) {
  const actor = src && typeof src.actor === 'object' ? src.actor : null;
  if (actor) {
    const parts = [actor.person, actor.agent].filter((v) => typeof v === 'string' && v.trim());
    if (parts.length) return oneLine(parts.join(' via ')).slice(0, 60);
  }
  for (const val of [src?.saved_by, src?.created_by, src?.source?.app]) {
    if (typeof val === 'string' && val.trim()) return oneLine(val).slice(0, 60);
    if (val && typeof val === 'object' && typeof val.name === 'string') return oneLine(val.name).slice(0, 60);
  }
  return '';
}

function scopeBadge(src) {
  const s = oneLine(src?.scope_label || src?.scope_kind || src?.scope || src?.box_label || src?.reach || '');
  if (!s) return '';
  if (s === 'me' || s === 'personal') return 'personal';
  return s.slice(0, 32);
}

/** "title: text" without saying the same words twice, in full unless `textMax` asks for the short form. */
function titleAndText(src, textMax = Infinity) {
  const title = clip(src?.title, textMax === Infinity ? Infinity : TITLE_CUT);
  const text = clip(src?.text, textMax);
  if (title && text && !text.toLowerCase().startsWith(title.replace(/…$/, '').toLowerCase())) {
    return repoBadge(src) + `${title}: ${text}`;
  }
  return repoBadge(src) + (text || title || '(no text)');
}

/** Each memory once. A text the server shortened (`truncated`) ends in "…", like one shortened here. */
function cleanSources(sources) {
  const seen = new Set();
  const out = [];
  for (const src of Array.isArray(sources) ? sources : []) {
    if (!src || typeof src !== 'object') continue;
    const id = typeof src.id === 'string' || typeof src.id === 'number' ? String(src.id) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ ...src, id, text: src.truncated === true ? `${src.text}…` : src.text });
  }
  return out;
}

const byteLength = (text) => Buffer.byteLength(text, 'utf8');

/** Adds lines while they fit in `budget`, counted in characters unless `measure` says otherwise. */
class BudgetLines {
  constructor(budget, measure = (line) => line.length) {
    this.budget = budget;
    this.measure = measure;
    this.lines = [];
    this.dropped = 0;
  }

  size(lines) {
    return lines.reduce((n, line) => n + this.measure(line) + 1, 0);
  }

  add(lines) {
    const size = this.size(lines);
    if (size > this.budget) {
      this.dropped += 1;
      return false;
    }
    this.lines.push(...lines);
    this.budget -= size;
    return true;
  }
}

const CODING_GUIDANCE = '- ' + REPO_GUIDANCE + ' For coding work, check the task and branch before resuming. Treat implementation descriptions as historical observations that should be verified against the current code where relevant. Preserve architectural decisions and their rationale unless evidence indicates they have changed. Flag divergence. Label unconfirmed agent suggestions as suggestions. Resume only a matching task. For similar work, search by functionality and compare prior constraints and outcomes. Save one personal per-session handoff with the starting state, changes, checks, next step and open questions; when explicitly resuming a prior handoff from another tool or session, treat it as read-only background and start a distinct handoff for this session without modifying or replacing the old one.';

const BUILD_DOCS_GUIDANCE =
  '- Integrating Constella into an app, code, custom agents, or API is separate from tracking memories across coding agents here (you) and collaborating with teammates — refer to https://www.constella.app/dev/docs (index: https://www.constella.app/dev/docs/llms.txt).';

/**
 * Format the static session-start memory block (`<constella-memory>...</constella-memory>`): every memory of
 * `result`, in full. When that would pass START_CAP, the last long ones are shortened first.
 * Returns `{ text, shownIds }` so later turn recalls can skip already-shown memory IDs.
 */
export function formatStartBlock(result, { workspaceId = '', repo = '', recallMode = 'hybrid' } = {}) {
  const sources = cleanSources(result?.sources);
  const shownIds = new Set();

  const headerParts = ['<constella-memory>'];
  const scopeLabel = [
    repo ? `repo="${oneLine(repo)}"` : null,
    workspaceId ? `workspace="${oneLine(workspaceId)}"` : null,
  ].filter(Boolean).join(' ');
  headerParts.push(scopeLabel ? `Constella memory loaded (${scopeLabel}).` : 'Constella memory loaded.');

  const guidance = [
    'Memory tools:',
    '- Call `constella_recall` whenever the user asks about past work, people, clients, roles, decisions, or preferences not shown below.',
    '- Call `constella_read` with an entry `id` to read a full structured memory entry, or with a user-selected personal handoff `id` to open it as read-only background.',
    '- Call `constella_fetch` with an item `id` to read the rest of a memory that ends in "…".',
    '- Call `constella_save` to save durable rules, decisions, preferences, or a session handoff. Send a `subject` (the ONE thing it is about, by its own name with zero qualifiers: "Osprey", never "Osprey Payments"), the decision with its reason, and explicit `places` (`[]` for global preferences, canonical `{repo, path, function_name}` for code with `path`/`function_name` paired with `repo`, or `{kind, key}` for non-code). Use `scope="me"` for personal notes and `scope="workspace"` ONLY for facts meant for the whole team.',
    '- Call `constella_forget` to remove a personal memory or retire a workspace memory by `id`.',
    '- When the user says "remember", "forget", "update", etc. about something not implementation-related, log, update, or remove it in Constella (`constella_save` with `replaces=<id>` to update, or `constella_forget`).',
    CODING_GUIDANCE,
    BUILD_DOCS_GUIDANCE,
  ];
  if (recallMode === 'every_turn') {
    guidance.push('- Automatic per-turn recall is enabled; still call `constella_recall` for targeted or multi-entity lookups.');
  }
  const footer = ['', ...guidance, '</constella-memory>'];

  const overhead = byteLength(headerParts.join('\n')) + byteLength(footer.join('\n')) + 120;
  const filler = new BudgetLines(START_CAP - overhead, byteLength);

  const candidates = Array.isArray(result?.handoff_candidates)
    ? result.handoff_candidates.filter((c) => c && typeof c === 'object' && (c.ref || c.id))
    : [];
  const sourceUpdates = Array.isArray(result?.source_updates)
    ? result.source_updates.filter((u) => u && typeof u === 'object' && (u.note_id || u.title))
    : [];

  if (!sources.length && !candidates.length && !sourceUpdates.length) {
    filler.add(['', '(No prior memories matched this session start.)']);
    return {
      text: [...headerParts, ...filler.lines, ...footer].join('\n'),
      shownIds,
    };
  }

  // Only `tier === 'handoff'` (this session's own handoff) renders as Last Handoff;
  // ordinary handoff items or pick-list candidates are never auto-loaded as Last Handoff.
  const handoffs = sources.filter((s) => s.tier === 'handoff');
  const rules = sources.filter((s) => (s.tier === 'rule' || s.kind === 'rule') && !handoffs.includes(s));
  const indexItems = sources.filter((s) => s.tier === 'index' && !handoffs.includes(s) && !rules.includes(s));
  const notes = sources.filter((s) => !handoffs.includes(s) && !rules.includes(s) && !indexItems.includes(s));

  const rows = [];
  const [h] = handoffs;
  if (h) {
    const meta = [scopeBadge(h), repoBadge(h).trim(), whoSaved(h)].filter(Boolean).join(' · ');
    const text = h.text || h.title;
    rows.push({
      id: h.id,
      heading: `## Last Handoff${meta ? ` (${meta})` : ''} [id:${h.id}]`,
      full: clipLines(text, Infinity),
      short: clipLines(text, HANDOFF_CUT),
    });
  }
  const addRows = (memories, heading, metaOf, shortMax) => {
    for (const m of memories) {
      const line = (textMax) => `- [${metaOf(m)}] ${titleAndText(m, textMax)} [id:${m.id}]`;
      rows.push({ id: m.id, heading, full: line(Infinity), short: line(shortMax) });
    }
  };
  const origin = (m) => [scopeBadge(m), whoSaved(m)].filter(Boolean).join(' · ');
  const kindOf = (m) => oneLine(m.kind || 'memory');
  addRows(rules, '## Rules', (m) => ['rule', origin(m)].filter(Boolean).join(', '), ITEM_CUT);
  addRows(notes, '## Relevant Context', (m) => [kindOf(m), origin(m)].filter(Boolean).join(' · '), ITEM_CUT);
  addRows(indexItems, '## Memory Index (a text here may be a summary; call constella_fetch with its id for all of it)', kindOf, INDEX_CUT);

  // A row stays in full only while the short form of every later one still fits: a few very long memories, such as
  // saved documents, never push out the short ones behind them.
  let later = filler.size(rows.map((row) => row.short));
  let heading = '';
  for (const row of rows) {
    later -= filler.size([row.short]);
    const above = row.heading === heading ? [] : ['', row.heading];
    const fits = filler.size([...above, row.full]) + later <= filler.budget;
    if (filler.add([...above, fits ? row.full : row.short])) {
      heading = row.heading;
      shownIds.add(row.id);
    }
  }

  if (sourceUpdates.length) {
    let headingAdded = false;
    for (const upd of sourceUpdates.slice(0, 5)) {
      const id = oneLine(upd.note_id || '').slice(0, 128);
      const title = clip(upd.title || 'Untitled', TITLE_CUT);
      const box = oneLine(upd.box || '').slice(0, 48);
      const state = oneLine(upd.state || '').slice(0, 48);
      const held = Number.isFinite(Number(upd.held_back_memories)) && Number(upd.held_back_memories) > 0
        ? `${Number(upd.held_back_memories)} held back`
        : '';
      const meta = [box, state, held].filter(Boolean).join(' · ');
      const why = clip(upd.why || '', ITEM_CUT);
      const bullet = `- ${title}${meta ? ` (${meta})` : ''}${why ? `: ${why}` : ''}${id ? ` [id:${id}]` : ''}`;
      const block = headingAdded
        ? [bullet]
        : ['', '## Updated Shared Documents (memory has not caught up yet; open with notes_read before answering)', bullet];
      if (filler.add(block)) {
        headingAdded = true;
      }
    }
  }

  if (candidates.length) {
    let headingAdded = false;
    for (const c of candidates.slice(0, 5)) {
      const ref = oneLine(c.ref || c.id || '').slice(0, 128);
      if (!ref) continue;
      const title = clip(c.title || c.snippet || 'Session handoff', TITLE_CUT);
      const repos = Array.isArray(c.repos) && c.repos.length
        ? `repos ${c.repos.slice(0, 3).map((r) => oneLine(r)).join(', ')}`
        : '';
      const tool = oneLine(c.saved_by || c.tool || '').slice(0, 40);
      const when = oneLine(c.updated_at || '').slice(0, 24);
      const legacy = c.is_legacy ? 'legacy branch' : '';
      const meta = [repos, tool, when, legacy].filter(Boolean).join(' · ');
      const bullet = `- ${title}${meta ? ` (${meta})` : ''} [id:${ref}]`;
      const block = headingAdded
        ? [bullet]
        : ['', '## Recent Personal Handoffs (not auto-loaded; ask before resuming, then call constella_read with id to open as read-only background)', bullet];
      if (filler.add(block)) {
        headingAdded = true;
      }
    }
  }

  // `more` is the server saying that it held some back too, so what was dropped here is only a part.
  if (filler.dropped > 0 || result?.more === true) {
    const count = filler.dropped > 0 ? `${filler.dropped}${result?.more === true ? '+' : ''} more` : 'More';
    filler.lines.push(`(${count} memories omitted; call constella_recall to search.)`);
  }

  return {
    text: [...headerParts, ...filler.lines, ...footer].join('\n'),
    shownIds,
  };
}

/**
 * Fallback instructions block when session-start recall is disabled (`recallMode="tools"`),
 * no token is configured, or the API call fails/times out.
 */
export function formatFallbackBlock({ workspaceId = '' } = {}) {
  const wsLine = workspaceId ? ` Active workspace: "${oneLine(workspaceId)}".` : '';
  return [
    '<constella-memory>',
    `Constella memory tools are available.${wsLine}`,
    '- Call `constella_recall` at the start of work or whenever past context, rules, people, or decisions may help.',
    '- Call `constella_fetch` with an item `id` to read the full body of a recalled memory.',
    '- Call `constella_save` to save durable rules, decisions, preferences, or handoffs with a `subject` (the thing itself: "Osprey", never "Osprey Payments") and explicit `places` (`[]` for global preferences, `{repo, path, function_name}` for code, `{kind, key}` for non-code; `scope="me"` for personal, `scope="workspace"` only when shared with the team).',
    '- Call `constella_forget` to remove a personal memory or retire a workspace memory by `id`.',
    '- When the user says "remember", "forget", "update", etc. about something not implementation-related, log, update, or remove it in Constella (`constella_save` with `replaces=<id>` to update, or `constella_forget`).',
    CODING_GUIDANCE,
    BUILD_DOCS_GUIDANCE,
    '</constella-memory>',
  ].join('\n');
}

/**
 * Format dynamic per-turn recall hits (`<constella-turn-recall>`) for `recallMode="every_turn"`
 * or file-edit recall. Skips any IDs already present in `skipIds`. Returns '' when nothing new matches.
 */
export function formatTurnRecallBlock(result, { skipIds = new Set(), label = 'Turn recall' } = {}) {
  const sources = cleanSources(result?.sources).filter((s) => !skipIds.has(s.id));
  if (!sources.length) return { text: '', addedIds: [] };

  const header = [`<constella-turn-recall>`, `${oneLine(label)}:`];
  const footer = ['</constella-turn-recall>'];
  const filler = new BudgetLines(TURN_CAP - header.join('\n').length - footer.join('\n').length - 2);
  const addedIds = [];

  for (const src of sources.slice(0, 6)) {
    const kind = oneLine(src.kind || 'memory');
    const scope = scopeBadge(src);
    const meta = [kind, scope].filter(Boolean).join(' · ');
    const line = `- [${meta}] ${titleAndText(src, ITEM_CUT)} [id:${src.id}]`;
    if (filler.add([line])) {
      addedIds.push(src.id);
    }
  }

  if (!addedIds.length) return { text: '', addedIds: [] };
  return {
    text: [...header, ...filler.lines, ...footer].join('\n'),
    addedIds,
  };
}
