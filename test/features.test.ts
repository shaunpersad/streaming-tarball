import { describe, expect, it } from 'vitest';
import { TAR_OBJECT_TYPE_DIRECTORY, TAR_OBJECT_TYPE_FILE, extract } from '../src/index.js';
import { parseHeader } from '../src/lib/header.js';
import { collect, collectBytes, text } from './helpers/collect.js';
import { TarEntry, buildTar, patternBytes, readAll, toStream } from './helpers/tar.js';

const first = buildTar([{ name: 'a.txt', body: 'a' }]);
const second = buildTar([{ name: 'b.txt', body: 'b' }]);

const names = (objects: Array<{ name: string }>) => objects.map((obj) => obj.name);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  return readAll(toStream(bytes).pipeThrough(new CompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>));
}

/**
 * Builds a GNU sparse format 1.0 entry: the map comes first in the data, padded to a block, then the stored segments.
 */
function sparse10(name: string, realSize: number, segments: Array<[number, number]>, stored: Uint8Array): TarEntry {
  const map = new TextEncoder().encode(`${[segments.length, ...segments.flat()].join('\n')}\n`);
  const paddedMap = new Uint8Array(Math.ceil(map.length / 512) * 512);
  paddedMap.set(map);
  return {
    name: `GNUSparseFile.0/${name}`,
    body: concat(paddedMap, stored),
    pax: { 'GNU.sparse.major': '1', 'GNU.sparse.minor': '0', 'GNU.sparse.name': name, 'GNU.sparse.realsize': String(realSize) },
  };
}

describe('entry types', () => {
  it('treats a Solaris X header like a pax x header', async () => {
    const objects = await collectBytes(buildTar([{ name: 'ignored', body: 'x', pax: { path: 'solaris.txt', comment: 'hi' }, paxType: 'X' }]));
    expect(objects.map(({ name, body }) => [name, text(body)])).toEqual([['solaris.txt', 'x']]);
  });

  it('reads no data for links, devices, directories, and FIFOs, whatever their size field says', async () => {
    const entries: TarEntry[] = ['1', '2', '3', '4', '5', '6'].map((type) => ({ name: `type-${type}`, type, linkName: 'target', size: 1000 }));
    const objects = await collectBytes(buildTar([...entries, { name: 'after.txt', body: 'after' }]));
    expect(objects.map(({ name, type, body }) => [name, type, text(body)])).toEqual([
      ...entries.map(({ name, type }) => [name, type, null]),
      ['after.txt', TAR_OBJECT_TYPE_FILE, 'after'],
    ]);
  });

  it('reads a regular file entry whose name ends in a slash as a V7 directory', async () => {
    const objects = await collectBytes(buildTar([{ name: 'old-dir/', type: '\0' }, { name: 'other-dir/', type: '0' }]));
    expect(objects.map(({ name, type }) => [name, type])).toEqual([['old-dir/', TAR_OBJECT_TYPE_DIRECTORY], ['other-dir/', TAR_OBJECT_TYPE_DIRECTORY]]);
  });

  it('reads the access and change times from a GNU header', () => {
    const block = buildTar([{ name: 'a' }], { format: 'gnu' }).subarray(0, 512);
    block.set(new TextEncoder().encode('00000000144\0'), 345);
    block.set(new TextEncoder().encode('00000000310\0'), 357);
    expect(parseHeader(block)).toMatchObject({ accessTime: 100, changeTime: 200, prefix: '' });
  });

  it('reads pax times, and xattrs in the libarchive and star forms', async () => {
    const tar = buildTar([{
      name: 'a.txt',
      body: 'a',
      pax: { 'atime': '123.5', 'ctime': '456', 'LIBARCHIVE.xattr.user.a%20b': 'aGk', 'SCHILY.xattr.user.star': 'star value' },
    }]);
    const { header } = (await extract(toStream(tar)).getReader().read()).value!;
    expect(header.accessTime).toBe(123.5);
    expect(header.changeTime).toBe(456);
    expect(Object.fromEntries(Object.entries(header.xattrs).map(([key, value]) => [key, text(value)]))).toEqual({ 'user.a b': 'hi', 'user.star': 'star value' });
    expect(Object.keys(header.attrs)).toEqual(['LIBARCHIVE.xattr.user.a%20b', 'SCHILY.xattr.user.star']);
  });
});

describe('sparse files', () => {
  it('writes the zeros of a hole only as fast as the body is read', async () => {
    // A 1 TiB file that is all hole. Reading it all would take far longer than the test timeout.
    const tar = buildTar([sparse10('huge.bin', 2 ** 40, [[2 ** 40, 0]], new Uint8Array(0)), { name: 'after.txt', body: 'after' }]);
    const reader = extract(toStream(tar)).getReader();
    const huge = (await reader.read()).value!;
    expect(huge.header).toMatchObject({ name: 'huge.bin', size: 2 ** 40, type: TAR_OBJECT_TYPE_FILE });

    const body = huge.body!.getReader();
    const { value } = await body.read();
    expect(value!.every((byte) => byte === 0)).toBe(true);
    await body.cancel();

    const after = (await reader.read()).value!;
    expect([after.header.name, await after.text()]).toEqual(['after.txt', 'after']);
  });

  it('errors when the stored data is shorter than the map', async () => {
    const tar = buildTar([sparse10('short.bin', 1000, [[0, 600]], patternBytes(100))]);
    await expect(collectBytes(tar)).rejects.toThrow(/less data than its map/);
  });

  it('errors when the stored data is longer than the map', async () => {
    const tar = buildTar([sparse10('long.bin', 1000, [[0, 10]], patternBytes(100))]);
    await expect(collectBytes(tar)).rejects.toThrow(/more data than its map/);
  });

  it('errors when a segment is past the end of the file', async () => {
    const tar = buildTar([sparse10('range.bin', 100, [[90, 20]], patternBytes(20))]);
    await expect(collectBytes(tar)).rejects.toThrow(/out of order or out of range/);
  });

  it('errors when the map is larger than the metadata limit', async () => {
    // 200 segments of one byte each need a map of about 1,500 bytes.
    const segments = Array.from({ length: 200 }, (_, index): [number, number] => [index * 10, 1]);
    const tar = buildTar([sparse10('big-map.bin', 2000, segments, patternBytes(200))]);
    await expect(collect(extract(toStream(tar), { maxMetadataSize: 600 }))).rejects.toThrow(/sparse map size/);
  });
});

describe('options', () => {
  it('stops at the first end-of-archive marker, unless ignoreZeros is set', async () => {
    const joined = concat(first, second);
    expect(names(await collectBytes(joined))).toEqual(['a.txt']);
    expect(names(await collect(extract(toStream(joined), { ignoreZeros: true })))).toEqual(['a.txt', 'b.txt']);
  });

  it('skips blocks with a bad checksum when skipInvalidHeaders is set', async () => {
    const tar = buildTar([{ name: 'a.txt', body: 'a' }, { name: 'b.txt', body: 'b' }, { name: 'c.txt', body: 'c' }]);
    // Corrupt the header of b.txt, the third block.
    tar[1024] = 'z'.charCodeAt(0);
    await expect(collectBytes(tar)).rejects.toThrow(/checksum/);
    expect(names(await collect(extract(toStream(tar), { skipInvalidHeaders: true })))).toEqual(['a.txt', 'c.txt']);
  });

  it('errors past maxObjects', async () => {
    const tar = buildTar([{ name: 'a' }, { name: 'b' }, { name: 'c' }]);
    expect(names(await collect(extract(toStream(tar), { maxObjects: 3 })))).toEqual(['a', 'b', 'c']);
    await expect(collect(extract(toStream(tar), { maxObjects: 2 }))).rejects.toThrow(/Number of objects/);
  });

  it('errors past maxTotalSize', async () => {
    await expect(collect(extract(toStream(first), { maxTotalSize: 1000 }))).rejects.toThrow(/Total size/);
  });
});

describe('compression', () => {
  it('decompresses gzip input, at any chunk size', async () => {
    const compressed = await gzip(first);
    for (const chunkSize of [1, 100, compressed.length]) {
      expect(names(await collect(extract(toStream(compressed, chunkSize))))).toEqual(['a.txt']);
    }
  });

  it('leaves gzip input alone when decompress is false', async () => {
    await expect(collect(extract(toStream(await gzip(first)), { decompress: false }))).rejects.toThrow(/Malformed tar archive/);
  });

  it.each([
    ['bzip2', [0x42, 0x5a, 0x68, 0x39, 0x31, 0x41, 0x59, 0x26, 0x53, 0x59]],
    ['xz', [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00, 0x04]],
    ['zstd', [0x28, 0xb5, 0x2f, 0xfd, 0x04, 0x00]],
  ])('names %s input that it cannot decompress', async (format, bytes) => {
    const input = new Uint8Array(1024);
    input.set(bytes);
    await expect(collectBytes(input)).rejects.toThrow(new RegExp(`compressed with ${format}`));
  });

  it('does not mistake a tar whose first name looks like a signature for compressed input', async () => {
    const tar = buildTar([{ name: 'BZh91AY&SY.txt', body: 'not bzip2' }, { name: 'LZIP.txt', body: 'not lzip' }]);
    expect(names(await collectBytes(tar))).toEqual(['BZh91AY&SY.txt', 'LZIP.txt']);
  });

  it('cancels the source when the objects stream is cancelled before any read', async () => {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      cancel: () => {
        cancelled = true;
      },
    });
    await extract(source).cancel();
    expect(cancelled).toBe(true);
  });
});
