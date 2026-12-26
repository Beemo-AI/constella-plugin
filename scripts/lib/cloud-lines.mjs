// Turns what Claude Code tells a hook into the lines of a cloud session's copy. The server's side of each line is
// `LineIn` in Constella's /platform/v1/me/claude-sessions route: user, step, reply and end, each with a key that
// never changes. Keys and passwords are blanked out here, before a line is written anywhere.
// Not taken: Claude's thinking, and the steps inside helper agents (a hook inside one carries `agent_id`).

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { blankSecrets, blankSecretsIn } from './secrets.mjs';

const MAX_TEXT = 1_000_000;
const MAX_TOOL_CHARS = 100_000;
const MAX_PICTURE_BYTES = 5 * 1024 * 1024;
const MAX_PICTURES = 10;
const PICTURE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const KEY = /^[A-Za-z0-9._:-]{1,150}$/;
// Prompts Claude Code writes itself, such as a helper agent reporting back.
const NOT_TYPED = /^\s*<(?:task-notification|system-reminder|cross-session-message|agent-message)\b/;
const FAILED_TOOL = /^\s*(?:<tool_use_error>|Exit code [1-9]|Error:)/;

/** A key the server accepts: `value` when it is one, else a new one. */
export function safeKey(value) {
  return typeof value === 'string' && KEY.test(value) ? value : randomUUID();
}

function cut(text, max) {
  return text.length <= max ? text : `${text.slice(0, max)}\n… [cut by Constella: ${text.length - max} more characters]`;
}

/** A tool's input or result as it is sent: secrets blanked, and only the start of a very long one. */
function toolValue(value) {
  if (value === undefined || value === null) return null;
  const safe = blankSecretsIn(value);
  const written = typeof safe === 'string' ? safe : JSON.stringify(safe);
  return written.length <= MAX_TOOL_CHARS ? safe : cut(written, MAX_TOOL_CHARS);
}

/** The text of a tool result, which is a text or a list of content blocks. Pictures in it are only named. */
function resultText(response) {
  if (!Array.isArray(response)) return response;
  return response
    .map((block) => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : `[${block?.type || 'content'}]`))
    .join('\n');
}

/** The pictures sent with a message. One that is missing, too large or of another kind is left out. */
function pictures(attachments) {
  const found = [];
  for (const one of Array.isArray(attachments) ? attachments : []) {
    if (found.length >= MAX_PICTURES || one?.type !== 'image' || typeof one.file_path !== 'string') continue;
    const name = path.basename(one.file_path);
    const type = PICTURE_TYPES[path.extname(name).toLowerCase()] || one.media_type;
    if (!Object.values(PICTURE_TYPES).includes(type)) continue;
    try {
      if (fs.statSync(one.file_path).size > MAX_PICTURE_BYTES) continue;
      const bytes = fs.readFileSync(one.file_path);
      const id = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
      if (bytes.length && !found.some((picture) => picture.id === id)) {
        found.push({ id, name: name.slice(0, 255), file_type: type, data_base64: bytes.toString('base64') });
      }
    } catch {
      /* the file is gone: the message still counts */
    }
  }
  return found;
}

/** The message as the person wrote it: Claude Code's marks around pasted text are not theirs. */
function typed(prompt) {
  return prompt.replace(/^<\/?pasted_content(?: [^>\n]*)?>[ \t]*\n?/gm, '');
}

/**
 * The lines one hook event adds, without their time (cloud-outbox.mjs gives it). `turn` is the id of the message
 * Claude is working on.
 */
export function linesFrom(event, input, turn) {
  if (input.agent_id) return [];
  if (event === 'UserPromptSubmit') {
    const text = cut(blankSecrets(typed(String(input.prompt ?? ''))), MAX_TEXT);
    const images = pictures(input.attachments);
    if (!text.trim() && !images.length) return [];
    return [{ key: turn, kind: 'user', turn, text, sender: NOT_TYPED.test(text) ? 'agent' : 'user', ...(images.length ? { images } : {}) }];
  }
  if (event === 'PostToolBatch') {
    return (Array.isArray(input.tool_calls) ? input.tool_calls : []).map((call) => {
      const output = resultText(call?.tool_response);
      return {
        key: safeKey(call?.tool_use_id),
        kind: 'step',
        turn,
        tool_name: String(call?.tool_name || 'tool').slice(0, 300),
        input: toolValue(call?.tool_input),
        output: toolValue(output),
        is_error: typeof output === 'string' && FAILED_TOOL.test(output),
      };
    });
  }
  const ended = { Stop: 'done', StopFailure: 'failed', Interrupt: 'interrupted' }[event];
  if (!ended) return [];
  const text = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '';
  const model = typeof input.model === 'string' ? input.model : input.model?.id;
  return [
    ...(text.trim()
      ? [{ key: `${turn}:reply`, kind: 'reply', turn, text: cut(blankSecrets(text), MAX_TEXT), ...(typeof model === 'string' ? { model: model.slice(0, 200) } : {}) }]
      : []),
    { key: `${turn}:end`, kind: 'end', turn, ended },
  ];
}
