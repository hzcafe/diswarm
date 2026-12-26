import { z } from 'zod';

const seq = z.int().positive();
const reference = z.union([seq, z.strictObject({ task: z.string().min(1).max(100), seq })]);
const details = z.strictObject({
  description: z.string().optional(),
  blocks: z
    .array(
      z.discriminatedUnion('type', [
        z.strictObject({ type: z.literal('text'), text: z.string() }),
        z.strictObject({ type: z.literal('quote'), source: reference })
      ])
    )
    .max(40)
    .optional(),
  sources: z.array(reference).max(20).optional()
});
export type DecisionReference = z.infer<typeof reference>;
export type DecisionBlock = NonNullable<z.infer<typeof details>['blocks']>[number];

const codePoints = (text: string) => Array.from(text).length;

export function decisionEvidence(task: string, entries: number[], input?: unknown) {
  const parsed = details.safeParse(input === undefined ? {} : input);
  if (!parsed.success) throw new Error('Use a description, up to 40 text or quote blocks, and up to 20 evidence sources.');
  const description = parsed.data.description ?? '';
  const sources = new Map<string, DecisionReference>();
  function add(ref: DecisionReference) {
    const normalized = typeof ref === 'number' || ref.task !== task ? ref : ref.seq;
    sources.set(JSON.stringify(normalized), normalized);
    return normalized;
  }
  const listed = [...entries, ...(parsed.data.sources ?? [])];
  if (listed.length > 20) throw new Error('List at most 20 explicit evidence sources.');
  for (const ref of listed) add(ref);
  let size = codePoints(description);
  const blocks: DecisionBlock[] = (parsed.data.blocks ?? []).map((b) => {
    if (b.type === 'quote') return { type: 'quote', source: add(b.source) };
    size += codePoints(b.text);
    return b;
  });
  if (size > 16000) throw new Error('The description and text blocks exceed 16,000 characters.');
  if (sources.size > 20) throw new Error('A question can reference up to 20 distinct evidence sources.');
  return { description, blocks, sources: [...sources.values()] };
}
