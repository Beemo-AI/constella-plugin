// OpenCode also ships separately. The hook and OpenCode prompts use the same guidance.
export const REPO_GUIDANCE = 'Identify all task repos from actual files, remotes or cloud targets. The starting folder may be unrelated. Repeat recall with context_repos when targets change. Use repo for a strict filter. Check places per record. Never apply a record marked "Only for" to another client, role or place. Exclude clearly unrelated repo instructions. Keep relevant general principles from Slack or other sources. Missing places never implies a team-wide rule. When saving, send a stable subject, the decision with its reason, and the narrowest supported locations using canonical place keys (repo, optional path paired with repo, optional function_name); use one place object per confirmed repo for cross-repo contracts, and places=[] for a global preference. Never assign a repo or file by current tab, working directory or recent edit alone. Replace decisions only for the same project and affected repos.';

/** Detected context is a hint. A user-specified repo is a strict filter. */
export function implicitRepo(repo) {
  return typeof repo === 'string' && /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)+$/.test(repo) ? { context_repos: [repo] } : {};
}

function label(values) {
  if (!Array.isArray(values)) return '';
  const clean = values.filter(v => typeof v === 'string').map(v => v.replace(/[\x00-\x1f\x7f<>\[\]`]/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const names = [...new Set(clean)].join(', ');
  return names.length > 200 ? names.slice(0, 199) + '…' : names;
}

/** "client acme" for a place that is not code. The server stores those as {kind, key}, some with a label for people. */
const otherPlace = (p) => (p?.kind && p.key ? `${p.kind} ${p.label || p.key}` : null);

/**
 * Show what a memory was saved for: each visible repo with its own path and optional function_name, and each
 * client, role or other place. An entry can collect unrelated record details.
 */
export function repoBadge(src) {
  const fields = [];
  const places = Array.isArray(src.places) ? src.places : [];
  const locations = label(places.map(p => typeof p?.repo === 'string' && p.repo.trim()
    ? p.repo
      + (typeof p.path === 'string' && p.path ? ':' + p.path : '')
      + (typeof p.function_name === 'string' && p.function_name.trim() ? '#' + p.function_name.trim() : '')
    : null));
  const others = label(places.map(otherPlace));
  const projects = label(src.project_refs);
  if (locations) fields.push((src.object_kind === 'entry' ? 'Entry includes ' : 'Repos ') + locations);
  if (others) fields.push((src.object_kind === 'entry' ? 'Entry includes ' : 'Only for ') + others);
  if (projects) fields.push('Project ' + projects);
  return fields.length ? '[' + fields.join(' · ') + '] ' : '';
}
