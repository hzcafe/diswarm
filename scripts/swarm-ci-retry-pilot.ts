import assert from 'node:assert/strict';
import type { Database } from 'bun:sqlite';
import type { BoardService } from '../src/board-service.js';
import type { CIRetry } from '../src/pr-ci-retries.js';
import type { PilotForge } from './swarm-forge-fixture.js';
import type { PilotForum } from './swarm-forum.js';
import type { FixtureRepository } from './swarm-factory-fixture.js';

type Press = (
  post: string,
  cmd: string,
  args: Record<string, string | number>,
  button?: string
) => Promise<{ content: string; controls: { label?: string; custom_id: string }[]; modalId?: string }>;
const reason = 'The browser runner lost its external fixture service.';

export async function exerciseWorkflowRetry(
  press: Press,
  board: BoardService,
  forge: PilotForge,
  db: Database,
  restart: () => Promise<void>,
  origin: { post: string; other: string; number: number; task: string },
  armed: boolean,
  provider: FixtureRepository
) {
  const { post, other, number, task } = origin;
  const w = forge.workflowResult(number, armed ? null : 'failure');
  const panel = () => press(post, 'follow-pr', { number });
  const action = async (label: string) => {
    const p = await panel(),
      b = p.controls.find((c) => c.label === label);
    assert(b, p.content);
    return press(post, '', {}, b.custom_id);
  };
  await action('Start check-ins');
  let preview;
  if (armed) {
    const draft = await press(post, 'retry-ci', { number, run: w.id, reason });
    const allow = draft.controls.find((c) => c.label === 'Allow one retry')!;
    const active = await press(post, '', {}, allow.custom_id);
    const withdraw = active.controls.find((c) => c.label === 'Withdraw retry');
    assert(withdraw, active.content);
    assert((await press(post, '', {}, withdraw.custom_id)).content.includes('withdrawn'));
    assert((await press(post, '', {}, allow.custom_id)).content.includes('withdrawn'));
    preview = await press(post, 'retry-ci', { number, run: w.id, reason });
  } else {
    const webhook = provider.workflow([number], Date.now(), w.head);
    Object.assign(webhook.workflow_run, {
      id: w.id,
      workflow_id: 804,
      path: '.github/workflows/browser.yml',
      run_number: 17
    });
    assert.equal(await provider.send(board.factoryPort!, 'workflow_run', webhook), 204);
    const select = async () => {
      const detail = await press(post, 'item', {
        repository: provider.config.repository,
        number,
        view: 'ci'
      });
      const button = detail.controls.find((b) => b.label === 'Retry run ' + w.id);
      assert(button, detail.content);
      const form = await press(post, '', {}, button.custom_id);
      assert.equal(form.modalId, button.custom_id);
      return form.modalId!;
    };
    const stale = await select();
    await action('Stop check-ins');
    await action('Start check-ins');
    assert((await press(post, 'ci-form', { reason }, stale)).content.includes('changed'));
    preview = await press(post, 'ci-form', { reason }, await select());
  }
  const confirm = preview.controls.find((c) => c.label === 'Allow one retry');
  assert(
    confirm && preview.content.includes(w.head.slice(0, 12)) && preview.content.includes(reason),
    preview.content
  );
  assert((await press(other, '', {}, confirm.custom_id)).content.includes('unavailable'));
  const id = confirm.custom_id.split(':')[3]!;
  const row = () => db.query<CIRetry, [string]>('SELECT * FROM board_pr_ci_retries WHERE id=?').get(id)!;
  forge.loseWorkflowReceipt = true;
  await press(post, '', {}, confirm.custom_id);
  assert.equal(row().state, armed ? 'armed' : 'submitted', row().detail);
  if (armed) forge.workflowResult(number, 'failure');
  await restart();
  const deadline = Date.now() + 90000;
  while (!forge.snapshot().workflow?.submissions && Date.now() < deadline) await Bun.sleep(100);
  assert.equal(forge.snapshot().workflow?.submissions, 1, row().detail);
  while (row().state !== 'submitted' && Date.now() < deadline) await Bun.sleep(100);
  assert.equal(row().state, 'submitted');
  const result = armed ? 'failure' : 'success';
  forge.workflowResult(number, result);
  // A timer already in flight can have seen the in-progress second attempt.
  while (row().state !== 'finished' && Date.now() < deadline) {
    assert.notEqual(row().state, 'stopped', row().detail);
    await action('Check now');
    if (row().state !== 'finished') await Bun.sleep(200);
  }
  assert.equal(row().state, 'finished', row().detail);
  await press(post, '', {}, confirm.custom_id);
  const reopened = await press(post, 'retry-ci', { number, run: w.id });
  assert(reopened.content.includes('finished') && reopened.content.includes(reason), reopened.content);
  assert.equal(forge.snapshot().workflow?.submissions, 1);
  const entries = (await board.history(0, task)).filter((e) => e.text?.startsWith('Workflow retry · '));
  assert.equal(entries.length, 1);
  assert(entries[0]!.text!.includes(result) && entries[0]!.text!.includes(reason));
  return { id, entry: entries[0]!.seq, result };
}

export async function verifyWorkflowRetry(
  db: Database,
  pilot: PilotForum,
  forge: PilotForge,
  task: string,
  post: string,
  native: boolean,
  expected: { id: string; entry: number; result: string }
) {
  const r = db
    .query<
      CIRetry,
      [string, string, string]
    >('SELECT * FROM board_pr_ci_retries WHERE id=? AND task=? AND channel=?')
    .get(expected.id, task, post);
  assert(r?.state === 'finished' && r.spent === 1 && r.reason === reason);
  const w = forge.snapshot().workflow;
  assert(
    w &&
      w.id === r.runId &&
      w.head === r.head &&
      w.attempt === 2 &&
      w.submissions === 1 &&
      w.result === expected.result
  );
  const p = forge.snapshot().pulls.find((p) => p.number === r.number);
  assert(p && p.head === w.branch && forge.git('rev-parse', p.head) === w.head);
  const message = native
    ? db
        .query<
          { message: string },
          [string, number]
        >('SELECT message FROM board_managed_replies WHERE delivered=1 AND id=? AND entry=?')
        .get(task, expected.entry)?.message
    : db
        .query<{ message: string }, [string]>('SELECT message FROM outbox WHERE pending=0 AND key=?')
        .get('board-entry:' + pilot.forum + ':' + expected.entry)?.message;
  assert(message);
  const posted = await pilot.read(post, message);
  const content = JSON.stringify(posted.components);
  for (const value of [
    w.head.slice(0, 12),
    'attempt 2 finished with ' + w.result,
    reason,
    '/actions/runs/' + w.id
  ])
    assert(content.includes(value));
  if (w.result === 'failure') assert(content.includes('Investigate the repeated failure.'));
  return { ...expected, message, head: w.head, submissions: w.submissions, attempt: w.attempt };
}
