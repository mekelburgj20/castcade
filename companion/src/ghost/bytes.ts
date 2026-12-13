/**
 * Ghost match (ADR 0016, docs/design/ghost-match.md): the two byte helpers the parts of `ghost/` share.
 *
 * - A **random-access reader**: a recording is 2 to 8 MB a minute and a package holds one whole, so neither is ever
 *   read into one Buffer. `castrec.ts` indexes through a reader, `package.ts` walks an archive through one, and a
 *   member of an archive is itself a reader (`sliceReader`), so `game.castrec` is replayed from inside the package
 *   file with nothing unpacked.
 * - **SHA-256 over bytes**, whole or in chunks (`match/keys.ts` `sha256Hex` takes text only).
 *
 * No Electron; the only I/O is the `FileHandle` a caller passes to `fileReader`.
 */
import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';

export interface RandomAccessReader {
  /** Bytes in the source. */
  readonly size: number;
  /**
   * The bytes from `offset`, `length` of them; fewer only where the source ends. The result may be a view of the
   * source: it is the caller's to read, never to write.
   */
  read(offset: number, length: number): Promise<Buffer>;
}

/** The bytes as a Buffer over the same memory (no copy). */
export function asBuffer(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** A reader over bytes in memory (tests, and anything small). Reads are views, not copies. */
export function memoryReader(bytes: Uint8Array): RandomAccessReader {
  const buf = asBuffer(bytes);
  return {
    size: buf.length,
    read: (offset, length) => Promise.resolve(buf.subarray(Math.max(0, offset), Math.max(0, offset) + Math.max(0, length))),
  };
}

/** A reader over an open file of `size` bytes. The handle stays the caller's to close. */
export function fileReader(handle: FileHandle, size: number): RandomAccessReader {
  return {
    size,
    async read(offset, length) {
      const want = Math.max(0, Math.min(length, size - offset));
      const out = Buffer.allocUnsafe(want);
      let got = 0;
      while (got < want) {
        const { bytesRead } = await handle.read(out, got, want - got, offset + got);
        if (bytesRead <= 0) break; // the file is shorter than it was
        got += bytesRead;
      }
      return got === want ? out : out.subarray(0, got);
    },
  };
}

/** `length` bytes of `source` from `offset`, as a reader of their own: one member inside an archive. */
export function sliceReader(source: RandomAccessReader, offset: number, length: number): RandomAccessReader {
  const size = Math.max(0, Math.min(length, source.size - offset));
  return {
    size,
    read: (at, n) => source.read(offset + at, Math.max(0, Math.min(n, size - at))),
  };
}

/** The whole of a reader, a block at a time (1 MiB unless said). */
export async function* readerChunks(source: RandomAccessReader, blockBytes = 1024 * 1024): AsyncGenerator<Buffer> {
  for (let at = 0; at < source.size; ) {
    const block = await source.read(at, Math.min(blockBytes, source.size - at));
    if (block.length === 0) return;
    yield block;
    at += block.length;
  }
}

/** SHA-256 of bytes, lower-case hex. */
export function sha256OfBytes(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** SHA-256 of a sequence of chunks and how many bytes they were; nothing is kept but the running hash. */
export async function sha256OfChunks(chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of chunks) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}
