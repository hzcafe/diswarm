import assert from 'node:assert/strict';
import type { Database } from 'bun:sqlite';
import type { BoardService } from '../src/board-service.js';
import type { PilotForge } from './swarm-forge-fixture.js';

type Response = { content: string; controls: { label?: string; custom_id: string }[] };
type Press = (
  channel: string,
  command: string,
  values: Record<string, number>,
  button?: string
) => Promise<Response>;

export async function exercisePRFollowups(
  env: {
    db: Database;
    board: BoardService;
    forge: PilotForge;
    press: Press;
    restartOverdue: () => Promise<void>;
    loseAcknowledgement?: () => void;
    arm?: () => Promise<void>;
    revise?: () => Promise<string>;
    reviewOnly?: boolean;
  },
  origin: { channel: string; other: string; task: string; number: number; head: string },
  merged: boolean
) {
  const { channel, number, task } = origin;
  const panel = () => env.press(channel, 'follow-pr', { number });
  const press = async (label: string) => {
    const p = await panel(),
      c = p.controls.find((b) => b.label === label);
    assert(c, p.content);
    return env.press(channel, '', {}, c.custom_id);
  };
  const row = () =>
    env.db
      .query<
        { state: string; seq: number; due: number; last: string; detail: string },
        [string]
      >('SELECT state,seq,due,last,detail FROM board_pr_follows WHERE task=?')
      .get(task)!;
  const entries = async () =>
    (await env.board.history(0, task)).filter((e) => e.text?.startsWith('PR check-in · '));
  const preview = await panel();
  const start = preview.controls.find((b) => b.label === 'Start check-ins');
  assert(start, preview.content);
  assert((await env.press(origin.other, '', {}, start.custom_id)).content.includes('unavailable'));
  assert((await env.press(channel, '', {}, start.custom_id)).content.includes('watching'));
  assert.equal(row().seq, 1, row().detail);
  assert.equal((await entries()).length, 0);
  const old = (await panel()).controls.find((c) => c.label === 'Check now')!;
  await press('Stop check-ins');
  assert.equal(row().state, 'stopped');
  const requests = env.forge.requests;
  assert((await env.press(channel, '', {}, old.custom_id)).content.includes('changed'));
  assert.equal(env.forge.requests, requests);
  await press('Start check-ins');

  await env.arm?.();
  env.forge.followData(number, { reviewHead: origin.head, fail: !env.reviewOnly });
  env.loseAcknowledgement?.();
  await env.restartOverdue();
  const until = Date.now() + 45000;
  if (env.loseAcknowledgement) {
    while (Date.now() < until && !row().detail.includes('lost check-in receipt')) await Bun.sleep(30);
    assert.equal((await entries()).length, 1);
    await env.restartOverdue();
  }
  while (Date.now() < until && row().seq === 1 && row().state === 'watching') await Bun.sleep(40);
  assert(row().seq >= 2, row().detail);
  const missing = await entries();
  assert.equal(missing.length, 1);
  assert(missing[0]!.text!.includes(env.reviewOnly ? '0 failing' : 'calendar regression') && missing[0]!.text!.includes('1 requesting changes'));
  await press('Check now');
  assert.equal((await entries()).length, 1);

  const nextHead = env.revise ? await env.revise() : env.forge.advancePull(number);
  env.forge.followData(number, { reviewHead: origin.head, inline: true });
  await press('Check now');
  const changed = await entries();
  assert.equal(changed.length, 2);
  assert(
    changed[1]!.text!.includes(nextHead.slice(0, 12)) &&
      changed[1]!.text!.includes('0 requesting changes') &&
      changed[1]!.text!.includes('earlier or unspecified commit') &&
      changed[1]!.text!.includes('#discussion_r931')
  );
  env.forge.followData(number, { merged });
  await press('Check now');
  const terminal = merged ? 'merged' : 'closed';
  assert.equal(row().state, terminal);
  assert.equal(row().due, 0);
  assert.equal((await entries()).length, 3);
  // The initially authorized button stays retired after closure.
  assert(!(await env.press(channel, '', {}, start.custom_id)).content.includes('watching'));
  assert.equal((await entries()).length, 3);
  return { oldHead: origin.head, nextHead, terminal, entries: (await entries()).map((e) => e.seq) };
}
