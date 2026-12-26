import { randomUUID } from 'node:crypto';
import { matchesFields } from './validation.js';
import { taskEnded, type Task } from './board.js';
import { compact } from './render.js';
import type { RunCore } from './swarm-run-core.js';
import { denied, unavailableRun, type RunMember } from './swarm-run-model.js';

/** Guidance a run launcher sends one task's worker through the board. */
export interface RunGuidance { position: number; after: number; interaction: string; text: string }
type GuidanceIntent = { readonly seq: number; readonly request?: never } | { readonly request: string; readonly seq?: never };
interface GuidanceRecord { interaction: string; run: string; task: Task; actor: string; after: number; digest: string }

/** Inviting external agents to run tasks and sending a task's worker guidance. */
export class RunGuidanceDesk {
  constructor(private readonly core: RunCore) {}

  async invite(who: RunMember, run: string, invitation: { task: string; agent: string; request: string }) {
    const { core } = this;
    const { task, agent, request } = invitation;
    const row = core.work(run).find((step) => step.task === task);
    if (!row) throw denied();
    await core.taskTarget(who, run, row.position);
    if (core.model(core.get(run))) throw new Error('Model selection applies to managed workers, not to an enrolled external agent.');
    if (core.budgets.limits(run))
      {throw new Error('Enrolled external workers cannot report usage against a run budget.');}
    if (core.reviews.active(run)) throw new Error('Review assigns independent read-only workers.');
    if (row.position === 0 && core.planner.plan(run))
      {throw new Error('The run assigns its own planner. Invite workers to the generated tasks.');}
    return core.db.transaction(() => core.participation.offer({ run, task, agent, member: who.member, request })).immediate();
  }
  async openGuidance(member: string, channel: string, id: string, position: number) {
    const who = { member, channel };
    const task = await this.core.taskTarget(who, id, position);
    const tip = await this.core.board.readReplyTip(task.id);
    const current = await this.core.taskTarget(who, id, position);
    return {
      title: compact(current.text, 38),
      after: tip.entry,
      latest: tip.removed ? 'Message withdrawn.' : tip.text
    };
  }
  async preserveGuidance(who: RunMember, run: string, position: number, text: string) {
    const target = await this.openGuidance(who.member, who.channel, run, position);
    const token = this.core.board.browser.save(who.member, who.channel, {
      kind: 'runGuidance',
      run,
      position,
      after: target.after,
      text
    });
    return { token, after: target.after, latest: target.latest };
  }
  async guidanceDraft(member: string, channel: string, token: string) {
    const draft = this.core.board.browser.load(member, channel, token, unavailableRun, 'runGuidance');
    const task = await this.core.taskTarget({ member, channel }, draft.run, draft.position);
    return { ...draft, title: task.text };
  }

  // Only the authenticated modal issues this opaque board request. An ordinary reply can have identical text.
  private intent(record: GuidanceRecord): GuidanceIntent {
    const { core } = this;
    const { interaction, run, task, actor, after, digest } = record;
    const existing = core.db
      .query<
        { run: string; task: string; actor: string; tip: number; digest: string; request: string },
        string[]
      >('SELECT * FROM board_run_guidance WHERE forum=? AND interaction=?')
      .get(core.forum, interaction);
    if (existing) {
      if (!matchesFields(existing, { run, task: task.id, actor, tip: after, digest }))
        {throw new Error('This interaction already submitted different guidance.');}
      const committed = core.acceptedGuidance(run, task.id).find((row) => row.request === existing.request);
      return committed ? { seq: committed.seq } : { request: existing.request };
    }
    const live = core.get(run);
    if (live?.phase !== 'active' || live.deadline <= Date.now() || taskEnded(task.state)) throw denied();
    const key = randomUUID();
    core.db
      .query(
        'INSERT INTO board_run_guidance(forum,interaction,run,task,actor,request,tip,digest) VALUES(?,?,?,?,?,?,?,?)'
      )
      .run(core.forum, interaction, run, task.id, actor, key, after, digest);
    return { request: key };
  }
  async guide(who: RunMember, id: string, guidance: RunGuidance) {
    const { core } = this;
    const { position, after, interaction } = guidance;
    const body = guidance.text.trim();
    if (!interaction || !body || body.length > 1500 || !Number.isSafeInteger(after) || after < 0)
      {throw new Error('Supply guidance of 1–1500 characters.');}
    const task = await core.taskTarget(who, id, position, true);
    const actor = 'discord:' + who.member;
    const digest = Bun.SHA256.hash(body, 'hex');
    const intent = core.db
      .transaction(() => this.intent({ interaction, run: id, task, actor, after, digest }))
      .immediate();
    if (intent.seq !== undefined) return { seq: intent.seq };
    return core.board.postLocal({ actor, request: intent.request, id: task.id, text: 'Run guidance · ' + body, options: {
      after,
      withAccess: async (work) => {
        await core.taskTarget(who, id, position);
        return work();
      }
    } });
  }
  guidanceEntries(worker: string, task: string): ReadonlyMap<number, string> | undefined {
    const run = this.core.ownerOf(worker);
    return run ? new Map(this.core.acceptedGuidance(run.id, task).map((row) => [row.seq, row.actor])) : undefined;
  }
}
