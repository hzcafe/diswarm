import assert from 'node:assert/strict';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { isMainThread, Worker } from 'node:worker_threads';
import type { ReaderJob, ReaderReply } from '../src/board-analytics-reader.js';

// Preloaded only by smoke-release inside each downloaded executable. Resolve the secondary
// entry point relative to its embedded main module while the working directory has no sources.
if (isMainThread) {
  const fixture = JSON.parse(process.env.DISWARM_ANALYTICS_FIXTURE!);
  const worker = new Worker(new URL('./board-analytics-reader.js', pathToFileURL(Bun.main)));
  try {
    const received = once(worker, 'message');
    worker.postMessage({
      filename: fixture.filename,
      query: {
        kind: 'report',
        forum: fixture.forum,
        partition: fixture.forum,
        member: fixture.member,
        from: Date.now() - 86400000,
        to: Date.now() + 1,
        tasks: []
      }
    } satisfies ReaderJob, []);
    const [reply] = (await received) as [ReaderReply];
    if ('error' in reply) throw new Error(reply.error);
    assert('report' in reply.data);
    assert(reply.data.report.posters.some((p) => p.actor === 'agent:' + fixture.agent && p.messages === 1));
  } finally {
    await worker.terminate();
  }
}
