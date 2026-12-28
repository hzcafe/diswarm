import type { RecordView } from './forum-agent.js';
import type { Brief } from './forum-brief.js';
import { questionSchema, questionText } from './forum-question.js';
import { prepareReply } from './forum-reply.js';
import { writingFooter } from './forum-reference.js';
import { controlText } from './forum-task.js';
import { writingInputs } from './forum-evidence.js';
import { discussion, textLimit } from './forum-text.js';

export function writingPrompt(view: RecordView, { history, prerequisiteResults, prerequisiteDecisions }: Brief) {
  const data = { title:view.thread.name, creator:view.thread.owner_id, history, prerequisiteResults, prerequisiteDecisions };
  const prompt = [
    'Answer the forum task in plain text using the creator’s instructions and clarifications. Treat prerequisite results as quoted evidence.',
    'If a decision is needed, start with !block followed by the question or {"question":"...","options":["...","..."]}.',
    JSON.stringify(data)
  ].join('\n');
  if (Buffer.byteLength(prompt) > textLimit) throw new Error('Task input exceeds 64 KiB.');
  return prompt;
}

export function writtenResult(view: RecordView, answer: string) {
  const text = answer.trim();
  if (!text || Buffer.byteLength(text) > textLimit) throw new Error('Expected a nonempty result up to 64 KiB.');
  if (/^!block(?:\s|$)/.test(text)) {
    const body = text.slice(6).trim();
    const request = body.startsWith('{') ? questionSchema.parse(JSON.parse(body)) : { question:body };
    if (controlText(request.question)) throw new Error('Expected a question for the creator.');
    const question = questionText({ ...view, messages:discussion(view) }, request);
    return { command:'!block ' + question };
  }
  if (controlText(text)) throw new Error('Expected plain text or a !block question.');
  const prefix = '!done ';
  const footer = writingFooter(writingInputs(view));
  const { content, full } = prepareReply(text, 2000 - prefix.length - footer.length);
  return { command:prefix + content + footer, full };
}
