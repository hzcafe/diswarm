import { sha256Hex } from './digest.js';
import { defaultArtifacts, type ArtifactConfig } from './config.js';
import type { Delivery, UploadFile } from './types.js';
import { presentDelivery } from './references.js';
import { card } from './render.js';
import { unavailableReview } from './approvals.js';

export const oversizedReviewNotice = 'The full approval details exceed the attachment size limit. Use the private review on the card to read them in Discord.';
export const rejectedReviewNotice = 'Discord rejected the approval attachment. Use the private review on the card to read the request and respond.';
export const retryingReviewNotice = 'The full approval details are temporarily unavailable. Diswarm is retrying automatically. Approval buttons will appear when the details arrive.';

/** Remove only the notice added by our long-response renderer. */
export function withoutGeneratedFile(delivery: Delivery): Delivery {
  return { ...(delivery.file?.requiredForActions ? unavailableReview(delivery) : delivery), file: undefined, content: delivery.file
    ? delivery.content.replace(/\n\nFull text (?:attached|below)\.$/, '') : delivery.content };
}

interface UploadPass { delivery: Delivery; notes: string[]; omitGenerated: boolean; limits: ArtifactConfig }

const tooLarge = (file: Delivery['file'], limits: ArtifactConfig) => !!file && Buffer.byteLength(file.content) > Math.min(limits.maxFileBytes, limits.maxTotalBytes);

function omitGeneratedFile(pass: UploadPass, value: Delivery): Delivery {
  if (value.approvalReview || value.file?.requiredForActions) pass.notes.push(oversizedReviewNotice);
  else pass.notes.push(`${value.file?.name}: exceeds the attachment size limit. Full text is available in the local Codex session.`);
  pass.omitGenerated = true;
  pass.delivery = withoutGeneratedFile(pass.delivery);
  return withoutGeneratedFile(value);
}

function presentWithin(pass: UploadPass, selected: UploadFile[]): Delivery {
  let presented = presentDelivery(pass.delivery, selected);
  if (presented.content.length > 3400) {
    let bounded = card(presented.content, presented.card ?? { title: 'Diswarm' });
    if (pass.omitGenerated) bounded = withoutGeneratedFile(bounded);
    presented = { ...presented, content: bounded.content, file: presented.file ?? bounded.file };
  }
  return tooLarge(presented.file, pass.limits) ? omitGeneratedFile(pass, presented) : presented;
}

function acceptedFiles(pass: UploadPass, presented: Delivery, selected: UploadFile[]): UploadFile[] {
  const { limits, notes } = pass;
  let remaining = limits.maxTotalBytes - (presented.file ? Buffer.byteLength(presented.file.content) : 0);
  const accepted: UploadFile[] = [];
  for (const file of selected) {
    if (accepted.length >= limits.maxFiles) { notes.push('Additional files omitted: attachment count limit.'); break; }
    // Retained Discord attachments have empty buffers, but still count toward the budget.
    const size = Math.max(file.size, file.data.length);
    if (size > limits.maxFileBytes || size > remaining) {
      notes.push(`${file.name}: exceeds the attachment size limit.`); continue;
    }
    accepted.push(file); remaining -= size;
  }
  return accepted;
}

function uploadFiles(presented: Delivery, selected: UploadFile[]): UploadFile[] {
  if (!presented.file) return [...selected];
  const data = Buffer.from(presented.file.content);
  return [{ name: presented.file.name, data, size: data.length, kind: 'file', hash: sha256Hex(data) }, ...selected];
}

/** Apply upload limits before committing any attachment reference replacements. */
export function prepareUploads(delivery: Delivery, artifacts: UploadFile[] = [], limits: ArtifactConfig = defaultArtifacts) {
  const pass: UploadPass = { delivery, notes: [...delivery.artifactNotes ?? []], omitGenerated: false, limits };
  // An oversized generated transcript is dropped before anything parses it.
  if (tooLarge(delivery.file, limits)) omitGeneratedFile(pass, delivery);
  let selected = artifacts;
  // Rewriting can grow the response file and its share of the upload budget.
  // Only remove candidates; repeat from the original text until every label has a file.
  for (;;) {
    const presented = presentWithin(pass, selected);
    const accepted = acceptedFiles(pass, presented, selected);
    if (accepted.length !== selected.length) { selected = accepted; continue; }
    return { delivery: { ...presented, artifactNotes: [...new Set(pass.notes)] }, files: uploadFiles(presented, selected) };
  }
}
