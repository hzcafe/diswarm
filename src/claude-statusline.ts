import { isAbsolute } from 'node:path';
import { harnessStatusFile, parseClaudeStatusline, writeHarnessStatus, type HarnessStatus } from './harness-status.js';

export function defaultStatusLine(status: HarnessStatus | undefined): string {
  if (!status) return 'Diswarm';
  const used = status.context?.usedPercent;
  const limit = status.limits?.find(l => l.id === 'five_hour');
  return [status.model?.name ?? status.model?.id ?? 'Claude', status.effort,
    typeof used === 'number' && `ctx ${Math.round(used)}%`, limit && `5h ${Math.round(limit.usedPercent)}%`].filter(Boolean).join(' · ');
}

/**
 * Claude Code status line command. Saves a normalized snapshot for the Diswarm channel
 * adapter, then prints either a compact line or the output of a wrapped status line command.
 * A Diswarm failure never prevents the status line from rendering.
 */
export async function runClaudeStatusline(socketPath: string | undefined, wrapped: string[], raw: string): Promise<number> {
  let status: HarnessStatus | undefined;
  try {
    if (!socketPath || !isAbsolute(socketPath)) throw Error('Pass the absolute Diswarm socket path or set DISWARM_CLAUDE_SOCKET.');
    const parsed = parseClaudeStatusline(JSON.parse(raw));
    status = parsed.status;
    await writeHarnessStatus(harnessStatusFile(socketPath, parsed.sessionId), status);
  } catch (error) { console.error('Diswarm status line:', error instanceof Error ? error.message : String(error)); }
  if (!wrapped.length) { console.log(defaultStatusLine(status)); return 0; }
  const child = Bun.spawn(wrapped, { stdin: new TextEncoder().encode(raw), stdout: 'inherit', stderr: 'inherit' });
  return child.exited;
}
