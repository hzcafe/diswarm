import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { FixtureRepository, scriptedFactoryInteraction } from './swarm-factory-fixture.js';
import type { PilotForge } from './swarm-forge-fixture.js';
import type { DiscordAdapter } from '../src/discord.js';

export function publicationRepository(root: string, forge: PilotForge, reopen = false) {
  const { repository, repositoryId, installationId } = forge.config;
  const provider = new FixtureRepository(root, 'publication-webhook', repositoryId, installationId, reopen);
  provider.config.repository = repository;
  return provider;
}

// The webhook uses the branch actually accepted by the disposable forge, including when its
// opening HTTP acknowledgement was lost. No run or task identifier is supplied by this webhook.
export async function sendPublicationCallbacks(provider: FixtureRepository, forge: PilotForge, port: number, time = Date.now()) {
  const pull = forge.snapshot().pulls[0]!;
  assert(pull);
  const head = forge.git('rev-parse', pull.head),
    number = pull.number;
  const root = provider.item(number, time, 'pull_request');
  Object.assign(root.pull_request as object, {
    user: { id: pull.author, login: 'fixture-publisher[bot]' },
    title: pull.title,
    head: { repo: provider.identity(), sha: head }
  });
  const review = provider.review(number, time, head);
  review.review.body = 'Checked the published candidate.';
  review.pull_request = structuredClone(root.pull_request);
  const delivery = randomUUID();
  assert.equal(await provider.send(port, 'pull_request_review', review, delivery), 204);
  assert.equal(await provider.send(port, 'pull_request', root), 204);
  assert.equal(await provider.send(port, 'pull_request_review', review, delivery), 204);
  return { head, number, delivery, review: review.review.id };
}

export async function onboardPublicationRepository(
  adapter: DiscordAdapter,
  guild: string,
  post: { id: string },
  member: string,
  provider: FixtureRepository
) {
  const press = (action: string, values: Record<string, string | number>, button?: string) =>
    scriptedFactoryInteraction(adapter, guild, post, member, action, values, button);
  const proposal = await press('onboard', { repository: provider.config.repository });
  const id = /Proposal `([0-9a-f-]+)`/.exec(proposal.content)?.[1];
  assert(id, proposal.content);
  const preview = await press('review', { id });
  const control = preview.controls.find((c) => c.label === 'Approve mapping');
  assert(control, preview.content);
  assert((await press('', {}, control.custom_id)).content.includes('approved'));
  return id;
}
