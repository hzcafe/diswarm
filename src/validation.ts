import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

// Signed snapshots include extension fields and the original JSON field order.
export function wireValue<S extends z.ZodType>(schema: S) {
  return z.custom<z.input<S>>(value => schema.safeParse(value).success);
}

export function checked<T>(schema: z.ZodType<T>, value: unknown, message: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(message);
  return result.data;
}

export function commandRoute<C>(usage: string) {
  return <A extends unknown[], R>(schema: z.ZodType<A>, handle: (context: C, args: A) => R, message = usage) =>
    (context: C, values: string[]) => handle(context, checked(schema, values, message));
}

export function matchesFields<T extends object>(value: T, expected: Partial<T>): boolean {
  for (const key in expected) {
    if (value[key] !== expected[key] && !isDeepStrictEqual(value[key], expected[key])) return false;
  }
  return true;
}
