import { expect, test } from 'bun:test';
import { KeyedQueue, limitConcurrency, shareInFlight } from '../src/keyed-queue.js';

test('queued work survives a predecessor’s failure and runs independently on other keys', async () => {
  const queue = new KeyedQueue();
  const first = Promise.withResolvers<void>(); const second = Promise.withResolvers<string>();
  const order: number[] = [];
  const failed = queue.run('a', () => first.promise);
  const retried = queue.run('a', () => {
    order.push(2);
    return second.promise;
  });
  expect(await queue.run('b', async () => 'independent')).toBe('independent');
  expect(order).toEqual([]);

  first.reject(new Error('first write failed'));
  await expect(failed).rejects.toThrow('first write failed');
  const last = queue.run('a', async () => { order.push(3); });
  let settled = false;
  const drain = queue.settled().then(() => { settled = true; });
  await queue.run('b', async () => {});
  expect(order).toEqual([2]);
  expect(settled).toBe(false);

  second.resolve('accepted');
  expect(await retried).toBe('accepted');
  await drain;
  expect(order).toEqual([2, 3]);
  await last;
});

test('overlapping requests share one result, including reentrant requests and retried failures', async () => {
  const pending = new Map<string, Promise<number>>();
  const gate = Promise.withResolvers<number>();
  const unexpected = () => { throw new Error('started twice'); };
  let reentrant: Promise<number> | undefined;
  const first = shareInFlight(pending, 'one', () => {
    reentrant = shareInFlight(pending, 'one', unexpected);
    return gate.promise;
  });
  expect(first).toBe(reentrant!);
  expect(shareInFlight(pending, 'one', unexpected)).toBe(first);
  expect(await shareInFlight(pending, 'two', async () => 2)).toBe(2);
  gate.reject(new Error('disconnected'));
  await expect(first).rejects.toThrow('disconnected');
  await expect(shareInFlight(pending, 'one', unexpected)).rejects.toThrow('started twice');
  expect(await shareInFlight(pending, 'one', async () => 1)).toBe(1);
  expect(pending.size).toBe(0);
});

test('failed work hands a concurrency slot to the oldest waiter', async () => {
  const run = limitConcurrency(() => 1); const first = Promise.withResolvers<void>(); const second = Promise.withResolvers<void>();
  const order: string[] = [];
  const failed = run(() => first.promise);
  const waiting = run(() => { order.push('second'); return second.promise; });
  const last = run(async () => { order.push('third'); });
  expect(order).toEqual([]);
  first.reject(new Error('read failed'));
  await expect(failed).rejects.toThrow('read failed');
  expect(order).toEqual(['second']);
  second.resolve();
  await Promise.all([waiting, last]);
  expect(order).toEqual(['second', 'third']);
});
