// Is this a Claude Code session in the cloud, and which one? One place, because everything that sends a
// conversation starts with this question. A session on a person's own computer is never one, also not while
// `claude --cloud` starts a cloud session from there: that command runs the SessionStart hook on the computer
// first, with CLAUDE_CODE_REMOTE empty.

const SESSION = /^(?:cse|session)_([A-Za-z0-9]{8,120})$/;

/** The id in the session's claude.ai link (`session_…`), or '' anywhere but in a cloud session. */
export function cloudSessionId(env = process.env) {
  if (env.CLAUDE_CODE_REMOTE !== 'true') return '';
  const found = SESSION.exec(String(env.CLAUDE_CODE_REMOTE_SESSION_ID || '').trim());
  return found ? `session_${found[1]}` : '';
}
