import { validChoices } from './forum-question.js';
import type { ApprovalQuestion } from './types.js';

export type QuestionFormat = (json: string) => string;
const unavailable = 'Codex did not provide a public question for the forum.';

function lines(q: ApprovalQuestion) {
  const options = (q.options ?? []).map(o => '- ' + o.label + (o.description?.trim() ? ' — ' + o.description : ''));
  return [q.question.trim(), ...options].join('\n');
}

function single(q: ApprovalQuestion) {
  const options = q.options?.map(o => o.label);
  if (options?.length && !validChoices(options)) return { question: lines(q) };
  const notes = q.options?.filter(o => o.description?.trim()).map(o => o.label + ' — ' + o.description);
  const question = [q.question.trim(), ...(notes ?? [])].join('\n');
  return { question, options, multiple: q.multiSelect ?? false };
}

// One task has one open decision. A group needs one written reply that keeps every question in order.
export function forumQuestion(questions: ApprovalQuestion[] | undefined, format?: QuestionFormat) {
  const first = questions?.[0];
  if (!first || questions.length > 5 || questions.some(q => q.isSecret || !q.question.trim())) throw new Error(unavailable);
  if (!format) return questions.map(lines).join('\n\n');
  const request = questions.length === 1 ? single(first)
    : { question: questions.map((q, index) => (index + 1) + '. ' + lines(q)).join('\n\n') };
  return format(JSON.stringify(request));
}
