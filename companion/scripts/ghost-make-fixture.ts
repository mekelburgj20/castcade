/**
 * A19.1, run once and not by CI: makes `fixtures/ghost/nudge-test.castrec`, the start of a recording the VPX fork
 * made on the dev PC (WORK I11.7; state bytes of a test table, nothing of anyone's game), for the `ghost/` tests.
 *
 *   npx tsx companion/scripts/ghost-make-fixture.ts [--from <file.castrec>] [--seconds 10] [--max-bytes 300000]
 *
 * The source is indexed through a file handle; its chunks are copied, message bytes untouched, through this repo's
 * own `CastrecWriter` until the next one would pass `--seconds` or make the file larger than `--max-bytes`. The
 * header keeps the source's table identity and start time and gets the copy's own duration and chunk count, so the
 * same source always gives the same bytes.
 */
import { writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { fileReader } from '../src/ghost/bytes.js';
import { CastrecTurnReader, CastrecWriter, indexCastrecFrom, MemoryCastrecSink } from '../src/ghost/castrec.js';

const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
};
const from = arg('from', 'C:\\code\\repos\\castcade-vpx-deps\\run\\recordings\\Nudge Test and Calibration.20261116-101234.castrec');
const maxUs = Number(arg('seconds', '10')) * 1_000_000;
const maxBytes = Number(arg('max-bytes', '300000'));
const to = fileURLToPath(new URL('../../fixtures/ghost/nudge-test.castrec', import.meta.url));

const handle = await open(from, 'r');
try {
  const source = fileReader(handle, (await handle.stat()).size);
  const index = await indexCastrecFrom(source);
  const reader = new CastrecTurnReader(index, source);
  const sink = new MemoryCastrecSink();
  const writer = new CastrecWriter(sink, index.header, { startFileTime: index.header.startFileTime });
  for (const chunk of index.chunks) {
    const first = writer.chunks === 0 ? index.header.headerSize : 0;
    if (chunk.timeUs > maxUs || writer.fileBytes + first + 12 + chunk.length > maxBytes) break;
    writer.write(chunk.timeUs, await reader.read(chunk));
  }
  writer.close();
  writeFileSync(to, sink.bytes());
  console.log(`${to}: ${writer.chunks} of ${index.chunks.length} chunks, ${(writer.durationUs / 1e6).toFixed(3)} s, ${writer.fileBytes} bytes`);
} finally {
  await handle.close();
}
