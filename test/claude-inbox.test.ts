import { expect, test } from 'bun:test';
import { Inbox } from '../src/claude-query.js';

test('a Claude input stream keeps unread prompts across readers and drains them on close', async () => {
  const inbox = new Inbox();
  inbox.send('one');
  inbox.send('two');
  for await (const input of inbox) {
    expect(input.message.content).toBe('one');
    break;
  }
  const reader = inbox[Symbol.asyncIterator]();
  expect((await reader.next()).value?.message.content).toBe('two');
  const waiting = reader.next();
  const other = inbox[Symbol.asyncIterator]();
  inbox.send('three', { priority: 'now' });
  inbox.send('four');
  inbox.close();
  inbox.send('late');
  inbox.close();
  expect((await waiting).value).toMatchObject({ message: { content: 'three' }, priority: 'now' });
  expect((await other.next()).value?.message.content).toBe('four');
  expect((await reader.next()).done).toBe(true);
});
