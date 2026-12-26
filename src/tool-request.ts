/** Characters that could hide or reorder text in a review are shown as escapes. */
const hidden = /[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g;
export const fenced = (language: string, text: string) => '```' + language + '\n'
  + text.replace(hidden, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')).replace(/```/g, '\\`\\`\\`') + '\n```';

/**
 * How a Claude tool request reads on its approval card. A shell command is shown as a Codex command
 * request is: the command itself and where it runs. An edit or a new file is shown as a diff. Any other
 * tool shows its input as JSON. A preview the harness had to shorten is not valid JSON and is shown as the text it is.
 */
/** A note for a request whose input could not be shown in full, so the approver knows the card is not the whole call. */
export function previewNote(preview: string): string | undefined {
  if (!preview.trim()) return 'The harness supplied no input preview. Approve once allows the entire tool call.';
  try { JSON.parse(preview); return undefined; } catch { return 'The preview was shortened. Approve once allows the entire tool call.'; }
}

export function toolRequestDetails(request: { tool: string; description: string; preview: string }, cwd?: string): string[] {
  const { tool, description, preview } = request;
  let input: unknown;
  try { input = JSON.parse(preview); } catch { input = undefined; }
  if (tool === 'Bash' && input && typeof input === 'object' && typeof (input as { command?: unknown }).command === 'string') {
    const { command, description: purpose, ...rest } = input as Record<string, unknown>;
    return [description, typeof purpose === 'string' && purpose.trim() && purpose !== description ? '-# ' + purpose.trim().replace(/\s+/g, ' ') : '',
      fenced('sh', command as string), cwd ? '**Working directory**\n`' + cwd.replace(/`/g, 'ˋ') + '`' : '',
      Object.keys(rest).length ? '**Other input**\n' + fenced('json', JSON.stringify(rest, null, 2)) : ''].filter(Boolean);
  }
  const edit = input && typeof input === 'object' ? input as Record<string, unknown> : undefined;
  if (edit && typeof edit.file_path === 'string' && (tool === 'Edit' || tool === 'Write')) {
    // A file change reads as a Codex one does: the file, then what goes out and what comes in.
    const lines = (sign: string, text: unknown) => typeof text === 'string' ? text.split('\n').map(line => sign + line) : [];
    const { file_path, old_string, new_string, content, ...rest } = edit;
    const change = tool === 'Edit' ? [...lines('-', old_string), ...lines('+', new_string)] : lines('+', content);
    if (change.length) {return [description, '**File**\n`' + file_path.replace(/`/g, 'ˋ') + '`', fenced('diff', change.join('\n')),
      Object.keys(rest).length ? '**Other input**\n' + fenced('json', JSON.stringify(rest, null, 2)) : ''].filter(Boolean);}
  }
  return ['**Tool request**', fenced('json', JSON.stringify(input === undefined ? { tool, description, input_preview: preview } : { tool, description, input }, null, 2))];
}
