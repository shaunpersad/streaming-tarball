import { describe, expect, it } from 'vitest';
import { TAR_OBJECT_TYPE_DIRECTORY, extract } from '../src/index.js';
import { collectBytes, text } from './helpers/collect.js';
import { buildTar, patternBytes, toStream } from './helpers/tar.js';

async function collectRaw(tar: Uint8Array) {
  const objects = [];
  for await (const obj of extract(toStream(tar))) {
    objects.push(obj);
  }
  return objects;
}

describe('extract', () => {
  it('splits bodies correctly at every chunk size', async () => {
    const entries = [
      { name: 'a.bin', body: patternBytes(1500, 1) },
      { name: 'empty' },
      { name: 'b.bin', body: patternBytes(512, 2) },
      { name: 'c.bin', body: patternBytes(1, 3) },
    ];
    const tar = buildTar(entries);
    for (const chunkSize of [1, 7, 511, 512, 513, 4096, tar.length]) {
      const objects = await collectBytes(tar, chunkSize);
      expect(objects.map(({ name, body }) => ({ name, body }))).toEqual(entries.map(({ name, body }) => ({ name, body: body ?? null })));
    }
  });

  it('joins the ustar prefix and the name', async () => {
    const tar = buildTar([{ name: 'file.txt', body: 'x' }]);
    // The prefix field starts at offset 345. Rewrite the checksum after the change.
    tar.set(new TextEncoder().encode('some/prefix'), 345);
    tar.fill(0x20, 148, 156);
    const checksum = tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
    tar.set(new TextEncoder().encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);

    const [obj] = await collectBytes(tar);
    expect(obj.name).toBe('some/prefix/file.txt');
  });

  it('applies GNU long names and long link names', async () => {
    const name = `${'d'.repeat(120)}/file.txt`;
    const tar = buildTar([
      { name, body: 'long', gnuLongName: true },
      { name: 'after.txt', body: 'short' },
    ], { format: 'gnu' });

    const objects = await collectBytes(tar);
    expect(objects.map((obj) => [obj.name, text(obj.body)])).toEqual([[name, 'long'], ['after.txt', 'short']]);
  });

  it('applies pax records, including UTF-8 values', async () => {
    const path = `${'é'.repeat(80)}/naïve-文件.txt`;
    const tar = buildTar([
      { name: 'ignored', body: 'pax', pax: { path, linkpath: 'target', mtime: '1700000000.5', comment: 'ünïcode' } },
      { name: 'plain.txt', body: 'plain' },
    ]);

    const stream = extract(toStream(tar));
    const reader = stream.getReader();
    const first = (await reader.read()).value!;
    expect(first.header).toMatchObject({ name: path, linkName: 'target', modifiedTime: 1700000000.5, attrs: { comment: 'ünïcode' } });
    expect(await first.text()).toBe('pax');
    const second = (await reader.read()).value!;
    expect(second.header).toMatchObject({ name: 'plain.txt', attrs: {} });
    expect(await second.text()).toBe('plain');
    expect((await reader.read()).done).toBe(true);
  });

  it('applies pax owner records', async () => {
    const tar = buildTar([{ name: 'owned.txt', pax: { uid: '4000000', gid: '5000000', uname: 'ünï', gname: 'grøup' } }]);
    const [obj] = await collectRaw(tar);
    expect(obj.header).toMatchObject({ userId: 4000000, groupId: 5000000, userName: 'ünï', groupName: 'grøup' });
  });

  it('reads a pax number that is not valid as zero', async () => {
    const tar = buildTar([{ name: 'bad.txt', modifiedTime: 99, pax: { uid: 'abc', mtime: 'later' } }]);
    const [obj] = await collectRaw(tar);
    expect(obj.header).toMatchObject({ userId: 0, modifiedTime: 0 });
  });

  it('reads a pax entry with no records', async () => {
    const tar = buildTar([{ name: 'plain.txt', body: 'plain', pax: {} }]);
    expect((await collectBytes(tar)).map((obj) => [obj.name, text(obj.body)])).toEqual([['plain.txt', 'plain']]);
  });

  it('applies global pax records to every object, until an empty value removes one', async () => {
    const tar = buildTar([
      { name: 'one.txt', body: '1' },
      { name: 'two.txt', body: '2', pax: { uname: '' } },
    ], { globalPax: { uname: 'global-user', comment: 'shared' } });

    const stream = extract(toStream(tar));
    const headers = [];
    for await (const obj of stream) {
      headers.push(obj.header);
      await obj.discard();
    }
    expect(headers.map(({ userName, attrs }) => ({ userName, attrs }))).toEqual([
      { userName: 'global-user', attrs: { comment: 'shared' } },
      { userName: 'user', attrs: { comment: 'shared' } },
    ]);
  });

  it('uses the pax size to find the end of the body', async () => {
    const body = patternBytes(2000);
    const tar = buildTar([
      // The header size is wrong on purpose. The pax size must win.
      { name: 'big.bin', body, size: 0, pax: { size: '2000' } },
      { name: 'next.txt', body: 'next' },
    ]);

    const objects = await collectBytes(tar);
    expect(objects.map((obj) => [obj.name, obj.size, obj.body])).toEqual([
      ['big.bin', 2000, body],
      ['next.txt', 4, new TextEncoder().encode('next')],
    ]);
  });

  it('reads text and discards bodies', async () => {
    const tar = buildTar([
      { name: 'skip.bin', body: patternBytes(5000) },
      { name: 'read.txt', body: 'kept' },
      { name: 'dir/', type: TAR_OBJECT_TYPE_DIRECTORY },
    ]);

    const results: Array<string | null> = [];
    for await (const obj of extract(toStream(tar))) {
      const result = obj.header.name === 'skip.bin' ? obj.discard().then(() => 'discarded') : obj.text();
      results.push(await result);
    }
    expect(results).toEqual(['discarded', 'kept', null]);
  });

  it('ignores data after the end-of-archive marker', async () => {
    const tar = buildTar([{ name: 'a.txt', body: 'a' }]);
    const withTrailer = new Uint8Array(tar.length + 512);
    withTrailer.set(tar);
    withTrailer.fill(0x41, tar.length);

    const objects = await collectBytes(withTrailer);
    expect(objects.map((obj) => obj.name)).toEqual(['a.txt']);
  });

  it('accepts an archive with no end-of-archive marker', async () => {
    const objects = await collectBytes(buildTar([{ name: 'a.txt', body: 'a' }], { omitEnd: true }));
    expect(objects.map((obj) => obj.name)).toEqual(['a.txt']);
  });

  it('extracts an empty input as no objects', async () => {
    expect(await collectBytes(new Uint8Array(0))).toEqual([]);
  });
});
