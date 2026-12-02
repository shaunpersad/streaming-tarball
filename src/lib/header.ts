import { TAR_OBJECT_TYPE_FILE, TarObjectHeader } from '../TarObject.js';

export const BLOCK_SIZE = 512;

const SPACE = 0x20;
const CHECKSUM_OFFSET = 148;
const CHECKSUM_LENGTH = 8;

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * Decodes text as UTF-8. Bytes that are not valid UTF-8 decode as Latin-1, so every byte maps to one character and none is lost.
 *
 * Old archives and pax records marked `hdrcharset=BINARY` can hold names in other encodings.
 */
export function decodeText(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    let text = '';
    for (const byte of bytes) {
      text += String.fromCharCode(byte);
    }
    return text;
  }
}

/**
 * Reads a byte string that ends at the first NUL byte, or at the end of the field.
 */
export function parseString(field: Uint8Array): string {
  const end = field.indexOf(0);
  return decodeText(end === -1 ? field : field.subarray(0, end));
}

/**
 * Reads an octal number. Tar pads these fields with spaces and NUL bytes.
 */
export function parseOctal(field: Uint8Array): number {
  return parseInt(parseString(field).trim(), 8) || 0;
}

/**
 * Reads a numeric field.
 *
 * GNU tar stores values too large for octal in base 256: a first byte of 0x80 marks a positive value,
 * and 0xff marks a negative value in two's complement. The first byte holds no digits.
 */
export function parseNumber(field: Uint8Array): number {
  if (field[0] !== 0x80 && field[0] !== 0xff) {
    return parseOctal(field);
  }
  let value = 0n;
  for (let index = 1; index < field.length; index++) {
    value = value * 256n + BigInt(field[index]);
  }
  if (field[0] === 0xff) {
    value -= 256n ** BigInt(field.length - 1);
  }
  return Number(value);
}

export function isZeroBlock(block: Uint8Array): boolean {
  return block.every((byte) => byte === 0);
}

/**
 * Checks the header checksum. Old archivers summed signed bytes, so either sum is valid.
 */
export function hasValidChecksum(block: Uint8Array): boolean {
  const expected = parseOctal(block.subarray(CHECKSUM_OFFSET, CHECKSUM_OFFSET + CHECKSUM_LENGTH));
  let unsigned = 0;
  let signed = 0;
  for (let index = 0; index < BLOCK_SIZE; index++) {
    const inChecksum = index >= CHECKSUM_OFFSET && index < CHECKSUM_OFFSET + CHECKSUM_LENGTH;
    const byte = inChecksum ? SPACE : block[index];
    unsigned += byte;
    signed += byte > 0x7f ? byte - 0x100 : byte;
  }
  return expected === unsigned || expected === signed;
}

export function isGnuHeader(block: Uint8Array): boolean {
  return parseString(block.subarray(257, 265)) === 'ustar  ';
}

/**
 * Reads an optional time from a GNU header. Zero means the archiver did not record it.
 */
function parseGnuTime(field: Uint8Array): number | undefined {
  return parseNumber(field) || undefined;
}

/**
 * Parses one 512-byte header block.
 *
 * POSIX ustar headers mark the magic as `ustar\0`, and their prefix field extends the name.
 * GNU headers mark it as `ustar ` and use the same bytes for the access time, the change time, and sparse data.
 */
export function parseHeader(block: Uint8Array): TarObjectHeader {
  const magicBytes = parseString(block.subarray(257, 263));
  const isPosix = block[262] === 0 && magicBytes === 'ustar';
  const isGnu = isGnuHeader(block);
  return {
    name: parseString(block.subarray(0, 100)),
    mode: parseNumber(block.subarray(100, 108)),
    userId: parseNumber(block.subarray(108, 116)),
    groupId: parseNumber(block.subarray(116, 124)),
    size: parseNumber(block.subarray(124, 136)),
    modifiedTime: parseNumber(block.subarray(136, 148)),
    accessTime: isGnu ? parseGnuTime(block.subarray(345, 357)) : undefined,
    changeTime: isGnu ? parseGnuTime(block.subarray(357, 369)) : undefined,
    checksum: parseOctal(block.subarray(148, 156)),
    type: block[156] ? String.fromCharCode(block[156]) : TAR_OBJECT_TYPE_FILE,
    linkName: parseString(block.subarray(157, 257)),
    magicBytes,
    version: parseString(block.subarray(263, 265)),
    userName: parseString(block.subarray(265, 297)),
    groupName: parseString(block.subarray(297, 329)),
    deviceMajorNumber: parseNumber(block.subarray(329, 337)),
    deviceMinorNumber: parseNumber(block.subarray(337, 345)),
    prefix: isPosix ? parseString(block.subarray(345, 500)) : '',
    attrs: {},
    xattrs: {},
  };
}
