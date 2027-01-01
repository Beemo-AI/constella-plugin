import { repoBadge, REPO_GUIDANCE } from '../../opencode/relevance.mjs';
import { deriveSessionHandoffId, normalizeSessionId } from './state.mjs';

// The text the hooks put in front of the AI. Short, plain, and always under a hard character cap.

export const START_CAP = 10000;
export const FILE_CAP = 1500;
const HANDOFF_CUT = 900;
const TITLE_CUT = 100;
const ITEM_CUT = 220;
const FILE_ITEM_CUT = 300;
const MORE_RESERVE = 110;
const NOTE_ORDER = ['file', 'repo', 'search'];

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/** One line: control characters and runs of spaces or newlines become one space. */
export function oneLine(text) {
  return String(text ?? '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
}

/** `text` as one line, cut to at most `max` characters with "…" at the end when cut. */
export function clip(text, max) {
  const t = oneLine(text);
  if (t.length <= max) return t;
  return `${t.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Like clip, but keeps single line breaks (for a handoff's Goal / Done / Next parts). */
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

/** A repo or branch name safe to place inside quotes in the text. */
function safeName(value, fallback) {
  const clean = oneLine(value).replace(/["\\`]/g, '').slice(0, 200);
  return clean || fallback;
}

/** "just now", "12 min ago", "3 h ago", "5 days ago", or a date for older things. '' when unknown. */
export function ageText(ms, now = Date.now()) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const seconds = Math.max(0, (now - ms) / 1000);
  if (seconds < 90) return 'just now';
  const minutes = seconds / 60;
  if (minutes < 60) return `${Math.round(minutes)} min ago`;
  const hours = minutes / 60;
  if (hours < 36) return `${Math.round(hours)} h ago`;
  const days = hours / 24;
  if (days < 60) return `${Math.round(days)} days ago`;
  return new Date(ms).toISOString().slice(0, 10);
}

/** When a recalled item last changed, in ms: updated_at_ms, else created, else source.at. */
function whenMs(src) {
  for (const value of [src.updated_at_ms, src.source_created_at_ms]) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const at = src.source && src.source.at;
  const parsed = typeof at === 'number' ? at : Date.parse(at || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Who saved a recalled item (an AI tool or a person), or ''. */
function whoSaved(src) {
  for (const value of [src.saved_by, src.created_by, src.source && src.source.app]) {
    if (typeof value === 'string' && value.trim()) return oneLine(value).slice(0, 60);
    if (value && typeof value === 'object' && typeof value.name === 'string') return oneLine(value.name).slice(0, 60);
  }
  return '';
}

/** "title: text" without saying the same words twice. */
function titleAndText(src, textMax) {
  const title = clip(src.title, TITLE_CUT);
  const badge = repoBadge(src);
  const text = clip(src.text, textMax);
  if (title && text && !text.toLowerCase().startsWith(title.replace(/…$/, '').toLowerCase())) return badge + `${title}: ${text}`;
  return badge + (text || title || '(no text)');
}

/** Keep sources that are objects with an id, first copy of each id only. */
function cleanSources(sources) {
  const seen = new Set();
  const out = [];
  for (const src of Array.isArray(sources) ? sources : []) {
    if (!src || typeof src !== 'object') continue;
    const id = typeof src.id === 'string' || typeof src.id === 'number' ? String(src.id) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ ...src, id });
  }
  return out;
}

/** Adds lines while they fit in `budget` characters. */
class Filler {
  constructor(budget) {
    this.budget = budget;
    this.lines = [];
    this.dropped = 0;
  }

  add(lines) {
    const size = lines.reduce((n, line) => n + line.length + 1, 0);
    if (size > this.budget) {
      this.dropped += 1;
      return false;
    }
    this.lines.push(...lines);
    this.budget -= size;
    return true;
  }
}

const ID_BAD_CHARS = /[^A-Za-z0-9._:@-]/g;
const ID_MAX = 128;

/**
 * Deterministic opaque per-session handoff ID (`handoff:<host>:<24-hex>` or fresh `task_` handle).
 * Never falls back to a shared branch name or placeholder like `"default"`.
 */
export function sessionHandoffId({ host = 'agents', sessionId = '', handle = '' } = {}) {
  return deriveSessionHandoffId({ host, sessionId, handle });
}

function resolveHandoffTarget({ handoffId: customId = '', host = 'agents', sessionId = '' } = {}) {
  const cleanSession = normalizeSessionId(sessionId);
  const cleanCustom = String(customId || '').trim().replace(ID_BAD_CHARS, '-').slice(0, ID_MAX);
  const id = cleanCustom || sessionHandoffId({ host, sessionId: cleanSession });
  return { id, sessionId: cleanSession };
}

function handoffArgsText({ id, sessionId, repo }) {
  const parts = ['kind="handoff"', `id="${safeName(id, 'handoff:agents:task')}"`];
  if (sessionId) parts.push(`session_id="${safeName(sessionId, '')}"`);
  if (repo) parts.push(`places=[{"repo": "${safeName(repo, 'owner/name')}"}]`);
  return parts.join(', ');
}

/** Format shared/source documents that changed more recently than memory has caught up with. */
function addSourceUpdates(fill, sourceUpdates) {
  const list = Array.isArray(sourceUpdates)
    ? sourceUpdates.filter((u) => u && typeof u === 'object' && (u.note_id || u.title))
    : [];
  if (!list.length) return;
  let first = true;
  const heading =
    'Updated shared documents (memory has not caught up yet; open with notes_read(note_id="<id>") before answering):';
  for (const upd of list.slice(0, 5)) {
    const id = oneLine(upd.note_id || '').slice(0, 128);
    const title = clip(upd.title || 'Untitled', TITLE_CUT);
    const box = oneLine(upd.box || '').slice(0, 48);
    const state = oneLine(upd.state || '').slice(0, 48);
    const held = Number.isFinite(Number(upd.held_back_memories)) && Number(upd.held_back_memories) > 0
      ? `${Number(upd.held_back_memories)} held back`
      : '';
    const meta = [box, state, held].filter(Boolean).join(', ');
    const why = clip(upd.why || '', ITEM_CUT);
    const line = `- ${title}${meta ? ` (${meta})` : ''}${why ? `: ${why}` : ''}${id ? `   [${id}]` : ''}`;
    if (fill.add(first ? [heading, line] : [line])) first = false;
  }
}

/** Format recent authorized personal handoff candidates as an explicit (non-auto-loaded) pick list. */
function addHandoffCandidates(fill, candidates, now) {
  const list = Array.isArray(candidates) ? candidates.filter((c) => c && typeof c === 'object') : [];
  if (!list.length) return;
  let first = true;
  const heading =
    'Recent personal handoffs (not auto-loaded; ask the user before resuming one, then call memory_read(entry_id="<ref>") to open it as read-only background and save your own session handoff rather than modifying the old one):';
  for (const cand of list.slice(0, 5)) {
    const ref = oneLine(cand.ref || cand.id || '').slice(0, 128);
    if (!ref) continue;
    const title = clip(cand.title || cand.snippet || 'Session handoff', TITLE_CUT);
    const repos = Array.isArray(cand.repos) && cand.repos.length
      ? `repos ${cand.repos.slice(0, 3).map((r) => oneLine(r)).join(', ')}`
      : '';
    const tool = oneLine(cand.saved_by || cand.tool || '').slice(0, 40);
    const age = ageText(Number(cand.updated_at_ms || 0) || Date.parse(cand.updated_at || ''), now);
    const legacy = cand.is_legacy ? 'legacy branch' : '';
    const meta = [repos, tool, age, legacy].filter(Boolean).join(', ');
    const line = `- ${title}${meta ? ` (${meta})` : ''}   [${ref}]`;
    if (fill.add(first ? [heading, line] : [line])) first = false;
  }
}

/** The line added after a compaction: save a handoff now if there is none yet. */
export function compactLine(repo, branch, { handoffId: customId = '', host = 'agents', sessionId = '' } = {}) {
  const target = resolveHandoffTarget({ handoffId: customId, host, sessionId });
  const args = handoffArgsText({ ...target, repo: repo || 'owner/name' });
  return `Context was just compacted. If a handoff for this session is not saved yet, save one now: memory_add(${args}, text="Goal: ... Done: ... Next: ... Open questions: ... Branch and key files: ...").`;
}

function scopeTag(src, showScope) {
  if (!showScope) return '';
  const raw = oneLine(src.scope_kind || src.box || src.box_label || src.scope || '');
  if (!raw) return '';
  const low = raw.toLowerCase();
  if (low === 'me' || low === 'personal') return '[personal] ';
  return `[team] `;
}

const CODING_GUIDANCE = REPO_GUIDANCE + ' Always pass places on a new save: places=[] means it is true everywhere. Treat implementation descriptions as historical observations that should be verified against the current code where relevant. Preserve architectural decisions and their rationale unless evidence indicates they have changed. Flag divergence. Label unconfirmed agent suggestions as suggestions. Resume only a matching task. For similar work, search by functionality and compare prior constraints and outcomes. In Done, include the initial state, what changed and what you verified. Keep untested work explicit.';

const BUILD_DOCS_LINE =
  'Integrating Constella into an app, code, custom agents, or API is separate from tracking memories across coding agents here (you) and collaborating with teammates — refer to https://www.constella.app/dev/docs (index: https://www.constella.app/dev/docs/llms.txt).';

function howToUse(
  repo,
  branch,
  saveTo,
  { recallScope = '', teamBox = '', handoffId: customId = '', host = 'agents', sessionId = '' } = {},
) {
  const r = safeName(repo, 'owner/name');
  const to = safeName(saveTo, 'me');
  const target = resolveHandoffTarget({ handoffId: customId, host, sessionId });
  const hoArgs = handoffArgsText({ ...target, repo: r });
  const userMemRule = 'When the user says "remember", "forget", "update", etc. about something not implementation-related, log/update/forget it in Constella (memory_add, replaces=<id>, or memory_forget). For Constella teams/invites, use the constella:team skill.';
  if (teamBox) {
    const scope = safeName(recallScope || `me+${teamBox}`, `me+${teamBox}`);
    return [
      `How to use: recall more with memory_recall(context_repos=["${r}"], scope="${scope}", query="..."). Save shared codebase decisions/rules/lessons/facts with memory_add(..., subject="<the one thing it is about, zero qualifiers>", places=[{"repo": "${r}", "path": "...", "function_name": "..."}], to="${to}") (omit path/function_name when broader; places=[] for global preferences). Keep personal preferences and notes to self in to="me". ${userMemRule}`,
      `Before stopping or switching tools, save this session's personal handoff: memory_add(${hoArgs}, text="Goal / Done / Next / Open questions / Branch and key files", to="me") (keep one summary per session even if repos or branches change; when explicitly resuming a prior handoff from another tool, treat it as read-only background and save your own session handoff instead of replacing it; pass to="${to}" only if asked to share with the team).`,
      CODING_GUIDANCE,
      BUILD_DOCS_LINE,
    ].join('\n');
  }
  return [
    `How to use: recall more with memory_recall(context_repos=["${r}"], query="..."). Save decisions with memory_add(kind="decision", subject="<the one thing it is about, zero qualifiers>", text="...", places=[{"repo": "${r}", "path": "...", "function_name": "..."}], to="${to}") (omit path/function_name when broader; places=[] for global preferences). ${userMemRule}`,
    `Before stopping or switching tools, save this session's personal handoff: memory_add(${hoArgs}, text="Goal / Done / Next / Open questions / Branch and key files", to="${to}"). Keep one summary per session even if repos or branches change; when explicitly resuming a prior handoff from another tool, treat it as read-only background and start a distinct handoff for this session without modifying or replacing the old one.`,
    CODING_GUIDANCE,
    BUILD_DOCS_LINE,
  ].join('\n');
}

/**
 * The session-start block: this session's handoff (or explicit candidate list), then rules, then decisions and notes for the repo.
 * Inputs: repo, branch, the recall `sources`, where saves go, whether this start follows a compaction.
 * Order inside each part is the server's (newest first). Items that do not fit the cap are left out and counted.
 */
export function startBlock({
  repo,
  branch,
  sources,
  sourceUpdates = [],
  handoffCandidates = [],
  handoffId: customHandoffId = '',
  host = 'agents',
  sessionId = '',
  saveTo = 'me',
  recallScope = '',
  teamBox = '',
  teamName = '',
  firstSeenNotice = '',
  teamSkippedNotice = '',
  linkNotice = '',
  appendix = [],
  compact = false,
  now = Date.now(),
  cap = START_CAP,
}) {
  const teamLabel = teamBox ? `, team: ${safeName(teamName || teamBox, teamBox)}` : '';
  const header = `Constella memory (repo: ${safeName(repo, 'unknown')}, branch: ${safeName(branch, 'unknown')}${teamLabel})`;
  const notice = oneLine(firstSeenNotice);
  const skippedNotice = oneLine(teamSkippedNotice);
  const linked = oneLine(linkNotice);
  const hoOpts = { handoffId: customHandoffId, host, sessionId };
  const extra = compact ? compactLine(repo, branch, hoOpts) : '';
  const footer = howToUse(repo, branch, saveTo, { recallScope, teamBox, ...hoOpts });
  const tail = Array.isArray(appendix) ? appendix : [];
  const fixed =
    header.length +
    1 +
    (notice ? notice.length + 1 : 0) +
    (skippedNotice ? skippedNotice.length + 1 : 0) +
    (linked ? linked.length + 1 : 0) +
    (extra ? extra.length + 1 : 0) +
    tail.reduce((n, line) => n + line.length + 1, 0) +
    footer.length +
    MORE_RESERVE;
  const fill = new Filler(cap - fixed);
  const showScope = Boolean(teamBox);

  const list = cleanSources(sources);
  const handoff = list.find((s) => s.tier === 'handoff');
  const rules = list.filter((s) => s.tier === 'rule');
  // Notes pinned to files first, then whole-repo notes, then search hits; server order inside each tier.
  const rank = (s) => NOTE_ORDER.indexOf(s.tier) + 1 || NOTE_ORDER.length + 1;
  const notes = list
    .filter((s) => s.tier !== 'rule' && s.tier !== 'handoff')
    .map((s, i) => ({ s, i }))
    .sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i)
    .map(({ s }) => s);

  if (handoff) {
    const about = [scopeTag(handoff, showScope).trim().replace(/^\[|\]$/g, ''), whoSaved(handoff), ageText(whenMs(handoff), now), repoBadge(handoff).trim(), `id ${handoff.id}`].filter(Boolean).join(', ');
    const text = clipLines(handoff.text || handoff.title, HANDOFF_CUT);
    fill.add([`Last handoff (${about}): ${text}`]);
  }
  for (const [heading, items] of [['Rules:', rules], ['Decisions and notes:', notes]]) {
    let first = true;
    for (const src of items) {
      // Name the tool that saved it, so the reader knows whose decision it is before changing it.
      const who = whoSaved(src);
      const badge = scopeTag(src, showScope);
      const line = `- ${badge}${titleAndText(src, ITEM_CUT)}   [${src.id}]${who ? ` (saved by ${who})` : ''}`;
      if (fill.add(first ? [heading, line] : [line])) first = false;
    }
  }
  addSourceUpdates(fill, sourceUpdates);
  addHandoffCandidates(fill, handoffCandidates, now);
  if (
    !list.length &&
    !(Array.isArray(handoffCandidates) && handoffCandidates.length) &&
    !(Array.isArray(sourceUpdates) && sourceUpdates.length)
  ) {
    fill.add(['No saved handoff, rules or decisions for this repo yet.']);
  }

  const out = [header];
  if (notice) out.push(notice);
  if (skippedNotice) out.push(skippedNotice);
  if (linked) out.push(linked);
  if (extra) out.push(extra);
  out.push(...fill.lines);
  if (fill.dropped) {
    const scopeArg = teamBox ? `, scope="${safeName(recallScope || `me+${teamBox}`, `me+${teamBox}`)}"` : '';
    out.push(`(${fill.dropped} more not shown here; memory_recall(context_repos=["${safeName(repo, 'owner/name')}"]${scopeArg}, mode="start") lists them.)`);
  }
  out.push(...tail);
  out.push(footer);
  return out.join('\n').slice(0, cap);
}

// ---------------------------------------------------------------------------------------------------------
// Other repos. Each repo has its own memory box, read fresh from its own .constella.json by the caller:
// personal ("me"), or one team. The text always gives each repo's OWN load call and save target, so the AI
// never carries one repo's box over to another.

const LIST_CAP_NO_REPO = 3200;
const LIST_CAP_SIBLINGS = 1500;
const SUMMARY_SHOWN = 140;

/** "team Acme" or "personal". `box` is { shared, team, teamName }. */
export function boxLabel(box) {
  if (!box || !box.shared) return 'personal';
  return box.teamName ? `team ${safeName(box.teamName, box.team)}` : safeName(box.team, 'team');
}

/** The call that loads a repo's handoff and standing rules: memory_recall(context_repos=[...], [scope=...,] mode="start"). */
export function loadCall(repo, box) {
  const scope = box && box.shared ? `, scope="${safeName(box.recallScope, 'me')}"` : '';
  return `memory_recall(context_repos=["${safeName(repo, 'owner/name')}"]${scope}, mode="start")`;
}

/** Where saves about a repo go: its .constella.json save target for a team repo, else "me". */
function saveTarget(box) {
  return box && box.shared ? safeName(box.saveTo || box.team, 'me') : 'me';
}

/**
 * Two lines for one repo: what it is (box, folder, description from its own files), then how to load it
 * (and, when `withSave`, where its saves go). `row` is { repo, dir, box, profile }.
 */
export function repoLines(row, { withSave = true } = {}) {
  const p = (row && row.profile) || {};
  const stack = Array.isArray(p.stack) ? p.stack.slice(0, 3).map((x) => oneLine(x)).join(', ') : '';
  const areas = Array.isArray(p.areas) && p.areas.length ? `parts: ${p.areas.slice(0, 6).map((x) => oneLine(x)).join(', ')}` : '';
  const about = [clip(p.summary, SUMMARY_SHOWN), stack, areas].filter(Boolean).join(' · ');
  const head = `- ${safeName(row.repo, 'unknown')} (${boxLabel(row.box)}; folder ${oneLine(row.dir)})${about ? `: ${about}` : ''}`;
  const how = `  load: ${loadCall(row.repo, row.box)}${withSave ? ` · save: to="${saveTarget(row.box)}"` : ''}`;
  return [head, how];
}

/** Lines for a list of repos under `heading`, kept under `cap` characters; '' lines when there are none. */
function repoSection(heading, rows, cap, opts) {
  const fill = new Filler(cap - heading.length - 1 - MORE_RESERVE);
  for (const row of rows) fill.add(repoLines(row, opts));
  if (!fill.lines.length) return [];
  const out = [heading, ...fill.lines];
  if (fill.dropped) out.push(`(${fill.dropped} more repos not listed.)`);
  return out;
}

/**
 * Inside a team repo: the other repos of the SAME team on this machine. Never repos of another team and never
 * personal ones, so a team session does not pick up memory it should not carry. [] when there are none.
 */
export function siblingSection(rows, { cap = LIST_CAP_SIBLINGS } = {}) {
  return repoSection(
    'Other repos of this team on this machine (same team box; each keeps its own repo name; load one before working in it):',
    rows,
    cap,
    { withSave: false },
  );
}

/** The note shown when this repo is linked to a team in another folder of this machine, but not in this one. */
export function linkElsewhereNotice(repo, box, dir) {
  return `Note: ${safeName(repo, 'this repo')} is linked to ${boxLabel(box)} in another folder (${oneLine(dir)}) but not in this one, so only personal memory loads here. To use the team's memory here too, commit that folder's .constella.json (or run "constella team link" here).`;
}

/**
 * The session-start block when the session is not inside a git repo (a home folder, a folder of repos, a
 * notes folder). Shows the handoff, rules and notes from a `mode="start"` recall, then the repos on this
 * machine with each one's own load call and save target.
 */
export function noRepoStartBlock({
  folder,
  sources,
  sourceUpdates = [],
  handoffCandidates = [],
  handoffId: customHandoffId = '',
  host = 'agents',
  sessionId = '',
  rows = [],
  box = null,
  compact = false,
  now = Date.now(),
  cap = START_CAP,
}) {
  const teamLabel = box && box.shared ? `, ${boxLabel(box)}` : '';
  const header = `Constella memory (no git repo here: ${safeName(folder, 'this folder')}${teamLabel})`;
  const list = repoSection(
    'Repos on this machine. Each has its own memory box: when you work in one, use ITS load call and ITS save target, never another repo\'s. The descriptions come from each repo\'s own files:',
    rows,
    LIST_CAP_NO_REPO,
    { withSave: true },
  );
  if (!list.length) list.push('No repos seen on this machine yet. Use verified local or remote targets. Load them with memory_recall(context_repos=["owner/name"], mode="start").');
  const userMemRule = 'When the user says "remember", "forget", "update", etc. about something not implementation-related, log/update/forget it in Constella (memory_add, replaces=<id>, or memory_forget). For Constella teams/invites, use the constella:team skill.';
  const target = resolveHandoffTarget({ handoffId: customHandoffId, host, sessionId });
  const hoArgs = handoffArgsText({ ...target, repo: '<repo>' });
  const footer = [
    `How to use: before working in a repo, load it once with its load call above (mode="start" brings its handoff and standing rules; a call with only query= brings search hits, not rules), then search with memory_recall(context_repos=[...], query="...") and that repo's scope. Save a decision about a repo with subject="<the one thing it is about, zero qualifiers>" and places=[{"repo": "<repo>", "path": "...", "function_name": "..."}] (omit path/function_name when broader; one place per repo for cross-repo contracts) and THAT repo's save target. Global preferences use places=[] and to="me". ${userMemRule}`,
    `Before stopping or switching tools, save one personal handoff for this session (listing each affected repo in places): memory_add(${hoArgs}, text="Goal / Done / Next / Open questions / Branch and key files", to="me").`,
    CODING_GUIDANCE,
    BUILD_DOCS_LINE,
  ].join('\n');
  const extra = compact ? 'Context was just compacted. If a handoff for this session is not saved yet, save one now (see below).' : '';
  const fixed =
    header.length + 1 + (extra ? extra.length + 1 : 0) + list.reduce((n, l) => n + l.length + 1, 0) + footer.length + MORE_RESERVE;
  const fill = new Filler(cap - fixed);
  const items = cleanSources(sources);
  const handoff = items.find((s) => s.tier === 'handoff');
  const rules = items.filter((s) => s.tier === 'rule');
  const notes = items.filter((s) => s.tier !== 'rule' && s.tier !== 'handoff');
  const showScope = Boolean(box && box.shared);
  if (handoff) {
    const about = [whoSaved(handoff), ageText(whenMs(handoff), now), repoBadge(handoff).trim(), `id ${handoff.id}`].filter(Boolean).join(', ');
    fill.add([`Last handoff (${about}): ${clipLines(handoff.text || handoff.title, HANDOFF_CUT)}`]);
  }
  for (const [heading, group] of [['Rules:', rules], ['Recent decisions and notes:', notes]]) {
    let first = true;
    for (const src of group) {
      const who = whoSaved(src);
      const line = `- ${scopeTag(src, showScope)}${titleAndText(src, ITEM_CUT)}   [${src.id}]${who ? ` (saved by ${who})` : ''}`;
      if (fill.add(first ? [heading, line] : [line])) first = false;
    }
  }
  addSourceUpdates(fill, sourceUpdates);
  addHandoffCandidates(fill, handoffCandidates, now);
  const out = [header];
  if (extra) out.push(extra);
  out.push(...fill.lines);
  if (fill.dropped) out.push(`(${fill.dropped} more not shown here; memory_recall(mode="start") lists them.)`);
  out.push(...list, footer);
  return out.join('\n').slice(0, cap);
}

/** The fallback when the start recall failed outside a repo: the local repo list still helps. */
export function noRepoFallbackBlock({ folder, rows = [] }) {
  const lines = [
    `Constella memory is connected (no git repo here: ${safeName(folder, 'this folder')}), but the last handoff and rules were not loaded automatically. Call memory_recall(mode="start") to load them.`,
  ];
  lines.push(
    ...repoSection('Repos on this machine (each has its own memory box; use ITS load call and ITS save target):', rows, LIST_CAP_NO_REPO, { withSave: true }),
  );
  lines.push(`${CODING_GUIDANCE} ${BUILD_DOCS_LINE}`);
  return lines.join('\n');
}

export const CROSS_CAP = 3000;

/**
 * Before the first edit in a repo whose memory this session has not loaded yet (a session that started in
 * another repo or outside git): that repo's handoff, rules and pinned notes, with ITS box and save target.
 */
export function crossRepoBlock({ repo, box, files, sources, now = Date.now(), cap = CROSS_CAP }) {
  const r = safeName(repo, 'unknown');
  const scope = box && box.shared ? ` and searches about it use scope="${safeName(box.recallScope, 'me')}"` : '';
  const header = `Constella memory for ${r} (${boxLabel(box)}), loaded before the first edit in this repo in this session. Saves about ${r} go to to="${saveTarget(box)}"${scope}; never use another repo's box for it.`;
  const fill = new Filler(cap - header.length - 1 - MORE_RESERVE);
  const items = cleanSources(sources);
  const handoff = items.find((s) => s.tier === 'handoff');
  const rules = items.filter((s) => s.tier === 'rule');
  const rank = (s) => NOTE_ORDER.indexOf(s.tier) + 1 || NOTE_ORDER.length + 1;
  const notes = items
    .filter((s) => s.tier !== 'rule' && s.tier !== 'handoff')
    .map((s, i) => ({ s, i }))
    .sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i)
    .map(({ s }) => s);
  if (handoff) {
    const about = [whoSaved(handoff), ageText(whenMs(handoff), now), repoBadge(handoff).trim(), `id ${handoff.id}`].filter(Boolean).join(', ');
    fill.add([`Last handoff (${about}): ${clipLines(handoff.text || handoff.title, 500)}`]);
  }
  const where = files.length === 1 ? `${files[0]} and this repo` : 'these files and this repo';
  for (const [heading, group] of [['Rules:', rules], [`Pinned to ${where}:`, notes]]) {
    let first = true;
    for (const src of group) {
      const who = whoSaved(src);
      const line = `- ${titleAndText(src, ITEM_CUT)}   [${src.id}]${who ? ` (saved by ${who})` : ''}`;
      if (fill.add(first ? [heading, line] : [line])) first = false;
    }
  }
  if (!items.length) fill.add(['Nothing saved for this repo yet.']);
  const out = [header, ...fill.lines];
  if (fill.dropped) out.push(`(${fill.dropped} more: ${loadCall(repo, box)}.)`);
  return out.join('\n').slice(0, cap);
}

/** The short text used when memory could not be loaded (no key, no network, an error, too slow). */
export function fallbackBlock({
  repo,
  branch,
  compact = false,
  handoffId: customHandoffId = '',
  host = 'agents',
  sessionId = '',
  recallScope = '',
  teamBox = '',
  saveTo = 'me',
  teamName = '',
}) {
  const r = safeName(repo, 'owner/name');
  const teamLabel = teamBox ? `, team: ${safeName(teamName || teamBox, teamBox)}` : '';
  const hoOpts = { handoffId: customHandoffId, host, sessionId };
  const target = resolveHandoffTarget(hoOpts);
  const hoArgs = handoffArgsText({ ...target, repo: r });
  const sidArg = target.sessionId ? `, session_id="${safeName(target.sessionId, '')}"` : '';
  const lines = [
    `Constella memory is connected for this repo (repo: ${r}, branch: ${safeName(branch, 'unknown')}${teamLabel}), but its saved rules, decisions and last handoff were not loaded automatically.`,
  ];
  const userMemRule = 'When the user says "remember", "forget", "update", etc. about something not implementation-related, log/update/forget it in Constella (memory_add, replaces=<id>, or memory_forget). For Constella teams/invites, use the constella:team skill.';
  if (teamBox) {
    const scope = safeName(recallScope || `me+${teamBox}`, `me+${teamBox}`);
    const to = safeName(saveTo || teamBox, teamBox);
    lines.push(`Before starting, call memory_recall(repo="${r}", scope="${scope}", files=[the files you expect to touch], mode="start"${sidArg}) to load them.`);
    lines.push(
      `Save shared codebase decisions with memory_add(..., places=[{"repo": "${r}"}], to="${to}") (keep personal preferences in to="me"), and before stopping or switching tools a personal session handoff: memory_add(${hoArgs}, text="Goal / Done / Next / Open questions / Branch and key files", to="me"). ${userMemRule}`,
    );
  } else {
    lines.push(`Before starting, call memory_recall(repo="${r}", files=[the files you expect to touch], mode="start"${sidArg}) to load them.`);
    lines.push(
      `Save new decisions with memory_add(..., places=[{"repo": "${r}"}]), and before stopping or switching tools a personal session handoff: memory_add(${hoArgs}, text="Goal / Done / Next / Open questions / Branch and key files"). ${userMemRule}`,
    );
  }
  lines.push(`${CODING_GUIDANCE} ${BUILD_DOCS_LINE}`);
  if (compact) lines.push(compactLine(repo, branch, hoOpts));
  return lines.join('\n');
}

/**
 * The block shown before a file edit: rules and decisions pinned to these files or their folders.
 * Inputs: the repo-relative files, the repo, and the `file`-tier sources not shown before.
 */
export function fileBlock({ files, repo, sources, now = Date.now(), cap = FILE_CAP }) {
  const list = cleanSources(sources);
  const where = files.length === 1 ? `${files[0]} or its folders` : 'the files being edited';
  const header = `Constella memory pinned to ${where} (repo: ${safeName(repo, 'unknown')}), saved by the user or their AI tools:`;
  const fill = new Filler(cap - header.length - 1 - MORE_RESERVE);
  for (const src of list) {
    const about = [whoSaved(src), ageText(whenMs(src), now)].filter(Boolean).join(', ');
    fill.add([`- ${titleAndText(src, FILE_ITEM_CUT)}   [${src.id}]${about ? ` (${about})` : ''}`]);
  }
  const out = [header, ...fill.lines];
  if (fill.dropped) out.push(`(${fill.dropped} more: memory_recall(repo="${safeName(repo, 'owner/name')}", files=[...]).)`);
  return out.join('\n').slice(0, cap);
}

/** What the PreCompact hook asks the summary to keep. */
export function compactInstructions() {
  return [
    'In the summary, keep: the decisions made and why, what is done, what is next, the open questions, and the branch, affected repos and key files for each decision.',
    'Also say whether a Constella handoff (memory_add with kind="handoff") was saved for this work yet.',
  ].join('\n');
}
