// This module ships both with the hooks and in OpenCode's self-contained install.
export const REPORT_MEMORY = 'When you use a memory, add a short line like “From Constella — found a decision to use pnpm.” Only after a confirmed save say “Saved preference to Constella — short replies.” Use the real kind and a safe summary. Skip unused hits. Pending or failed writes are unsaved.';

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
export function toolFeedback(result, { args }) {
  if (!result || result.error || result.ok === false || result.success === false) return '';
  if (args.to && result.scope && result.scope !== args.to) return '';
  if (!confirmedSave(result)) return '';
  return 'Save confirmed. Add one short line like “Saved decision to Constella — use pnpm.” Use the actual kind and a safe summary.';
}
