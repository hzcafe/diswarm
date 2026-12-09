import { registryPath } from './install.js';
import { Database } from 'bun:sqlite';
import { lstatSync, openSync, closeSync } from 'node:fs';
import { cp, lstat, mkdir, realpath, rename } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

export async function present(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function outputDirectory(output: string, inputs: string[], conflict: string) {
  const requested = resolve(output);
  let ancestor = requested;
  while (!(await present(ancestor))) ancestor = dirname(ancestor);
  const parent = resolve(await realpath(ancestor), relative(ancestor, requested));
  if (inputs.some(input => parent === input || parent.startsWith(input + sep))) throw Error(conflict);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  return parent;
}

export async function publishDirectory(build: string, destination: string) {
  try {
    await rename(build, destination);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'EEXIST' || code === 'ENOTEMPTY') return false;
    throw error;
  }
}

export async function copyRegular(source: string, destination: string) {
  await cp(source, destination, {
    recursive: true,
    filter: async (path) => {
      const entry = await lstat(path);
      if (!entry.isFile() && !entry.isDirectory())
        throw new Error('The Board backup must contain regular files and directories.');
      return true;
    }
  });
}

export async function copyBoardDatabase(source: string, destination: string) {
  const registry = registryPath(source);
  const name = basename(registry);
  await copyRegular(registry, join(destination, name));
  if (await present(registry + '-wal'))
    await copyRegular(registry + '-wal', join(destination, name + '-wal'));
}

// The destination is private scratch space. Stage verification uses explicit journal and receipt keys.
export function snapshotLiveRegistry(source: string, scratch: string) {
  const registry = registryPath(source);
  if (!lstatSync(registry).isFile()) throw new Error('Expected a regular Diswarm registry.');
  const destination = join(scratch, basename(registry));
  closeSync(openSync(destination, 'wx', 0o600));
  using db = new Database(registry, { readonly: true, strict: true });
  db.exec('PRAGMA busy_timeout=5000');
  db.query('VACUUM main INTO ?').run(destination);
}
