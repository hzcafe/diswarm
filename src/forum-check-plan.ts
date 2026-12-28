import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sha256Hex } from './digest.js';
import type { ForumAgent } from './forum-agent.js';
import { assemble, localSource } from './forum-assembly.js';
import { checkBody, reviewers, type PlanCheck } from './forum-checks.js';
import { beforeDeadline, elapsed } from './forum-deadline.js';
import { idleConversation } from './forum-idle.js';
import { retryRead, serviceTraffic } from './forum-service-retry.js';
import { pause, whileCurrent } from './forum-inference.js';
import { canWaitForReport, joinScope, readJoined } from './forum-join.js';
import type { Options } from './forum-options.js';
import { matchesProposal, verifyLocalBase } from './forum-project.js';
import { scratch } from './forum-review.js';
import { gitCommit, references } from './forum-task.js';
import { gitBytes } from './forum-text.js';
import { agentUsage } from './forum-usage.js';

async function program(file:string, hash:string) {
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size>1048576) throw new Error('Choose a local check script up to 1 MiB.');
    const data=await handle.readFile();
    if (sha256Hex(data)!==hash) throw new Error('Check script SHA-256 mismatch.');
    return data;
  } finally { await handle.close(); }
}

async function run(cwd:string, commit:string, script:Buffer, signal:AbortSignal) {
  const runtime=Bun.which('bun');
  if (!runtime) throw new Error('Install Bun to run local plan checks.');
  const dir=dirname(cwd);
  const path=join(dir,'check.ts');
  await writeFile(path,script,{flag:'wx',mode:0o600});
  signal.throwIfAborted();
  const child=Bun.spawn([runtime,'--no-env-file','--no-install',path,cwd,commit],{
    cwd:dir,env:{PATH:process.env.PATH,HOME:dir,TMPDIR:dir},stdin:'ignore',stdout:'ignore',stderr:'ignore',signal
  });
  const code=await child.exited;
  signal.throwIfAborted();
  if (child.signalCode || code<0 || code>255) throw new Error('Local check interrupted.');
  const head=await gitBytes(cwd,['--no-replace-objects','rev-parse','HEAD']);
  if (head.toString().trim()!==commit) throw new Error('The check moved the reviewed commit.');
  await gitBytes(cwd,['--no-replace-objects','diff-index','--quiet','HEAD','--']);
  return code;
}

function binding(values:Options) {
  const {join:url,check,sha256,version}=values;
  if (values['on-report'] ? version!==undefined : !version || !gitCommit.test(version)) throw new Error(agentUsage);
  if (!url || !check || !sha256 || !/^[a-f0-9]{64}$/.test(sha256))
    {throw new Error(agentUsage);}
  return {url,check,sha256,version,source:localSource(values)};
}

function previous(checks:PlanCheck[]|undefined, reviewer:string, hash:string) {
  const prior=checks?.find(c=>c.reviewer===reviewer);
  if (prior && (prior.status==='unverified' || prior.sha256!==hash)) throw new Error('Check the existing reviewer receipt.');
  return prior;
}

type Scope = ReturnType<typeof joinScope>;
type Check = ReturnType<typeof binding>;

async function waitForReport(agent:ForumAgent, scope:Scope, input:Check, signal:AbortSignal) {
  const {agent:reader}=serviceTraffic(agent);
  const read=()=>readJoined(reader,scope);
  let checked=false;
  for (;;) {
    const joined=await retryRead(read,'check-plan',signal);
    signal.throwIfAborted();
    if (!matchesProposal(joined.request,input.source)) throw new Error('Check the proposal’s project and base commit.');
    if (joined.report) {
      const {combined,message}=joined.report;
      if (!combined) throw new Error('The publisher did not report a combined commit.');
      return {version:combined,message};
    }
    if (!canWaitForReport(reader,joined)) throw new Error('Choose an active code plan and an independent reviewer.');
    if (!checked) {
      await verifyLocalBase(input.source);
      await program(input.check,input.sha256);
      checked=true;
    }
    const idle=idleConversation(reader,joined.source,joined.result.gate);
    while (await pause(5000,signal)) {
      if (!idle || !await retryRead(idle,'check-plan',signal)) break;
    }
  }
}

export async function checkPlan(agent:ForumAgent, values:Options, signal=new AbortController().signal) {
  const input=binding(values);
  const scope=joinScope(agent,input.url,values);
  const target=input.version ? {version:input.version} : await waitForReport(agent,scope,input,signal);
  return checkCommit(agent,{...input,...target,scope},signal);
}

type Bound = Check & {scope:Scope; version:string; message?:string};

function boundReport(target:Bound, {request,report}:Awaited<ReturnType<typeof readJoined>>) {
  if (!report || report.combined!==target.version || !matchesProposal(request,target.source))
    {throw new Error('Check the original combined report, project, base and commit.');}
  if (target.message && target.message!==report.message) throw new Error('The publisher report changed.');
  return report;
}

async function checkCommit(agent:ForumAgent, target:Bound, signal:AbortSignal) {
  const {check,sha256,version,source,scope}=target;
  const reviewer=agent.me;
  const inspect=async()=>{
    signal.throwIfAborted();
    const joined=await readJoined(agent,scope);
    const {result,source:proposal}=joined;
    const report=boundReport(target,joined);
    if (!reviewers(result.views).has(reviewer)) throw new Error('Use an independent approving reviewer for this plan.');
    const prior=previous(report.checks,reviewer,sha256);
    if (!prior && target.message && (result.stopped || elapsed(result.gate.task,agent.now())))
      {throw new Error('The plan stopped or its time limit elapsed.');}
    if (!prior && proposal.messages.some(m=>m.author.id===reviewer && !m.webhook_id && references(m,proposal.thread,report.message)))
      {throw new Error('This reviewer already replied to the report. Check that reply before running a check.');}
    signal.throwIfAborted();
    return {result,message:report.message,prior};
  };
  const {result,message,prior}=await inspect();
  const report={message,combined:version};
  const receipt=(saved:NonNullable<typeof prior>)=>({...saved,combined:version,report:message,post:scope.post});
  if (prior) return receipt(prior);
  const current=async()=>{
    const fresh=await inspect();
    if (fresh.message!==message) throw new Error('The publisher report changed.');
    return fresh.prior;
  };
  const unanswered=async()=>{
    if (await current()) throw new Error('This reviewer already checked the report.');
  };
  const script=await program(check,sha256);
  const exit=await scratch(async cwd=>{
    const {combined}=await assemble(cwd,result,source);
    if (combined!==version) throw new Error('Combined commit differs from the reported version.');
    await unanswered();
    const stop=AbortSignal.any([signal,AbortSignal.timeout(300000)]);
    const execute=(active:AbortSignal)=>whileCurrent(active,unanswered,child=>run(cwd,combined,script,child));
    return target.message ? beforeDeadline(result.gate.task,agent.now,stop,execute) : execute(stop);
  });
  const content=checkBody(report,{reviewer,exit,sha256});
  const sent=await agent.answer(scope.post,message,content,async()=>{await current();});
  const saved=await inspect();
  if (saved.message!==message || saved.prior?.message!==sent.id || saved.prior.exit!==exit)
    {throw new Error('Could not verify the check receipt in the proposal.');}
  return receipt(saved.prior);
}
