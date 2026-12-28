export const maxNoteBytes = 200_000;
export function decodeNote(bytes: Uint8Array) {
  if (bytes.byteLength > maxNoteBytes) throw new Error('Notes exceed 200,000 UTF-8 bytes.');
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('Use a UTF-8 Markdown file.');
  }
}
