import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { temporaryDirectory } from '../src/temporary-directory.js';

test('publication releases the old directory name and cleans up a competing candidate', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'diswarm-directory-test-'));
  try {
    const destination = join(parent, 'result');
    let reusedName: string;
    {
      await using winner = await temporaryDirectory(join(parent, 'candidate-'));
      await writeFile(join(winner.path, 'data'), 'original');
      expect(await winner.publish(destination)).toBe(true);
      reusedName = winner.path;
      await mkdir(reusedName);
      await writeFile(join(reusedName, 'data'), 'replacement');
      await expect(winner.publish(join(parent, 'another'))).rejects.toThrow('already been released');
      await using loser = await temporaryDirectory(join(parent, 'candidate-'));
      expect(await loser.publish(destination)).toBe(false);
    }
    expect(await readFile(join(destination, 'data'), 'utf8')).toBe('original');
    expect(await readFile(join(reusedName, 'data'), 'utf8')).toBe('replacement');
    await expect((async () => {
      await using candidate = await temporaryDirectory(join(parent, 'candidate-'));
      await candidate.publish(join(parent, 'missing', 'result'));
    })()).rejects.toThrow('ENOENT');
    expect(await readdir(parent)).toHaveLength(2);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
