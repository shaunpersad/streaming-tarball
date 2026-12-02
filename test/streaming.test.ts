import { describe, expect, it } from 'vitest';
import { TarObject, extract, extractStream } from '../src/index.js';
import { collect, collectBytes } from './helpers/collect.js';
import {
  TarEntry,
  buildTar,
  patternBytes,
  readAll,
  tick,
  toStream,
  trackedSource,
} from './helpers/tar.js';

type Leaf = { path: string, body: Uint8Array };

/**
 * Builds a tar that holds a tar, `depth` levels deep, with large bodies at every level. Returns the leaves it expects to see.
 */
function nestedTar(depth: number): { tar: Uint8Array, leaves: Leaf[] } {
  if (depth === 0) {
    const entries = [{ name: 'a.bin', body: patternBytes(200_000, 1) }, { name: 'b.bin', body: patternBytes(100_003, 2) }];
    return { tar: buildTar(entries), leaves: entries.map(({ name, body }) => ({ path: name, body })) };
  }
  const inner = nestedTar(depth - 1);
  const before = { name: 'before.bin', body: patternBytes(50_000 + depth, depth) };
  const after = { name: 'after.bin', body: patternBytes(70_001, depth + 10) };
  const entries: TarEntry[] = [before, { name: `level${depth - 1}.tar`, body: inner.tar }, after];
  return {
    tar: buildTar(entries),
    leaves: [
      { path: before.name, body: before.body },
      ...inner.leaves.map((leaf) => ({ path: `level${depth - 1}.tar/${leaf.path}`, body: leaf.body })),
      { path: after.name, body: after.body },
    ],
  };
}

/**
 * Extracts a nested tar by extracting each inner tar straight from its body stream, while the outer objects stream waits.
 */
async function extractNested(stream: ReadableStream<Uint8Array>): Promise<Leaf[]> {
  const leaves: Leaf[] = [];
  for await (const { header, body } of extract(stream)) {
    const inner = header.name.endsWith('.tar') ? await extractNested(body!) : [{ path: '', body: await readAll(body!) }];
    leaves.push(...inner.map((leaf) => ({ path: leaf.path ? `${header.name}/${leaf.path}` : header.name, body: leaf.body })));
  }
  return leaves;
}

describe('streaming', () => {
  it('extracts a tar nested 4 levels deep from body streams', async () => {
    const { tar, leaves } = nestedTar(4);
    expect(await extractNested(toStream(tar, 4096))).toEqual(leaves);
  });

  it('reads each body to the end before asking for the next object, through chained streams', async () => {
    const entries = Array.from({ length: 5 }, (_, index) => ({ name: `${index}.bin`, body: patternBytes(300_000, index) }));
    const objects = extract(toStream(buildTar(entries), 1000))
      .pipeThrough(new TransformStream<TarObject, TarObject>())
      .pipeThrough(new TransformStream<TarObject, TarObject>());

    const collected = await collect(objects);
    expect(collected.map(({ name, body }) => ({ name, body }))).toEqual(entries);
  });

  it('reads the source only as fast as a slow body reader', async () => {
    const { stream, stats } = trackedSource(buildTar([{ name: 'big.bin', body: patternBytes(1_000_000) }]), 1000);
    const reader = extract(stream).getReader();
    const body = (await reader.read()).value!.body!.getReader();

    for (let index = 0; index < 3; index++) {
      await body.read();
      await tick(20);
    }
    // The header and three body chunks, plus the few chunks that pipes queue.
    expect(stats.pulled).toBeLessThan(10_000);
    await body.cancel();
    await reader.cancel();
  });

  it('moves on to the next object after a body is cancelled', async () => {
    const entries = [
      { name: 'cancelled.bin', body: patternBytes(100_000, 1) },
      { name: 'next.bin', body: patternBytes(100_000, 2) },
    ];
    const names: string[] = [];
    let nextBody: Uint8Array | null = null;
    for await (const obj of extract(toStream(buildTar(entries)))) {
      names.push(obj.header.name);
      const read = obj.header.name === 'cancelled.bin' ? obj.body!.cancel().then(() => null) : readAll(obj.body!);
      nextBody = (await read) ?? nextBody;
    }
    expect(names).toEqual(['cancelled.bin', 'next.bin']);
    expect(nextBody).toEqual(entries[1].body);
  });

  it('finishes the held body, then cancels the source, when the objects stream is cancelled', async () => {
    const first = patternBytes(100_000);
    const tar = buildTar([{ name: 'held.bin', body: first }, { name: 'never.bin', body: patternBytes(100_000) }]);
    const { stream, stats } = trackedSource(tar, 1000);

    let held: ReadableStream<Uint8Array> | undefined;
    for await (const obj of extract(stream)) {
      held = obj.body;
      break;
    }
    expect(await readAll(held!)).toEqual(first);
    await tick();
    expect(stats.cancelled).toBe(true);
    expect(stats.pulled).toBeLessThan(tar.length);
  });

  it('cancels the source as soon as the held body is read, even if the source stalls', async () => {
    const tar = buildTar([{ name: 'held.bin', body: patternBytes(1000) }]);
    let cancelled = false;
    let sent = false;
    // The source sends the first object, then never sends more.
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(tar.slice(0, 1536));
        }
        return new Promise(() => {});
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });
    let held: ReadableStream<Uint8Array> | undefined;
    for await (const obj of extract(source)) {
      held = obj.body;
      break;
    }
    expect((await readAll(held!)).length).toBe(1000);
    await tick();
    expect(cancelled).toBe(true);
  });

  it('cancels the source when the objects stream is cancelled between objects', async () => {
    const { stream, stats } = trackedSource(buildTar([{ name: 'a' }, { name: 'b', body: patternBytes(100_000) }]), 1000);
    const reader = extract(stream).getReader();
    await reader.read();
    await reader.cancel();
    await tick();
    expect(stats.cancelled).toBe(true);
  });

  it('cancels the source when the objects stream is cancelled while the next object waits to be read', async () => {
    const tar = buildTar([{ name: 'a' }, { name: 'b' }, { name: 'c', body: patternBytes(100_000) }]);
    // The first chunk holds the first two headers, so the extractor reaches the next object before the reader asks for it.
    const { stream, stats } = trackedSource(tar, 1024);
    const reader = extract(stream).getReader();
    await reader.read();
    await tick();
    await reader.cancel();
    await tick();
    expect(stats.cancelled).toBe(true);
  });

  it('errors the open body and the objects stream when the input ends mid-body', async () => {
    const tar = buildTar([{ name: 'a.bin', body: patternBytes(200_000) }]).subarray(0, 50_000);
    const reader = extract(toStream(tar)).getReader();
    const { body } = (await reader.read()).value!;

    await expect(readAll(body!)).rejects.toThrow(/ended in the middle of an entry/);
    await expect(reader.read()).rejects.toThrow(/ended in the middle of an entry/);
  });

  it('errors the objects stream when the input ends mid-header', async () => {
    const tar = buildTar([{ name: 'a.txt', body: 'a' }, { name: 'b.txt', body: 'b' }]).subarray(0, 1024 + 100);
    await expect(collectBytes(tar)).rejects.toThrow(/ended in the middle of an entry/);
  });

  it('errors the objects stream on a bad header checksum', async () => {
    const tar = buildTar([{ name: 'a.txt', body: 'a' }]);
    tar[0] = 'z'.charCodeAt(0);
    await expect(collectBytes(tar)).rejects.toThrow(/checksum/);
  });

  it('errors the open body and the objects stream when the source errors', async () => {
    const tar = buildTar([{ name: 'a.bin', body: patternBytes(100_000) }]);
    // The first chunk holds the header and part of the body. The next pull fails.
    const source = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(tar.subarray(0, 5000)),
      pull: (controller) => controller.error(new Error('source failed')),
    }, { highWaterMark: 0 });
    const reader = extract(source).getReader();
    const { body } = (await reader.read()).value!;

    await expect(readAll(body!)).rejects.toThrow(/source failed/);
    await expect(reader.read()).rejects.toThrow(/source failed/);
  });

  it('errors when a metadata entry is larger than the limit', async () => {
    const tar = buildTar([{ name: 'a.txt', body: 'a', pax: { comment: 'x'.repeat(2000) } }]);
    await expect(collect(extract(toStream(tar), { maxMetadataSize: 1000 }))).rejects.toThrow(/metadata entry size/);
  });

  it('works with pipeThrough', async () => {
    const objects = await collect(toStream(buildTar([{ name: 'a.txt', body: 'a' }])).pipeThrough(extractStream()));
    expect(objects.map((obj) => obj.name)).toEqual(['a.txt']);
  });
});
