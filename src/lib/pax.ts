import { TarObjectHeader } from '../TarObject.js';
import { decodeText } from './header.js';

export const PAX_KEY_NAME = 'path';
export const PAX_KEY_LINK_NAME = 'linkpath';
export const PAX_KEY_SIZE = 'size';

/** A pax record. The value stays as bytes, since `hdrcharset=BINARY` and xattr values need not be UTF-8. */
export type PaxRecord = [key: string, value: Uint8Array];

const SPACE = 0x20;
const EQUALS = 0x3d;
const NEWLINE = 0x0a;
const SCHILY_XATTR = 'SCHILY.xattr.';
const LIBARCHIVE_XATTR = 'LIBARCHIVE.xattr.';
const GNU_SPARSE = 'GNU.sparse.';

/**
 * Parses pax extended header records, each of the form `<length> <key>=<value>\n`, in order.
 *
 * The length counts bytes, including its own digits and the newline. A key can repeat, as GNU sparse format 0.0 requires.
 *
 * @link https://pubs.opengroup.org/onlinepubs/9699919799/utilities/pax.html#tag_20_92_13_03
 */
export function parsePaxRecords(bytes: Uint8Array): PaxRecord[] {
  const records: PaxRecord[] = [];
  let offset = 0;
  // Some archivers pad the records with NUL bytes.
  while (offset < bytes.length && bytes[offset] !== 0) {
    const { record, end } = parseRecord(bytes, offset);
    records.push(record);
    offset = end;
  }
  return records;
}

function parseRecord(bytes: Uint8Array, offset: number) {
  const space = bytes.indexOf(SPACE, offset);
  const end = offset + parseInt(decodeText(bytes.subarray(offset, space)), 10);
  const equals = bytes.indexOf(EQUALS, space);
  const isValid = space !== -1 && end > space && end <= bytes.length && bytes[end - 1] === NEWLINE && equals !== -1 && equals < end;
  if (!isValid) {
    throw new Error('Malformed tar archive: invalid pax extended header record.');
  }
  const record: PaxRecord = [decodeText(bytes.subarray(space + 1, equals)), bytes.slice(equals + 1, end - 1)];
  return { record, end };
}

export function paxText(records: Map<string, Uint8Array>, key: string): string | undefined {
  const value = records.get(key);
  return value === undefined ? undefined : decodeText(value);
}

type Apply = (header: TarObjectHeader, value: string) => void;

const toInteger = (value: string) => parseInt(value, 10) || 0;
const toTime = (value: string) => Number(value) || 0;

/**
 * Pax keys that replace header fields.
 *
 * @link https://pubs.opengroup.org/onlinepubs/9699919799/utilities/pax.html#tag_20_92_13_01
 */
const HEADER_FIELDS: Partial<Record<string, Apply>> = {
  atime: (header, value) => { header.accessTime = toTime(value); },
  ctime: (header, value) => { header.changeTime = toTime(value); },
  gid: (header, value) => { header.groupId = toInteger(value); },
  gname: (header, value) => { header.groupName = value; },
  mtime: (header, value) => { header.modifiedTime = toTime(value); },
  [PAX_KEY_SIZE]: (header, value) => { header.size = toInteger(value); },
  uid: (header, value) => { header.userId = toInteger(value); },
  uname: (header, value) => { header.userName = value; },
  [PAX_KEY_LINK_NAME]: (header, value) => { header.linkName = value; },
  [PAX_KEY_NAME]: (header, value) => {
    header.name = value;
    header.prefix = '';
  },
};

/**
 * Sets an own property, so a key such as `__proto__` or `toString` is stored like any other key.
 */
function setOwn<T>(target: Record<string, T>, key: string, value: T) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

const hasOwn = (target: object, key: string) => Object.prototype.hasOwnProperty.call(target, key);

/**
 * Decodes the base64 that libarchive writes for xattr values. It leaves out the padding.
 */
function fromBase64(value: string): Uint8Array {
  const padded = value.padEnd(Math.ceil(value.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

/**
 * Stores an xattr record. libarchive URL-encodes the name and base64-encodes the value, while star stores both as they are.
 */
function applyXattr(header: TarObjectHeader, key: string, value: Uint8Array) {
  if (key.startsWith(LIBARCHIVE_XATTR)) {
    setOwn(header.xattrs, decodeURIComponent(key.slice(LIBARCHIVE_XATTR.length)), fromBase64(decodeText(value)));
  } else if (key.startsWith(SCHILY_XATTR) && !hasOwn(header.xattrs, key.slice(SCHILY_XATTR.length))) {
    setOwn(header.xattrs, key.slice(SCHILY_XATTR.length), value);
  }
}

/**
 * Applies pax records to a header.
 *
 * Records that do not map to a header field go into `header.attrs`, except the GNU sparse records, which describe the data layout.
 * An empty value removes an earlier record of the same key, as POSIX requires.
 */
export function applyOverrides(header: TarObjectHeader, records: Map<string, Uint8Array>) {
  for (const [key, value] of records) {
    if (value.length === 0) {
      continue;
    }
    const apply = hasOwn(HEADER_FIELDS, key) ? HEADER_FIELDS[key] : undefined;
    if (apply) {
      apply(header, decodeText(value));
      continue;
    }
    applyXattr(header, key, value);
    if (!key.startsWith(GNU_SPARSE)) {
      setOwn(header.attrs, key, decodeText(value));
    }
  }
}
