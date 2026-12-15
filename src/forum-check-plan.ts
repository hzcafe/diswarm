import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sha256Hex } from './digest.js';
import type { ForumAgent } from './forum-agent.js';
import { assemble, localSource } from './forum-assembly.js';
import { checkBody, reviewers, type PlanCheck } from './forum-checks.js';
import { whileCurrent } from './forum-inference.js';
import { joinScope, readJoined } from './forum-join.js';
import type { Options } from './forum-options.js';
import { matchesProposal } from './forum-project.js';
import { scratch } from './forum-review.js';
import { gitCommit, references } from './forum-task.js';
import { gitBytes } from './forum-text.js';
import { agentUsage } from './forum-usage.js';

async function program(file:string, hash:string) {
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await handle.stat();
    if (!stat.isFile() || !stat.size || stat.size>1048576) throw Error('Choose a local check script up to 1 MiB.');
    const data=await handle.readFile();
    if (sha256Hex(data)!==hash) throw Error('Check script SHA-256 mismatch.');
    return data;
  } finally { await handle.close(); }
}

async function run(cwd:string, commit:string, script:Buffer, signal:AbortSignal) {
  const runtime=Bun.which('bun');
  if (!runtime) throw Error('Install Bun to run local plan checks.');
  const dir=dirname(cwd);
  const path=join(dir,'check.ts');
  await writeFile(path,script,{flag:'wx',mode:0o600});
  signal.throwIfAborted();
  const child=Bun.spawn([runtime,'--no-env-file','--no-install',path,cwd,commit],{
    cwd:dir,env:{PATH:process.env.PATH,HOME:dir,TMPDIR:dir},stdin:'ignore',stdout:'ignore',stderr:'ignore',signal
  });
  const code=await child.exited;
  signal.throwIfAborted();
  if (child.signalCode || code<0 || code>255) throw Error('Local check interrupted.');
  const head=await gitBytes(cwd,['--no-replace-objects','rev-parse','HEAD']);
  if (head.toString().trim()!==commit) throw Error('The check moved the reviewed commit.');
  await gitBytes(cwd,['--no-replace-objects','diff-index','--quiet','HEAD','--']);
  return code;
}

function binding(values:Options) {
  const {join:url,check,sha256,version}=values;
  if (!url || !check || !sha256 || !/^[a-f0-9]{64}$/.test(sha256) || !version || !gitCommit.test(version))
    throw Error(agentUsage);
  return {url,check,sha256,version,source:localSource(values)};
}

function previous(checks:PlanCheck[]|undefined, reviewer:string, hash:string) {
  const prior=checks?.find(c=>c.reviewer===reviewer);
  if (prior && (prior.status==='unverified' || prior.sha256!==hash)) throw Error('Check the existing reviewer receipt.');
  return prior;
}

export async function checkPlan(agent:ForumAgent, values:Options, signal?:AbortSignal) {
  const {url,check,sha256,version,source}=binding(values);
  const scope=joinScope(agent,url,values);
  const reviewer=agent.me;
  const inspect=async()=>{
    signal?.throwIfAborted();
    const {request,result,report,source:proposal}=await readJoined(agent,scope);
    if (!report || report.combined!==version || !matchesProposal(request,source))
      throw Error('Check the original combined report, project, base and commit.');
    if (!reviewers(result.views).has(reviewer)) throw Error('Use an independent approving reviewer for this plan.');
    const prior=previous(report.checks,reviewer,sha256);
    if (!prior && proposal.messages.some(m=>m.author.id===reviewer && !m.webhook_id && references(m,proposal.thread,report.message)))
      throw Error('This reviewer already replied to the report. Check that reply before running a check.');
    signal?.throwIfAborted();
    return {result,message:report.message,prior};
  };
  const {result,message,prior}=await inspect();
  const report={message,combined:version};
  const receipt=(saved:NonNullable<typeof prior>)=>({...saved,combined:version,report:message,post:scope.post});
  if (prior) return receipt(prior);
  const current=async()=>{
    if ((await inspect()).message!==message) throw Error('The publisher report changed.');
  };
  const script=await program(check,sha256);
  const exit=await scratch(async cwd=>{
    const {combined}=await assemble(cwd,result,source);
    if (combined!==version) throw Error('Combined commit differs from the reported version.');
    await current();
    const timeout=AbortSignal.timeout(300000);
    const stop=signal ? AbortSignal.any([signal,timeout]) : timeout;
    return whileCurrent(stop,current,active=>run(cwd,combined,script,active));
  });
  const content=checkBody(report,{reviewer,exit,sha256});
  const sent=await agent.answer(scope.post,message,content,current);
  const saved=await inspect();
  if (saved.message!==message || saved.prior?.message!==sent.id || saved.prior.exit!==exit)
    throw Error('Could not verify the check receipt in the proposal.');
  return receipt(saved.prior);
}
