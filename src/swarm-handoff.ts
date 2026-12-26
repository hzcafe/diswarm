import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { BoardEvidenceFull } from './board-service.js';
import type { ReviewCandidate } from './board.js';
import { readSharedFile } from './artifacts.js';
import { defaultArtifacts } from './config.js';
import { candidateFile, workerSpec } from './swarm-provider.js';
import type { SwarmCore } from './swarm-core.js';
import type { WorkerStops } from './swarm-stop.js';
import { principal, type Job, type LaunchSpec, type Review } from './swarm-job.js';

type Snapshot = NonNullable<Awaited<ReturnType<typeof readSharedFile>>>;
interface Handoff { j: Job; spec: LaunchSpec; summary: string; submittedHash: string | undefined; base: string; sizeLimit: number }

const isFull = (error: unknown): error is Error =>
  error instanceof BoardEvidenceFull || (error instanceof Error && error.message === 'Board evidence storage is full');

/** An implementer's candidate patch going to its independent reviewer. */
export class WorkerHandoffs {
  constructor(private readonly core: SwarmCore, private readonly stops: WorkerStops) {}

  private async readCandidate({ j, spec, sizeLimit }: Handoff): Promise<Snapshot | undefined> {
    const snapshot = await readSharedFile(join(spec.cwd, candidateFile(j.id)), [spec.cwd], sizeLimit).catch(() => undefined);
    return snapshot?.bytes.length ? snapshot : undefined;
  }
  private digestError(handoff: Handoff, hash: string) {
    return handoff.submittedHash && handoff.submittedHash !== hash
      ? 'The checkout patch no longer matches the digest submitted by the enrolled worker.' : undefined;
  }
  private async managedHandoff(handoff: Handoff) {
    const { core } = this;
    const { j, base, summary, submittedHash } = handoff;
    const authorize = async () => {
      const reason = await this.stops.dispatchStop(j);
      if (reason) throw new Error(reason);
    };
    await core.board.postWorker({ actor: principal(j.id), request: j.id + '-candidate', input: { run: j.id, key: 'candidate' }, id: j.task, text: `Candidate for independent review at base ${base}.\n${summary}`, files: async () => {
        const snapshot = await this.readCandidate(handoff);
        if (!snapshot) throw new BoardEvidenceFull('The implementer did not supply a readable candidate patch within the attachment limit.');
        const error = this.digestError(handoff, snapshot.result.artifact.hash);
        if (error) throw new BoardEvidenceFull(error);
        return [{ ...snapshot.result.artifact, data: snapshot.bytes }];
      }, authorize: submittedHash ? authorize : undefined }).catch(error => {
      if (isFull(error)) return core.finish(j, 'fail', error.message);
      throw error;
    });
    core.dirty.add(j.id);
  }
  private postCandidate(handoff: Handoff, snapshot: Snapshot) {
    const { core } = this;
    const { j, spec, base, summary } = handoff;
    const file = snapshot.result.artifact;
    const pair = core.review(j.id);
    if (!pair || pair.candidate || pair.reviewer || core.stopping(j)) return;
    const { seq } = core.board.post({ actor: principal(j.id), request: j.id + '-candidate', input: { hash: file.hash }, id: j.task, entry: {
        text: `Candidate for independent review at base ${base}. SHA-256 ${file.hash}.\n${summary}`,
        files: [file]
      }, files: [{ ...file, data: snapshot.bytes }] });
    const candidate: ReviewCandidate = {
      entry: seq,
      hash: file.hash,
      revision: spec.revision,
      ...(base === spec.revision ? {} : { base })
    };
    core.db
      .query('UPDATE board_worker_reviews SET candidate=?,hash=? WHERE implementer=? AND reviewer IS NULL')
      .run(JSON.stringify(candidate), file.hash, j.id);
  }
  private async localHandoff(handoff: Handoff) {
    const { core } = this;
    const { j } = handoff;
    const snapshot = await this.readCandidate(handoff);
    if (!snapshot) return core.finish(j, 'fail', 'The worker did not provide a readable, nonempty candidate patch within the attachment limit.');
    if (core.isClosed()) return undefined;
    if (await this.stops.stopIfNeeded(j)) return undefined;
    const error = this.digestError(handoff, snapshot.result.artifact.hash);
    if (error) return core.finish(j, 'fail', error);
    try {
      core.board.transaction(() => this.postCandidate(handoff, snapshot));
      core.dirty.add(j.id);
    } catch (failure) {
      if (!(failure instanceof BoardEvidenceFull)) throw failure;
      await core.finish(j, 'fail', 'The board could not retain the candidate patch for independent review.');
    }
    return undefined;
  }
  async handoff(j: Job, spec: LaunchSpec, summary: string, submittedHash?: string): Promise<void> {
    const limits = this.core.bridge.config.artifacts ?? defaultArtifacts;
    if (!limits.enabled) return this.core.finish(j, 'fail', 'Review requires file sharing.');
    const base = spec.checkoutRevision ?? spec.revision;
    const sizeLimit = Math.min(limits.maxFileBytes, limits.maxTotalBytes, j.ticket ? 4 * 1024 * 1024 : Infinity);
    const handoff: Handoff = { j, spec, summary, submittedHash, base, sizeLimit };
    return j.ticket ? this.managedHandoff(handoff) : this.localHandoff(handoff);
  }

  private candidateMatches(j: Job, spec: LaunchSpec, review: Review, candidate: ReviewCandidate) {
    const receiptMatches = Boolean(j.ticket) || this.core.candidateEntry(j.id, review.hash)?.seq === candidate.entry;
    return receiptMatches && candidate.hash === review.hash && candidate.revision === spec.revision &&
      (candidate.base ?? candidate.revision) === (spec.checkoutRevision ?? spec.revision);
  }
  private reviewerSpec(j: Job, spec: LaunchSpec, candidate: ReviewCandidate): LaunchSpec {
    const { core } = this;
    const swarm = core.bridge.config.swarm;
    if (!swarm) throw new Error('The swarm is not configured in this bridge.');
    return {
      ...workerSpec({ ...swarm, repository: spec.repository, revision: spec.revision }, randomUUID()),
      reviewInMetadata: true,
      discussion: core.runs.ownerOf(j.id) ? core.board.snapshotDiscussion(core.board.scopedTask(j.task)) : spec.discussion,
      prerequisites: spec.prerequisites, candidate
    };
  }
  reserveReviewer(j: Job, spec: LaunchSpec, review: Review, accepted: string) {
    const { core } = this;
    const candidate: ReviewCandidate = JSON.parse(accepted);
    if (!this.candidateMatches(j, spec, review, candidate))
      {return core.finish(j, 'fail', j.ticket ? 'The accepted patch has a different checkout base.'
        : 'The accepted candidate no longer matches its review receipt.');}
    core.board.transaction(() => {
      const pair = core.review(j.id);
      if (pair?.candidate !== review.candidate || pair.reviewer || core.stopping(j)) return;
      if (!j.ticket) {
        core.board.work({ actor: principal(j.id), request: j.id + '-handoff', action: 'release', id: j.task, epoch: j.epoch });
        core.end(j); // The local replacement claim verifies that its predecessor has ended.
      }
      const next = this.reviewerSpec(j, spec, candidate);
      core.reserve(next, j, j.id + '-review', j.id);
      core.runs.inherit(j.id, next.id);
      core.db.query('UPDATE board_worker_reviews SET reviewer=? WHERE implementer=?').run(next.id, j.id);
      if (j.ticket) core.end(j);
    });
    if (j.ticket) core.wake();
    return undefined;
  }
}
