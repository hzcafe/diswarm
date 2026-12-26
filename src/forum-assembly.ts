import { realpath } from 'node:fs/promises';
import { sha256Hex, sha256Json } from './digest.js';
import type { ForumAgent, RecordView } from './forum-agent.js';
import { checkoutEvidence, verifyResult } from './forum-evidence.js';
import { taskKind } from './forum-publication.js';
import { readPlan } from './forum-plan-scope.js';
import { matchesSource, validateSource } from './forum-project.js';
import { checkout, inCheckout, prerequisites } from './forum-review.js';
import { discordId, gitCommit } from './forum-task.js';
import { agentUsage } from './forum-usage.js';
import { prepareWorkerCheckout } from './swarm-provider.js';

type Release = Awaited<ReturnType<typeof readPlan>>;
type SourceOptions = { base?: string; project?: string; repo?: string };
export type Source = { commit: string; project?: string; repo?: string };
type Options = SourceOptions & { plan?: string; from?: string[]; after?: string; output?: string; claim?: string; version?: string };

export function localSource({ base, project, repo }: SourceOptions): Source {
  if (!base || repo === '') throw new Error(agentUsage);
  const source = { commit:base, project, repo };
  validateSource(source);
  return source;
}

export function outcomeEvidence(view: RecordView) {
  const { task, thread } = view;
  return [thread.id, task.state, task.revision, task.holder, task.result, task.stopped, task.approved, checkoutEvidence(view)];
}

function fingerprint({ gate, views }: Release) {
  return sha256Json([outcomeEvidence(gate), views.map(outcomeEvidence)]);
}

function unfinished(view:RecordView) {
  return view.task.state!=='done' || view.waitingFor.length>0;
}

function checkRelease(release:Release, source:Source) {
  const { views } = release;
  const code = views.filter(v => taskKind(v.task) === 'code');
  if (release.pending) throw new Error('Wait for the requested task before assembling this plan.');
  if (!code.length || views.some(unfinished) || code.some(v => !v.task.approved))
    {throw new Error('Choose a completed plan with approved patches for every code task.');}
  if (code.some(v => !matchesSource(v.task, source))) throw new Error('Check the plan’s project and base commit.');
}

export async function assemble(cwd: string, release: Release, source: Source) {
  checkRelease(release,source);
  const { gate, views } = release;
  const textResults = [];
  for (const view of views) {
    if (taskKind(view.task) === 'code') continue;
    const text = await verifyResult(view);
    textResults.push({ task:view.thread.id, message:view.task.revision, sha256:sha256Hex(text ?? '') });
  }
  const root = { repository:await realpath(source.repo ?? process.cwd()), revision:source.commit };
  const members = new Map([gate, ...views].map(v => [v.thread.id, v]));
  const ids = views.map(v => v.thread.id);
  const inputs = await prerequisites(root, ids, async id => {
    const member = members.get(id);
    if (!member) throw new Error('Prerequisite outside this release.');
    return member;
  });
  const plan = gate.thread.id;
  const combined = await prepareWorkerCheckout({ ...root, cwd, id:plan }, undefined, undefined, inputs);
  const patches = inputs.map(({ task, entry, hash }) => ({ task, message:entry, sha256:hash }));
  return { cwd, plan, release:release.release, publisher:release.publisher, base:source.commit, combined, patches, ...textResults.length && { textResults } };
}

export async function checkoutCommand(agent: ForumAgent, id: string, options: Options) {
  if (!options.output) throw new Error(agentUsage);
  if (options.plan === undefined) {
    if (!id || ['from','after','base','project','version'].some(key => key in options)) throw new Error(agentUsage);
    const claim = options.claim === undefined ? undefined : discordId(options.claim);
    return checkout(agent, id, options.output, { repo:options.repo, claim });
  }
  return checkoutPlan(agent, id, options, options.output);
}

async function checkoutPlan(agent: ForumAgent, id: string, options: Options, output: string) {
  const { from, version } = options;
  if (id || options.claim !== undefined || from?.length !== 1) throw new Error(agentUsage);
  if (version !== undefined && !gitCommit.test(version)) throw new Error('Supply the full combined commit ID.');
  const source = localSource(options);
  const plan = discordId(options.plan); const release = discordId(options.after);
  const publishers = new Set([discordId(from[0])]);
  const read = () => readPlan(agent, plan, publishers, { release, internal:true });
  const original = await read();
  const expected = fingerprint(original);
  return inCheckout(output, async cwd => {
    const result = await assemble(cwd, original, source);
    if (version && result.combined !== version) throw new Error('Combined commit differs from the reported version.');
    if (fingerprint(await read()) !== expected) throw new Error('Plan evidence changed during checkout.');
    return result;
  });
}
