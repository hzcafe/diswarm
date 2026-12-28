import { expect, test } from 'bun:test';
import { z } from 'zod';
import { matchesFields, wireValue } from '../src/validation.js';

test('receipt fields allow extra envelope metadata and require complete nested authors and files', () => {
  const author = { actor: 'alice', profile: null };
  const attachment = { id: '42', size: 3 };
  const expected = { author, attachments: [attachment], revision: 4 };
  const receipt = { ...structuredClone(expected), thread: 'native' };
  const matches = (value: typeof expected) => matchesFields(value, expected);
  const extraAuthor = { ...author, principal: 'bob' };
  expect(matches(receipt)).toBe(true);
  expect(matches({ ...receipt, author: extraAuthor })).toBe(false);
  expect(matches({ ...receipt, attachments: [{ ...attachment, id: '41' }] })).toBe(false);
  expect(matches({ ...receipt, attachments: [attachment, attachment] })).toBe(false);
  expect(matches({ ...receipt, revision: 5 })).toBe(false);
});

test('wire validation preserves the signed bytes of older receipts with nested extension fields', () => {
  const source = '{"extension":false,"revision":3,"author":{"legacy":1,"id":"42"}}';
  const receipt = wireValue(z.object({ author: z.object({ id: z.string() }), revision: z.number() }));
  expect(JSON.stringify(receipt.parse(JSON.parse(source)))).toBe(source);
  expect(receipt.safeParse({ author: { legacy: 1 }, revision: 3 }).success).toBe(false);
});
