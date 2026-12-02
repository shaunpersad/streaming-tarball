import { describe, expect, it } from 'vitest';
import { decodeText, parseHeader, parseNumber } from '../src/lib/header.js';
import { parsePaxRecords } from '../src/lib/pax.js';
import { buildTar, paxRecords } from './helpers/tar.js';

function base256(value: bigint, length = 12): Uint8Array {
  const field = new Uint8Array(length);
  let rest = value < 0n ? value + 256n ** BigInt(length - 1) : value;
  for (let index = length - 1; index > 0; index--) {
    field[index] = Number(rest % 256n);
    rest /= 256n;
  }
  field[0] = value < 0n ? 0xff : 0x80;
  return field;
}

describe('parseNumber', () => {
  it('reads octal padded with spaces and NUL bytes', () => {
    expect(parseNumber(new TextEncoder().encode(' 0000755 \0'))).toBe(0o755);
  });

  it('reads the GNU base-256 form for values too large for octal', () => {
    expect(parseNumber(base256(10n * 1024n ** 3n))).toBe(10 * 1024 ** 3);
  });

  it('reads negative GNU base-256 values', () => {
    expect(parseNumber(base256(-315619200n))).toBe(-315619200);
    expect(parseNumber(base256(-1n, 8))).toBe(-1);
  });
});

describe('decodeText', () => {
  it('decodes valid UTF-8', () => {
    expect(decodeText(new TextEncoder().encode('naïve 文件'))).toBe('naïve 文件');
  });

  it('keeps every byte of text that is not UTF-8, one character per byte', () => {
    expect(decodeText(new Uint8Array([0x6c, 0xe9, 0xff]))).toBe('léÿ');
  });
});

describe('parseHeader', () => {
  it('reads numeric fields as numbers', () => {
    const header = parseHeader(buildTar([{ name: 'a', mode: 0o755 }]).subarray(0, 512));
    expect(header).toMatchObject({ mode: 0o755, deviceMajorNumber: 0, deviceMinorNumber: 0, version: '00' });
    expect(header.checksum).toBeGreaterThan(0);
  });
});

describe('parsePaxRecords', () => {
  it('counts the record length in bytes, and keeps values as bytes', () => {
    const records = { path: 'é文件', comment: 'x'.repeat(200) };
    const parsed = parsePaxRecords(paxRecords(records)).map(([key, value]) => [key, new TextDecoder().decode(value)]);
    expect(Object.fromEntries(parsed)).toEqual(records);
  });

  it('keeps repeated keys in order', () => {
    const bytes = new TextEncoder().encode('23 GNU.sparse.offset=1\n23 GNU.sparse.offset=2\n');
    expect(parsePaxRecords(bytes).map(([key, value]) => `${key}=${new TextDecoder().decode(value)}`)).toEqual(['GNU.sparse.offset=1', 'GNU.sparse.offset=2']);
  });

  it('rejects a record whose length is wrong', () => {
    expect(() => parsePaxRecords(new TextEncoder().encode('99 path=x\n'))).toThrow(/pax/);
  });
});
