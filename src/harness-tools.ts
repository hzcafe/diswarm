import { z } from 'zod';

export type ToolContent = { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string };
export type ReplyPhase = 'progress' | 'final';
export interface SessionTools {
  reply(messageId: string, text: string, phase?: ReplyPhase): void;
  image(messageId: string, index: number): Extract<ToolContent, { type: 'image' }>;
}
export interface HarnessTool {
  name: string;
  description: string;
  inputSchema: { type: 'object'; [key: string]: unknown };
  run(ctx: SessionTools, args: unknown): Promise<ToolContent[]>;
}

export function harnessTool<S extends z.ZodObject>(name: string, description: string, schema: S,
  run: (context: SessionTools, input: z.output<S>) => ToolContent[] | Promise<ToolContent[]>): HarnessTool {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) throw Error('Invalid harness tool name.');
  const { $schema, ...json } = z.toJSONSchema(schema, { target: 'draft-7' });
  return { name, description, inputSchema: { ...json, type: 'object' }, run: async (ctx, args) => run(ctx, schema.parse(args)) };
}

const messageId = z.string().min(1).max(128);
export const replyTool = harnessTool('reply', 'Update the response card for this Discord message. Use progress while working and final for the finished answer. Each update replaces the displayed text.',
  z.strictObject({ message_id: messageId, text: z.string().min(1).max(64000), phase: z.enum(['progress', 'final']).optional() }), (ctx, args) => {
    if (!args.text.trim()) throw Error('A reply must contain text.');
    ctx.reply(args.message_id, args.text, args.phase);
    return [{ type: 'text', text: 'Discord response acknowledged.' }];
  });
export const imageTool = harnessTool('read_image', 'Read one image preview from the originating Discord message.',
  z.strictObject({ message_id: messageId, index: z.number().int().nonnegative() }),
  (ctx, args) => [ctx.image(args.message_id, args.index)]);
