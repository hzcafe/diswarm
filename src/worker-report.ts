import { z } from 'zod';

export const workerReport = z.object({
  status: z.enum(['completed', 'blocked', 'failed']),
  summary: z.string().refine(text => text.length <= 2000 && !!text.trim()).trim(),
});

// Role-specific fields are checked by the supervisor that owns their evidence.
const envelope = workerReport.loose();
export function readWorkerReport(text: string) {
  try { return envelope.safeParse(JSON.parse(text)).data; }
  catch { return undefined; }
}

export function outputSchema(report: z.ZodObject): Record<string, unknown> {
  const { $schema: _schema, ...schema } = report.toJSONSchema({
    override({ jsonSchema }) {
      // Zod adds JS safe-integer bounds to every integer. Keep those checks on the host.
      if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
    },
  });
  return schema;
}
