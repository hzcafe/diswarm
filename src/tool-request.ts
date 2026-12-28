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

type ToolRequest = { tool: string; description: string; preview: string };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';
const otherInput = (rest: Record<string, unknown>) => Object.keys(rest).length ? '**Other input**\n' + fenced('json', JSON.stringify(rest, null, 2)) : '';
const signedLines = (sign: string, text: unknown) => typeof text === 'string' ? text.split('\n').map(line => sign + line) : [];

function parsedPreview(preview: string): unknown {
  try { return JSON.parse(preview); } catch { return undefined; }
}

function shellDetails(description: string, input: Record<string, unknown>, cwd: string | undefined): string[] | undefined {
  const { command, description: purpose, ...rest } = input;
  if (typeof command !== 'string') return undefined;
  return [description, typeof purpose === 'string' && purpose.trim() && purpose !== description ? '-# ' + purpose.trim().replace(/\s+/g, ' ') : '',
    fenced('sh', command), cwd ? '**Working directory**\n`' + cwd.replace(/`/g, 'ˋ') + '`' : '',
    otherInput(rest)].filter(Boolean);
}

// A file change reads as a Codex one does: the file, then what goes out and what comes in.
function fileChangeDetails(tool: 'Edit' | 'Write', description: string, edit: Record<string, unknown>): string[] | undefined {
  const { file_path, old_string, new_string, content, ...rest } = edit;
  if (typeof file_path !== 'string') return undefined;
  const change = tool === 'Edit' ? [...signedLines('-', old_string), ...signedLines('+', new_string)] : signedLines('+', content);
  if (!change.length) return undefined;
  return [description, '**File**\n`' + file_path.replace(/`/g, 'ˋ') + '`', fenced('diff', change.join('\n')), otherInput(rest)].filter(Boolean);
}

function specificDetails(request: ToolRequest, input: unknown, cwd: string | undefined): string[] | undefined {
  const { tool, description } = request;
  if (!isRecord(input)) return undefined;
  if (tool === 'Bash') return shellDetails(description, input, cwd);
  if (tool === 'Edit' || tool === 'Write') return fileChangeDetails(tool, description, input);
  return undefined;
}

export function toolRequestDetails(request: ToolRequest, cwd?: string): string[] {
  const { tool, description, preview } = request;
  const input = parsedPreview(preview);
  return specificDetails(request, input, cwd)
    ?? ['**Tool request**', fenced('json', JSON.stringify(input === undefined ? { tool, description, input_preview: preview } : { tool, description, input }, null, 2))];
}
