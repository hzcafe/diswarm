import { createHash } from 'node:crypto';
import { Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export async function readBoundedStream(
  stream: ReadableStream<Uint8Array>, limit: number, tooLarge: () => Error, spent?: (bytes: number) => void
): Promise<Buffer> {
  const reader = stream.getReader(); const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      spent?.(value.byteLength);
      size += value.byteLength;
      if (size > limit) throw tooLarge();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const uploadTooLarge = () => new Error('Upload exceeds the configured size limit.');

export async function boundedBody(req: Pick<Request, 'headers' | 'body'>, limit: number) {
  if (Number(req.headers.get('content-length')) > limit) throw uploadTooLarge();
  return req.body ? readBoundedStream(req.body, limit, uploadTooLarge) : Buffer.alloc(0);
}

export interface HashedStreamLimit {
  limit: number;
  tooLarge: string;
  observe?: (chunk: Buffer) => void;
}

export async function writeHashedStream(
  input: NodeJS.ReadableStream, output: Writable, { limit, tooLarge, observe }: HashedStreamLimit
) {
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(input, new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > limit) return done(new Error(tooLarge));
      hash.update(chunk);
      observe?.(chunk);
      done(null, chunk);
    }
  }), output);
  return { size, sha: hash.digest('hex') };
}
