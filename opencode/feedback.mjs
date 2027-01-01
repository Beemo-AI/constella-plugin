// This module ships both with the hooks and in OpenCode's self-contained install.
const SCOPE = /^(?:me|team:[A-Za-z0-9._-]{1,80})$/;
const ID = /^[A-Za-z0-9._:@-]{1,128}$/;
const valid = (value, re) => typeof value === 'string' && re.test(value);

export const REPORT_MEMORY = 'When you use a memory, add a short line like “From Constella — found a decision to use pnpm.” Only after a confirmed save say “Saved preference to Constella — short replies.” Use the real kind and a safe summary. Skip unused hits. Pending or failed writes are unsaved.';

export function conflictGuidance(prefix = 'memory') {
  const confirm = prefix === 'constella' ? ', confirm=true' : '';
  return `For a relevant open_disputes/openDisputes item with status=open, call ${prefix}_conflicts with its exact conflict_scope and dispute_id/disputeId or conflict_id. If still open ask “Found conflict — [held] or [competing]? Which should I keep?” Show both options and any team impact. Only on a clear pick and can_resolve=true call ${prefix}_resolve with the same scope, conflict_id, choice_token and resolution=keep_held or adopt_competing${confirm}. If stale, recheck and ask again. Confirm only status=resolved. Hide IDs and tokens. A close match alone proves neither save nor conflict.`;
}

/** Validate the same explicit choice in the CLI and OpenCode. Approval is a Platform envelope field. */
export function conflictCall(command, input = {}) {
  const { scope, conflict_id, resolution, choice_token, confirm } = input;
  if (!valid(scope, SCOPE)) return { error: 'Use the exact conflict scope, me or team:<id>.' };
  if ((command === 'resolve' || conflict_id !== undefined) && !valid(conflict_id, ID)) {
    return { error: 'Use the conflict_id from the open conflict.' };
  }
  if (command === 'conflicts') {
    return { name: 'memory_conflicts', args: conflict_id ? { scope, conflict_id } : { scope } };
  }
  if (confirm !== true || !['keep_held', 'adopt_competing'].includes(resolution) || !valid(choice_token, /^\S+$/)) {
    return { error: 'Get both options first. A clear user choice, its choice_token and explicit confirmation are required.' };
  }
  return { name: 'memory_resolve', args: { scope, conflict_id, resolution, choice_token }, approved: true };
}

/** Match conflict pointers to the same code places that were used for a recall. */
export function conflictRepos(args) {
  if (args.repo) return [args.repo];
  const repos = Array.isArray(args.context_repos) ? args.context_repos : [];
  const places = Array.isArray(args.places) ? args.places : [];
  return [...repos, ...places.map(place => place?.repo).filter(Boolean)];
}

/** Only use structured pointers. Never copy reasons, options or user text into a tool instruction. */
export function conflictHints(sources, { allowedScope = 'me', repos = [], seen = new Set(), prefix = 'memory' } = {}) {
  const hints = [];
  for (const source of sources) {
    const item = source?.metadata?.open_disputes || source?.metadata?.openDisputes ? source.metadata : source;
    const disputes = item?.open_disputes ?? item?.openDisputes;
    if (!Array.isArray(disputes)) continue;
    const places = source.places ?? item.places;
    const targets = Array.isArray(places) ? places.map(p => p?.repo).filter(Boolean) : [];
    if (repos && targets.length && !targets.some(repo => repos.includes(repo))) continue;
    const kind = item.scope_kind ?? item.scopeKind ?? source.scope_kind ?? source.scopeKind;
    // A team label, the current repo and even a combined read scope cannot identify the team that owns this dispute.
    const scope = item.conflict_scope ?? source.conflict_scope ?? item.scope ?? source.scope ?? (kind === 'personal' ? 'me' : '');
    if (!valid(scope, SCOPE) || (allowedScope !== 'all' && !allowedScope.split('+').includes(scope))) continue;
    if ((kind === 'personal' && scope !== 'me') || (kind === 'team' && scope === 'me')) continue;
    for (const dispute of disputes) {
      const id = dispute?.dispute_id ?? dispute?.disputeId ?? dispute?.conflict_id;
      if (dispute?.status !== 'open' || !valid(id, ID)) continue;
      const key = `conflict|${scope}|${id}`;
      if (seen.has(key) || hints.some(h => h.key === key)) continue;
      hints.push({ key, text: `Found conflict — check ${prefix}_conflicts(scope="${scope}", conflict_id="${id}") before asking which to keep. Do not pick for the user.` });
      if (hints.length === 3) return hints;
    }
  }
  return hints;
}

/** Only confirmed writes get a receipt. An open conflict may arrive before or after the save. */
function confirmedSave(result) {
  if (result.queued || result.pending || result.saved === false) return false;
  const saved = ['saved', 'active'].includes(result.status);
  const applied = ['applied', 'already_applied'].includes(result.commit_status);
  if ((result.status && !saved) || (result.commit_status && !applied)) return false;
  // Older servers returned the memory id and update flag instead of a status.
  const legacy = Boolean(result.memory_id || result.id) && typeof result.updated === 'boolean';
  return saved || applied || result.saved === true || legacy;
}

/** An agent-only hint for a direct tool result. Never issue a follow-up request from a hook. */
export function toolFeedback(result, { args, write = false, seen, prefix, activeScope = 'all' }) {
  if (!result || result.error || result.ok === false || result.success === false) return '';
  const requested = write ? args.to : args.scope;
  const allowedScope = requested && requested !== 'all' ? requested : activeScope;
  const repos = conflictRepos(args);
  const hints = conflictHints(Array.isArray(result.sources) ? result.sources : [result], {
    allowedScope, repos: repos.length || Array.isArray(args.context_repos) ? repos : null, seen, prefix,
  });
  const lines = [];
  const actualScope = result.conflict_scope ?? result.scope;
  if (write && (!args.to || !actualScope || actualScope === args.to) && confirmedSave(result)) {
    lines.push('Save confirmed. Add one short line like “Saved decision to Constella — use pnpm.” Use the actual kind and a safe summary.');
  }
  for (const hint of hints) {
    seen.add(hint.key);
    lines.push(hint.text);
  }
  return lines.join('\n');
}
