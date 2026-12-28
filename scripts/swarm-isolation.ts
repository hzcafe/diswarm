import { registryPath } from '../src/install.js';
import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';

/** Snapshot an unrelated session before the pilot, then check the production bridge by exact routing IDs. */
export function observeProduction(stateDir: string) {
  const path = registryPath(stateDir);
  if (!existsSync(path)) return undefined;
  const read = <T>(work: (db: Database) => T) => {
    const db = new Database(path, { readonly: true });
    try { return db.transaction(() => work(db))(); } finally { db.close(); }
  };
  const baseline = read(db => db.query<{ thread: string; inputs: number }, []>(`
    SELECT i.threadId AS thread, COUNT(*) AS inputs FROM inputs i JOIN bindings b ON b.threadId=i.threadId
    GROUP BY i.threadId ORDER BY COUNT(*) DESC,i.threadId LIMIT 1`).get());
  return (jobs: Array<{ id: string; thread: string | null }>, forumMessages: string[], guest?:{worker:string;agent:string}) => read(db => {
    if(guest){
      const external=jobs.filter(job=>job.id===guest.worker);
      assert.equal(external.length,1);
      assert.equal(external[0]!.thread,null);
    }
    const threads = jobs.filter(job=>job.id!==guest?.worker).map(job => job.thread);
    assert(threads.length && threads.every(Boolean) && new Set(threads).size === threads.length);
    const ids = [...jobs.map(job => job.id), ...forumMessages,...(guest?[guest.agent]:[])];
    const receipt = db.query<{ bindings: number; inputs: number; approvals: number; routedMessages: number }, [string, string]>(`
      WITH workers(id) AS (SELECT value FROM json_each(?)), messages(id) AS (SELECT value FROM json_each(?))
      SELECT (SELECT COUNT(*) FROM bindings WHERE threadId IN workers) AS bindings,
        (SELECT COUNT(*) FROM inputs WHERE threadId IN workers) AS inputs,
        (SELECT COUNT(*) FROM approvals WHERE threadId IN workers) AS approvals,
        (SELECT COUNT(*) FROM inputs WHERE id IN messages) AS routedMessages`).get(JSON.stringify(guest?[...threads,guest.worker,guest.agent]:threads), JSON.stringify(ids));
    assert.deepEqual(receipt, { bindings: 0, inputs: 0, approvals: 0, routedMessages: 0 });
    const unrelated = baseline && { thread: baseline.thread, before: baseline.inputs,
      after: db.query<{ n: number }, [string]>('SELECT count(*) AS n FROM inputs WHERE threadId=?').get(baseline.thread)!.n };
    assert(!unrelated || !threads.includes(unrelated.thread));
    return { production: receipt, unrelated };
  });
}
