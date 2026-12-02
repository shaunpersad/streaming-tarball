import {
  TAR_OBJECT_TYPE_BLOCK_SPECIAL,
  TAR_OBJECT_TYPE_CHAR_SPECIAL,
  TAR_OBJECT_TYPE_DIRECTORY,
  TAR_OBJECT_TYPE_FIFO,
  TAR_OBJECT_TYPE_FILE,
  TAR_OBJECT_TYPE_GNU_SPARSE,
  TAR_OBJECT_TYPE_HARD_LINK,
  TAR_OBJECT_TYPE_SYM_LINK,
  TarObjectHeader,
} from '../TarObject.js';
import { PaxRecord, applyOverrides } from './pax.js';
import { SparseSegment, gnuSparseHeader, paxSparseLayout } from './sparse.js';

/** POSIX stores no data for these types, whatever the size field says. */
const TYPES_WITHOUT_DATA = new Set<string>([
  TAR_OBJECT_TYPE_HARD_LINK,
  TAR_OBJECT_TYPE_SYM_LINK,
  TAR_OBJECT_TYPE_CHAR_SPECIAL,
  TAR_OBJECT_TYPE_BLOCK_SPECIAL,
  TAR_OBJECT_TYPE_DIRECTORY,
  TAR_OBJECT_TYPE_FIFO,
]);

const TYPE_FLAG_OFFSET = 156;

export type Entry = {
  header: TarObjectHeader,
  /** The number of data bytes the entry takes in the archive. */
  storedSize: number,
  /** The layout of a sparse file, or null for any other entry. */
  sparse: {
    realSize: number,
    segments: SparseSegment[] | null,
  } | null,
  /** True when the old GNU sparse map continues in extension blocks after the header. */
  hasSparseExtension: boolean,
};

/**
 * Old archivers mark a directory with a trailing slash on a regular file entry, since V7 tar had no directory type.
 */
function isV7Directory(header: TarObjectHeader, block: Uint8Array): boolean {
  const flag = block[TYPE_FLAG_OFFSET];
  return (flag === 0 || flag === TAR_OBJECT_TYPE_FILE.charCodeAt(0)) && header.name.endsWith('/');
}

/**
 * Builds the final header of an object from its header block and the pax and GNU records that came before it.
 *
 * `nextRecords` holds the records for this object only, in order. Later records win over earlier ones and over global records.
 */
export function resolveEntry(header: TarObjectHeader, block: Uint8Array, globalRecords: Map<string, Uint8Array>, nextRecords: PaxRecord[]): Entry {
  const records = new Map([...globalRecords, ...nextRecords]);
  applyOverrides(header, records);
  if (header.prefix) {
    header.name = `${header.prefix}/${header.name}`;
    header.prefix = '';
  }
  if (isV7Directory(header, block)) {
    header.type = TAR_OBJECT_TYPE_DIRECTORY;
  }
  const storedSize = TYPES_WITHOUT_DATA.has(header.type) ? 0 : header.size;
  if (header.type === TAR_OBJECT_TYPE_GNU_SPARSE) {
    const { segments, isExtended, realSize } = gnuSparseHeader(block);
    return { header, storedSize, sparse: { realSize, segments }, hasSparseExtension: isExtended };
  }
  const sparse = paxSparseLayout(records, nextRecords);
  header.name = sparse?.name ?? header.name;
  return { header, storedSize, sparse, hasSparseExtension: false };
}
