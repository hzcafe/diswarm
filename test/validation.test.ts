import { expect, test } from 'bun:test';
import { matchesFields } from '../src/validation.js';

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
