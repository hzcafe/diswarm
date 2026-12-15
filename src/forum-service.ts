import { readRecovery, retryRead, serviceTraffic } from './forum-service-retry.js';
import { idlePlans, type ObservePlan } from './forum-idle.js';
import { canWork, type Team } from './forum-team.js';
import type { ForumAgent } from './forum-agent.js';
import { localSource } from './forum-assembly.js';
import { draftPlan } from './forum-draft.js';
import { joinedProposal, joinScope } from './forum-join.js';
import { followUps } from './forum-results-chat.js';
import { pause, whileCurrent } from './forum-inference.js';
import { nativeReply, type Respond } from './forum-native.js';
import { matchesProposal, verifyLocalBase } from './forum-project.js';
import { duration, pageSize, type Options } from './forum-options.js';
import { planRequest, sameRelease, type Discovery, type Request } from './forum-publish.js';
import { discordId } from './forum-task.js';
import { agentUsage } from './forum-usage.js';
import { reviewPatch } from './forum-verdict.js';
import { validatePaths, work } from './forum-work.js';

type Input = { agent:ForumAgent; id:string; arg:string; values:Options; respond?:Respond; signal?:AbortSignal };
type Result = { action:string; count?:number; used?:number; plan?:string; release?:string; message?:string };
type Role = (request:Request, observe?:ObservePlan) => Promise<Result | undefined>;
type Released = Extract<Request,{plan:unknown}>;

function route({ agent, id, values }: Input) {
  if (values.from?.length !== 1 || (values.post === undefined) === (values.after === undefined)) throw Error(agentUsage);
  const from = discordId(values.from[0]), via = discordId(values.via);
  const publisher = id === 'publish' ? agent.me : discordId(values.publisher);
  const identities = [from,via,publisher,...id === 'publish' ? [] : [agent.me]];
  if (new Set(identities).size !== identities.length) throw Error('Use separate member, bridge, publisher and worker identities.');
  const scope = values.post !== undefined ? { post:discordId(values.post) } : { after:discordId(values.after) };
  return { from, via, publisher, ...scope };
}

function allow(values: Options, ...keys: (keyof Options)[]) {
  const accepted = new Set<string>(['from','via','after','post','once',...keys]);
  if (Object.keys(values).some(k => !accepted.has(k))) throw Error(agentUsage);
}

function publicationEvent(outcome:Awaited<ReturnType<ForumAgent['publish']>>) {
  if ('declined' in outcome) return { action:'declined', plan:outcome.plan, release:outcome.release, message:outcome.message };
  if ('added' in outcome) return { action:'added', plan:outcome.plan, release:outcome.release, message:outcome.message, task:outcome.added };
  if ('receipt' in outcome) return { action:'published', plan:outcome.plan, release:outcome.release, message:outcome.receipt };
  if ('report' in outcome && typeof outcome.report === 'string') return { action:'reported', message:outcome.report };
  return undefined;
}

function publisherRole({ agent, values, arg, signal, respond }:Input): Role {
  allow(values,'base','project','repo','planner');
  const harness = values.planner;
  if (arg || (harness !== undefined && harness !== 'codex' && harness !== 'claude')) throw Error(agentUsage);
  const local = ['base','project','repo'].some(k => k in values) ? localSource(values) : undefined;
  const planner = harness ? { harness, respond } as const : undefined;
  return async (request,observe) => {
    const { from, via, source:post } = request;
    const source = request.project || request.base ? local : undefined;
    if (source ? !matchesProposal(request,source) : request.pin) return undefined;
    if (!('plan' in request)) {
      if (!planner) return undefined;
      const draft = await draftPlan(agent,request,planner,signal);
      return { action:draft.drafted ? 'drafted' : 'declined', message:draft.reply };
    }
    const outcome = await agent.publish({ from, via, post, seconds:0, signal, observe, report:!!request.result, expand:!!request.result && request.additions, source });
    return publicationEvent(outcome);
  };
}

async function checkProposal(agent:ForumAgent, request:Released, signal?:AbortSignal) {
  signal?.throwIfAborted();
  const fresh = planRequest(await agent.discussion(request.source), request);
  if (fresh.digest !== request.digest || fresh.confirmation !== request.confirmation || fresh.report() ||
      !sameRelease(fresh.result,request.result)) throw Error('The confirmed proposal changed.');
  signal?.throwIfAborted();
}

function guarded(agent:ForumAgent, request:Released, respond:Respond = nativeReply):Respond {
  return async (harness,prompt,signal,options) => {
    const recheck = () => checkProposal(agent,request,signal);
    await recheck();
    const answer = await whileCurrent(signal,recheck,active => respond(harness,prompt,active,options));
    await recheck();
    return answer;
  };
}

function assignment({ agent, id, values }:Input) {
  const common = ['publisher','images','limit','join'] as const;
  const code = ['repo','base','project','retry-format'] as const;
  if (id === 'review') {
    allow(values,...common,...code,'by');
    const authors = values.by?.map(discordId);
    if (!authors?.length || authors.includes(agent.me)) throw Error('Choose independent authors with --by.');
    return { source:localSource(values), authors };
  }
  if (id !== 'work') throw Error(agentUsage);
  if (values.text) {
    allow(values,...common,'lease-seconds','text');
    return { text:true } as const;
  }
  allow(values,...common,...code,'lease-seconds','path','reviewer');
  const reviewer = discordId(values.reviewer);
  if (reviewer === agent.me) throw Error('Choose an independent reviewer.');
  const paths = values.path ?? [];
  validatePaths(paths);
  return { source:localSource(values), paths, reviewer };
}

function queueEvent({ id, values }:Input, output:{ reason:string; receipts:unknown[]; used?:number }, plan:string, release:string) {
  const count = output.receipts.length;
  if (values.join && output.reason === 'closed' && !count) return { action:'closed', plan, release };
  const action = output.reason === 'limit' ? 'limit' : id;
  return count || action === 'limit' ? { action, plan, release, used:output.used, count } : undefined;
}

function allowedRole({agent,values,id}:Input, team?:Team) {
  if (!team) return true;
  if (id!=='review') return canWork(team,agent.me,values.reviewer);
  if (!team.reviewers.includes(agent.me) || !values.by) return false;
  const listed = (author:string)=>team.workers.includes(author);
  return values.join ? values.by.every(listed) : values.by.some(listed);
}

function workerRole(input:Input, publisher:string):Role {
  const { agent, arg, values, signal, respond } = input;
  if ((arg !== 'codex' && arg !== 'claude') || !values.limit) throw Error(agentUsage);
  const job = assignment(input);
  const limit = pageSize(values), lease = duration(values) ?? 900;
  const runner = { harness:arg, signal, images:values.images, retryFormat:values['retry-format'], repo:values.repo } as const;
  return async (request,observe) => {
    if (!('plan' in request) || !request.result) return undefined;
    if (!allowedRole(input,request.team)) return undefined;
    if (job.source && !matchesProposal(request,job.source)) return undefined;
    const { plan, release } = request.result;
    const actor = agent.withChangeGuard(()=>checkProposal(agent,request,signal));
    const queue = { plan, release, observe, expected:request.plan, seconds:0, limit };
    const model = { ...runner, respond:guarded(agent,request,respond) };
    const from = [publisher];
    const output = job.authors
      ? await reviewPatch(actor,model,{ ...queue, ...job.source, after:release, creators:from, authors:job.authors })
      : await work(actor,{ ...model, from, ...job.text ? job : { ...job.source, paths:job.paths, reviewer:job.reviewer } },
        { ...queue, lease, request:'serve' });
    if (!('receipts' in output)) throw Error('Missing queue receipts.');
    return queueEvent(input,output,plan,release);
  };
}

function existingReport(request:Request) {
  return 'plan' in request && request.report();
}

function watcher(agent:ForumAgent, scope:Discovery, run:Role, follow=false) {
  const completed = new Map<string,string>(), exhausted = new Set<string>();
  const failures = readRecovery(agent.now);
  const idle = scope.after ? idlePlans(agent.now) : undefined;
  const skip:Discovery['skip'] = ({ id, last_message_id:head }) =>
    failures.skip(id) || exhausted.has(id) || (!!head && completed.get(id) === head) || !!idle?.skip(id);
  async function process(request:Request) {
    const report = follow ? undefined : existingReport(request);
    if (report) { completed.set(request.source,report.id); return undefined; }
    const result = idle ? await idle.scan(request,observe=>run(request,observe)) : await run(request);
    if (result?.action === 'reported' && result.message) completed.set(request.source,result.message);
    if (result && ['limit','closed'].includes(result.action)) exhausted.add(request.source);
    return result;
  }
  return async () => {
    const events = [];
    const unavailable:string[] = [];
    const retrying:{post:string;retryMs:number}[] = [];
    const fail = (post:string,error:unknown) => {
      unavailable.push(post);
      const retryMs = failures.record(post,error);
      if (retryMs) retrying.push({post,retryMs});
    };
    if (failures.skip(scope.post)) return {events:[],unavailable:[],suspended:failures.suspended()};
    for await (const request of agent.requests({ ...scope, skip, reconcile:idle?.reconcile, unavailable:fail })) {
      const post = request.source;
      scope.signal?.throwIfAborted();
      try {
        const result = await process(request);
        if (result) events.push({ post, ...result });
        failures.clear(post);
      } catch (error) {
        if (scope.signal?.aborted) throw error;
        fail(post,error);
      }
    }
    return { events, unavailable, suspended:failures.suspended(), ...retrying.length && { retrying } };
  };
}

async function checkRole(request:Released, input:Input) {
  const {values} = input;
  if (!allowedRole(input,request.team)) throw Error('Check the bot role and peers on the confirmed team.');
  const kind = values.text ? 'text' : 'code';
  if (!request.plan.kinds.includes(kind)) throw Error('Choose a role in this plan.');
  if (values.text) return;
  const source = localSource(values);
  if (!matchesProposal(request,source)) throw Error('Choose the source in this plan.');
  await verifyLocalBase(source);
}

function pinned(post:string, scan:()=>Promise<Result|undefined>) {
  return async () => {
    const result = await scan();
    const closed = result?.action === 'closed' || result?.action === 'limit';
    return { closed, events:result ? [{post,...result}] : [], unavailable:[], suspended:[] };
  };
}

function joinedScan(input:Input & ReturnType<typeof serviceTraffic>, url:string) {
  const { agent, values, signal } = input;
  const scope = joinScope(agent,url,values);
  const run = input.guard(workerRole(input,scope.publisher));
  const reserved = new Set([scope.from,scope.via,scope.publisher]);
  const peers = values.reviewer ? [values.reviewer] : values.by ?? [];
  if (peers.some(id=>reserved.has(id))) throw Error('Choose separate worker and reviewer bots.');
  return pinned(scope.post,async () => {
    signal?.throwIfAborted();
    const request = await joinedProposal(agent,scope);
    await checkRole(request,input);
    return request.report() ? { action:'closed' } : run(request);
  });
}

function listenerScan(input:Input & ReturnType<typeof serviceTraffic>) {
  const {agent,arg,values,signal,respond} = input;
  allow(values,'join','publisher','by','images','limit');
  if ((arg!=='codex' && arg!=='claude') || !values.limit) throw Error(agentUsage);
  const runner = {harness:arg,signal,respond,limit:pageSize(values),seconds:0} as const;
  if (values.join!==undefined) {
    const scope = joinScope(agent,values.join,values);
    const run = input.guard(followUps(agent,values,runner,scope.from));
    return pinned(scope.post,()=>run(scope));
  }
  const scope = route(input);
  const run = input.guard(followUps(agent,values,runner,scope.from));
  return watcher(agent,{...scope,signal},async(request,observe)=>{
    if (!('plan' in request) || !request.result) return undefined;
    const {team} = request;
    if (team && !team.workers.includes(agent.me) && !team.reviewers.includes(agent.me)) return undefined;
    return run({...scope,post:request.source,receipt:request.result.receipt},observe);
  },true);
}

export function serviceScan(options:Input) {
  const input = { ...options, ...serviceTraffic(options.agent, options.respond) };
  if (input.id==='listen') return listenerScan(input);
  if (input.values.join!==undefined) return joinedScan(input,input.values.join);
  const scope = route(input);
  const run = input.id === 'publish' ? publisherRole(input) : workerRole(input,scope.publisher);
  return watcher(input.agent,{ ...scope, signal:input.signal },input.guard(run));
}

function finishedScan(result: { events:unknown[]; closed?:boolean }) {
  return result.closed;
}

export async function serve(input:Input) {
  const { id, values } = input;
  const signal = input.signal ?? new AbortController().signal;
  const scan = serviceScan({ ...input, signal });
  signal.throwIfAborted();
  if (values.once) return scan();
  let errors = 0;
  for (;;) {
    try {
      const result = await retryRead(scan,id,signal);
      if (finishedScan(result)) return result;
      if (result.events.length + result.unavailable.length) console.log(JSON.stringify({ role:id, ...result }));
      errors = 0;
    } catch (error) {
      if (signal.aborted || ++errors >= 3) throw error;
      console.error(JSON.stringify({ role:id, scanFailed:true, attempts:errors }));
    }
    await pause(5000 * 2 ** errors,signal);
  }
}
