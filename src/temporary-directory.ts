import { mkdtemp, rename, rm } from 'node:fs/promises';

export async function temporaryDirectory(prefix: string) {
  const path = await mkdtemp(prefix);
  let owned = true;
  return {
    path,
    async publish(destination: string) {
      if (!owned) throw new Error('This temporary directory has already been released.');
      owned = false;
      try {
        await rename(path, destination);
        return true;
      } catch (error) {
        owned = true;
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (code === 'EEXIST' || code === 'ENOTEMPTY') return false;
        throw error;
      }
    },
    async [Symbol.asyncDispose]() {
      if (!owned) return;
      owned = false;
      await rm(path, { recursive: true, force: true });
    }
  };
}
