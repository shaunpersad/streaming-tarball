import { describe, expect, it } from 'vitest';
import { TAR_OBJECT_TYPE_DIRECTORY, TAR_OBJECT_TYPE_FILE, extract } from '../src/index.js';
import { parseHeader } from '../src/lib/header.js';
import { collect, collectBytes, text } from './helpers/collect.js';
import { TarEntry, buildTar, patternBytes, paxRecords, readAll, toStream } from './helpers/tar.js';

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

/**
 * Rewrites the checksum of a header block after a test changes its bytes.
 */
function fixChecksum(block: Uint8Array) {
  block.fill(0x20, 148, 156);
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  block.set(new TextEncoder().encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);
}

/**
 * Builds an old GNU sparse entry (type `S`) with one byte of data every 10 bytes.
 * The map fills the 4 header slots, then continues in extension blocks of 21 slots each.
 */
function gnuSparseWithExtensions(extensions: number): { tar: Uint8Array, expected: Uint8Array } {
  const count = 4 + extensions * 21;
  const stored = patternBytes(count);
  const realSize = count * 10;
  const tar = buildTar([{ name: 'old-sparse.bin', type: 'S', body: stored }], { format: 'gnu' });
  // Move the stored data down, to make room for the extension blocks.
  const out = new Uint8Array(tar.length + extensions * 512);
  out.set(tar.subarray(0, 512));
  out.set(tar.subarray(512), 512 * (extensions + 1));
  const octal = (value: number) => new TextEncoder().encode(`${value.toString(8).padStart(11, '0')}\0`);
  const writeSegment = (block: Uint8Array, at: number, index: number) => {
    block.set(octal(index * 10), at);
    block.set(octal(1), at + 12);
  };
  const header = out.subarray(0, 512);
  for (let index = 0; index < 4; index++) {
    writeSegment(header, 386 + index * 24, index);
  }
  header[482] = 1;
  header.set(octal(realSize), 483);
  fixChecksum(header);
  for (let block = 0; block < extensions; block++) {
    const extension = out.subarray(512 * (block + 1), 512 * (block + 2));
    for (let slot = 0; slot < 21; slot++) {
      writeSegment(extension, slot * 24, 4 + block * 21 + slot);
    }
    extension[504] = block < extensions - 1 ? 1 : 0;
  }
  const expected = new Uint8Array(realSize);
  stored.forEach((byte, index) => {
    expected[index * 10] = byte;
  });
  return { tar: out, expected };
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

  it.each([1, 2])('reads an old GNU sparse map that continues in %i extension blocks', async (extensions) => {
    const { tar, expected } = gnuSparseWithExtensions(extensions);
    const [obj] = await collectBytes(tar);
    expect(obj).toMatchObject({ name: 'old-sparse.bin', type: TAR_OBJECT_TYPE_FILE, size: expected.length });
    expect(obj.body).toEqual(expected);
  });

  it('errors when an old GNU sparse map with extension blocks is larger than the metadata limit', async () => {
    // 25 segments take 600 bytes.
    const { tar } = gnuSparseWithExtensions(1);
    await expect(collect(extract(toStream(tar), { maxMetadataSize: 599 }))).rejects.toThrow(/sparse map size/);
  });

  it('reads a pax sparse file with an empty map as all hole', async () => {
    const tar = buildTar([{ name: 'hole.bin', pax: { 'GNU.sparse.size': '100', 'GNU.sparse.map': '' } }]);
    const [obj] = await collectBytes(tar);
    expect(obj).toMatchObject({ name: 'hole.bin', size: 100, body: new Uint8Array(100) });
  });

  it('moves on to the next object after a sparse body is cancelled in the middle of a segment', async () => {
    const tar = buildTar([sparse10('data.bin', 300_000, [[0, 200_000]], patternBytes(200_000)), { name: 'after.txt', body: 'after' }]);
    const reader = extract(toStream(tar)).getReader();
    const body = (await reader.read()).value!.body!.getReader();
    await body.read();
    await body.cancel();
    const after = (await reader.read()).value!;
    expect([after.header.name, await after.text()]).toEqual(['after.txt', 'after']);
  });

  it.each([
    ['an odd count of numbers', '0,10,20'],
    ['a value that is not a number', '0,x'],
  ])('errors on a pax sparse map with %s', async (_label, map) => {
    const tar = buildTar([{ name: 'bad.bin', body: patternBytes(10), pax: { 'GNU.sparse.size': '100', 'GNU.sparse.map': map } }]);
    await expect(collectBytes(tar)).rejects.toThrow(/invalid GNU sparse map/);
  });

  it('errors on a sparse file with no real size', async () => {
    const tar = buildTar([{ name: 'bad.bin', body: new Uint8Array(512), pax: { 'GNU.sparse.major': '1', 'GNU.sparse.minor': '0' } }]);
    await expect(collectBytes(tar)).rejects.toThrow(/no valid real size/);
  });
});

/**
 * Writes a negative number into a header field in the GNU base-256 form, and fixes the checksum.
 */
function setNegative(block: Uint8Array, offset: number, length: number, value: number) {
  let rest = BigInt(value) + 256n ** BigInt(length - 1);
  for (let index = offset + length - 1; index > offset; index--) {
    block[index] = Number(rest % 256n);
    rest /= 256n;
  }
  block[offset] = 0xff;
  fixChecksum(block);
}

describe('hostile input', () => {
  it.each([
    ['a pax header', 'x'],
    ['a GNU long name', 'L'],
    ['a regular file', '0'],
  ])('errors on a negative size in %s, at any chunk size', async (_label, type) => {
    const tar = buildTar([{ name: 'neg', type, body: '' }, { name: 'next.txt', body: 'next' }], { format: 'gnu' });
    setNegative(tar.subarray(0, 512), 124, 12, -512);
    for (const chunkSize of [1, 512, tar.length]) {
      await expect(collectBytes(tar, chunkSize)).rejects.toThrow(/invalid size/);
    }
  });

  it('errors on a negative pax size', async () => {
    const tar = buildTar([{ name: 'neg.txt', body: 'x', pax: { size: '-1024' } }, { name: 'next.txt', body: 'next' }]);
    for (const chunkSize of [1, tar.length]) {
      await expect(collectBytes(tar, chunkSize)).rejects.toThrow(/invalid size/);
    }
  });

  it.each([
    ['one segment', '0,10,20,10'],
    ['two segments', '0,10,20,10,40,10'],
  ])('errors when a pax sparse map has %s more than the data fills', async (_label, map) => {
    const tar = buildTar([{ name: 'short.bin', body: patternBytes(10), pax: { 'GNU.sparse.size': '100', 'GNU.sparse.map': map } }]);
    await expect(collectBytes(tar)).rejects.toThrow(/less data than its map/);
  });

  it('errors on a negative segment length in an old GNU sparse map', async () => {
    const { tar } = gnuSparseWithExtensions(1);
    setNegative(tar.subarray(0, 512), 386 + 3 * 24 + 12, 12, -5);
    await expect(collectBytes(tar)).rejects.toThrow(/out of order or out of range/);
  });

  it.each([
    ['a count that could not fit in the metadata limit', '9999999\n', /sparse map size/],
    ['a count that is not a number', 'many\n', /invalid GNU sparse map/],
    ['a line longer than the metadata limit', `1\n${'0'.repeat(1_048_577)}`, /sparse map size/],
  ])('errors on a sparse 1.0 map with %s', async (_label, map, error) => {
    const bytes = new TextEncoder().encode(map);
    const body = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
    body.set(bytes);
    const pax = { 'GNU.sparse.major': '1', 'GNU.sparse.minor': '0', 'GNU.sparse.realsize': '100' };
    await expect(collectBytes(buildTar([{ name: 'lie.bin', body, pax }]))).rejects.toThrow(error);
  });

  it('parses a large sparse 1.0 map in linear time', async () => {
    // 20,000 segments make a map of about 200 KB. A parser that copies the map on each line takes minutes on this.
    const segments = Array.from({ length: 20_000 }, (_, index): [number, number] => [index * 10, 1]);
    const stored = patternBytes(20_000);
    const [obj] = await collectBytes(buildTar([sparse10('many.bin', 200_000, segments, stored)]), 65_536);
    expect(obj.size).toBe(200_000);
    expect(obj.body![10]).toBe(stored[1]);
  });

  it('limits the metadata held across a chain of pax entries with no object between them', async () => {
    const chain = buildTar([{ name: 'x1', type: 'x', body: paxRecords({ comment: 'c'.repeat(400) }) }], { omitEnd: true });
    const tar = concat(chain, chain, chain, buildTar([{ name: 'a.txt', body: 'a' }]));
    expect(names(await collect(extract(toStream(tar), { maxMetadataSize: 1300 })))).toEqual(['a.txt']);
    await expect(collect(extract(toStream(tar), { maxMetadataSize: 1000 }))).rejects.toThrow(/metadata entry size/);
  });

  it('limits the metadata held in global pax records', async () => {
    const global = (key: string) => buildTar([{ name: 'g', type: 'g', body: paxRecords({ [key]: 'c'.repeat(400) }) }], { omitEnd: true });
    const tar = concat(global('one'), global('two'), global('three'), buildTar([{ name: 'a.txt', body: 'a' }]));
    await expect(collect(extract(toStream(tar), { maxMetadataSize: 1000 }))).rejects.toThrow(/metadata entry size/);
    // A global record that replaces one of the same key does not add to the total.
    const replaced = concat(global('one'), global('one'), global('one'), buildTar([{ name: 'a.txt', body: 'a' }]));
    expect(names(await collect(extract(toStream(replaced), { maxMetadataSize: 1000 })))).toEqual(['a.txt']);
  });

  it('stores pax keys that match Object.prototype members as ordinary keys', async () => {
    const keys = ['__proto__', 'constructor', 'toString', 'hasOwnProperty'];
    const pax = Object.fromEntries(keys.flatMap((key) => [[key, 'v'], [`SCHILY.xattr.${key}`, 'x']]));
    // Object.fromEntries makes an own __proto__ key, which buildTar writes as a record.
    const reader = extract(toStream(buildTar([{ name: 'proto.txt', pax }]))).getReader();
    const { header } = (await reader.read()).value!;
    for (const key of keys) {
      expect(Object.getOwnPropertyDescriptor(header.attrs, key)?.value).toBe('v');
      expect(Object.getOwnPropertyDescriptor(header.xattrs, key)?.value).toEqual(new TextEncoder().encode('x'));
    }
    expect(Object.getPrototypeOf(header.attrs)).toBe(Object.prototype);
  });

  it.each([
    ['a pax header', { pax: { path: 'long-name.txt' } }],
    ['a GNU long name', { gnuLongName: true }],
  ])('errors when the input ends right after %s', async (_label, extra) => {
    const tar = buildTar([{ name: 'long-name.txt', body: 'x', ...extra }], { omitEnd: true });
    // Keep the metadata entry and cut off the header it describes.
    await expect(collectBytes(tar.subarray(0, 1024))).rejects.toThrow(/ended in the middle of an entry/);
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

  it.each([true, false])('accepts input chunks of any ArrayBufferView type, when decompress is %s', async (decompress) => {
    const chunks = [first.subarray(0, 700), first.subarray(700)].map((part) => new DataView(part.buffer, part.byteOffset, part.byteLength));
    const source = new ReadableStream<ArrayBufferView>({
      start(controller) {
        chunks.forEach((chunk) => controller.enqueue(chunk));
        controller.close();
      },
    });
    expect((await collect(extract(source, { decompress }))).map((obj) => [obj.name, text(obj.body)])).toEqual([['a.txt', 'a']]);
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
