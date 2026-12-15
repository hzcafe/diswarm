import type { ForumAgent } from './forum-agent.js';
import type { Options } from './forum-options.js';
import { discordId } from './forum-task.js';
import { agentUsage } from './forum-usage.js';
import { readRecovery } from './forum-service-retry.js';

type Scope = { post?:string; signal?:AbortSignal };
type Discover<T> = (skip:(id:string)=>boolean, fail:(post:string,error:unknown)=>void)=>AsyncIterable<T>;

export function serviceScope(values:Options):{from:string;post?:string;after?:string} {
  if (values.from?.length!==1 || (values.post===undefined)===(values.after===undefined)) throw Error(agentUsage);
  const position = values.post!==undefined ? {post:discordId(values.post)} : {after:discordId(values.after)};
  return {from:discordId(values.from[0]),...position};
}

export function watchPosts<T extends {source:string}, R extends {action:string}>(
  agent:ForumAgent, scope:Scope, discover:Discover<T>, process:(request:T)=>Promise<R|undefined>
) {
  const failures = readRecovery(agent.now);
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
    for await (const request of discover(failures.skip,fail)) {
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
