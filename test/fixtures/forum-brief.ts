import { alice, bob, owner } from './forum.js';
import { reviewFixture } from './forum-review.js';
import { forumCommand } from '../../src/forum-cli.js';
import type { Respond } from '../../src/forum-native.js';

export function briefFixture(project?: string, withGate = false) {
  const d = reviewFixture();
  const target = project ? 'in ' + project : 'at ' + d.base;
  const gate = withGate ? d.create('Decision', '!task\nSelect the verification code.') : undefined;
  const needs = gate ? ' after <#' + gate + '>' : '';
  const post = d.create('From a phone', '!task <@' + alice + '> ' + target + needs + '\nUpdate receipt.txt as instructed by the attached brief.');
  const messages = d.posts.get(post)!.messages;
  const attachment = (filename: string, data: Buffer) => {
    const id = String(400000000000000000n + BigInt(d.files.size));
    d.files.set(id, data);
    const url = 'https://cdn.discordapp.com/attachments/' + post + '/' + id + '/' + encodeURIComponent(filename) + '?hm=fixture-secret';
    return { id, filename, url, size: data.length };
  };
  const flags = ['--ready', '--from', owner, '--post', post, '--base', d.base, '--limit', '1'];
  if (project) flags.push('--project', project);
  const author = [...flags, '--reviewer', bob, '--path', 'receipt.txt', '--request', 'first', ...d.repo];
  const reviewer = [...flags, '--by', alice, '--after', post, '--repo', d.second];
  const work = async (respond: Respond, ...args: string[]) =>
    forumCommand(await d.open(alice), ['work', 'codex', ...author, ...args], respond);
  const review = async (respond: Respond, ...args: string[]) =>
    forumCommand(await d.open(bob), ['review', 'claude', ...reviewer, ...args], respond);
  return { ...d, attachment, gate, post, messages, author, reviewer, work, review, [Symbol.dispose]: d.cleanup };
}
