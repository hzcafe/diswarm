import type { ScheduleDraft } from './board-schedule-form.js';
import type { WatchSpec } from './board-watchers.js';
import type { RuleChange } from './board-posting-rules.js';
import type { Installation } from './board-installations.js';
import type { BoardService } from './board-service.js';
import type { Config } from './config.js';
import { panelError, type PanelInput } from './discord-board-interaction.js';
import { openSpace } from './discord-spaces-context.js';
import { showSpace } from './discord-spaces-board.js';

export type SpacePanel = {
  kind: 'space';
  board?: string;
  identity?: string;
  path?: string;
  prefix?: string;
  after?: string;
  next?: string;
  page?: number;
  choices?: string[];
  groupId?: string;
  layoutVersion?: number;
  memberGroup?: string;
  recipient?: string;
  profileNames?: string[];
  reference?: string;
  readReceipt?: string;
  memberChange?: {target:string;join:boolean;version:number};
  archiveChange?: {revision:number; archived:boolean};
  message?: string;
  transfer?: { digest: string; expected: string; keepDoc: boolean };
  exportConfirmation?: string;
  search?: string;
  filePage?: number;
  installation?: { spec: Installation; version: string };
  scheduleDraft?: ScheduleDraft;
  scheduleId?: string;
  watcher?: string;
  watchPreview?: { spec: WatchSpec; expected: string; request: string };
  reminder?: { delay: string; text: string; request: string };
  rulePreview?: { change: RuleChange; version: number; request: string };
  ended?: boolean;
  schemaDraft?: { name: string; version: number; schema: Record<string, unknown> };
  approval?:
    | { action: 'grant'; version: string; pattern: string; target: string; rights: string }
    | { action: 'revoke'; version: string; id: string };
};

export async function interactSpaces(input: PanelInput, board: BoardService | undefined, config: Config) {
  try {
    const ctx = await openSpace(input, board, config);
    if (ctx) await showSpace(ctx);
  } catch (error) {
    await panelError(input, error, 'Named Board unavailable.', { attachments: [], embeds: [] });
  }
}
