import { temporaryDiscordFailure } from './chat.js';
import type { ForumAgent } from './forum-agent.js';
import { pause } from './forum-inference.js';
import { nativeReply, type Respond } from './forum-native.js';

class ReadOutage extends Error {
  constructor(error:unknown, readonly minimum:number) {
    super('Temporary Discord read failure.',{cause:error});
  }
}

function readFailed(error:unknown):never {
  if (!temporaryDiscordFailure(error)) throw error;
  const wait = error && typeof error==='object' && 'retryAfter' in error ? Number(error.retryAfter) : 0;
  if (wait > 2_147_483_647) throw error;
  throw new ReadOutage(error, wait > 0 ? Math.ceil(wait) : 0);
}

function backoff(error:ReadOutage, attempts:number) {
  const base = Math.min(50_000, 5_000 * 2 ** (attempts-1));
  return Math.max(error.minimum, Math.round(base * (1 + Math.random()/5)));
}

export async function retryRead<T>(read:()=>Promise<T>, role:string, signal:AbortSignal) {
  let attempts = 0;
  for (;;) {
    signal.throwIfAborted();
    try { return await read(); }
    catch (error) {
      if (!(error instanceof ReadOutage)) throw error;
      signal.throwIfAborted();
      const retryMs = backoff(error,++attempts);
      console.error(JSON.stringify({role,readFailed:true,attempts,retryMs}));
      await pause(retryMs,signal);
    }
  }
}

export function serviceConnect<T>(connect:()=>Promise<T>, signal:AbortSignal) {
  return retryRead(()=>connect().catch(readFailed),'connect',signal);
}

// A failed lookup after model dispatch or a write can leave billable work or an unconfirmed receipt.
export function serviceTraffic(agent: ForumAgent, respond: Respond = nativeReply) {
  let dispatched = 0;
  const observed = agent.observeRequests(() => { dispatched++; },readFailed);
  const model:Respond = (...args) => { dispatched++; return respond(...args); };
  function guard<A extends unknown[], T>(run:(...args:A)=>Promise<T>) {
    return async (...args:A) => {
      const before = dispatched;
      try { return await run(...args); }
      catch (error) {
        if (error instanceof ReadOutage && dispatched !== before) throw error.cause;
        throw error;
      }
    };
  }
  return {agent:observed, respond:model, guard};
}

type Failure = { errors:number; reads:number; until:number };

export function readRecovery(now:()=>number) {
  const failed = new Map<string,Failure>();
  function record(id:string,error:unknown) {
    const prior = failed.get(id);
    const outage = error instanceof ReadOutage;
    const errors = (prior?.errors ?? 0) + Number(!outage);
    const reads = outage ? (prior?.reads ?? 0) + 1 : 0;
    const wait = outage ? backoff(error,reads) : 0;
    failed.set(id,{errors,reads,until:now()+wait});
    return wait;
  }
  function skip(id?:string) {
    if (!id) return false;
    const entry = failed.get(id);
    return !!entry && (entry.errors >= 3 || now() < entry.until);
  }
  const suspended = () => [...failed].filter(([,f])=>f.errors>=3).map(([id])=>id);
  return {record,skip,suspended,clear:(id:string)=>failed.delete(id)};
}
