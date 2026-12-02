import PushStream from './PushStream.js';
import { BLOCK_SIZE, decodeText, parseNumber } from './header.js';
import { paxText } from './pax.js';

/** One stretch of data in a sparse file. The bytes between stretches are zeros. */
export type SparseSegment = { offset: number, length: number };

export type SparseLayout = {
  /** The size of the expanded file. */
  realSize: number,
  /** The stretches of data, or null when the map comes first in the data, as in GNU sparse format 1.0. */
  segments: SparseSegment[] | null,
  /** The real name of the file, when the archive stores it apart from the header. */
  name?: string,
};

const SEGMENT_SIZE = 24;
const NEWLINE = 0x0a;
const ZERO_CHUNK_SIZE = 65_536;

function readSegments(block: Uint8Array, start: number, count: number): SparseSegment[] {
  const segments: SparseSegment[] = [];
  for (let index = 0; index < count; index++) {
    const at = start + index * SEGMENT_SIZE;
    // Unused slots are all NUL bytes.
    if (block[at] !== 0) {
      segments.push({ offset: parseNumber(block.subarray(at, at + 12)), length: parseNumber(block.subarray(at + 12, at + 24)) });
    }
  }
  return segments;
}

/**
 * Reads the sparse map from an old GNU sparse header (type `S`). It holds up to 4 segments.
 */
export function gnuSparseHeader(block: Uint8Array) {
  return {
    segments: readSegments(block, 386, 4),
    isExtended: block[482] !== 0,
    realSize: parseNumber(block.subarray(483, 495)),
  };
}

/**
 * Reads a GNU sparse extension block, which follows the header when the map has more than 4 segments. It holds up to 21 segments.
 */
export function gnuSparseExtension(block: Uint8Array) {
  return {
    segments: readSegments(block, 0, 21),
    isExtended: block[504] !== 0,
  };
}

function toNumbers(text: string): number[] {
  return text.split(',').map((value) => parseInt(value, 10));
}

function pairUp(offsets: number[], lengths: number[]): SparseSegment[] {
  if (offsets.length !== lengths.length || [...offsets, ...lengths].some((value) => !(value >= 0))) {
    throw new Error('Malformed tar archive: invalid GNU sparse map.');
  }
  return offsets.map((offset, index) => ({ offset, length: lengths[index] }));
}

/**
 * Reads the sparse layout from pax records, for GNU sparse formats 0.0, 0.1, and 1.0. Returns null for a file that is not sparse.
 *
 * @link https://www.gnu.org/software/tar/manual/html_node/Sparse-Formats.html
 */
export function paxSparseLayout(records: Map<string, Uint8Array>, list: Array<[string, Uint8Array]>): SparseLayout | null {
  const realSize = paxText(records, 'GNU.sparse.realsize') ?? paxText(records, 'GNU.sparse.size');
  const name = paxText(records, 'GNU.sparse.name');
  const map = paxText(records, 'GNU.sparse.map');
  const layout = { realSize: parseInt(realSize ?? '', 10), name };
  if (paxText(records, 'GNU.sparse.major') === '1') {
    return { ...layout, segments: null };
  }
  if (map !== undefined) {
    const numbers = map === '' ? [] : toNumbers(map);
    return { ...layout, segments: pairUp(numbers.filter((_, index) => index % 2 === 0), numbers.filter((_, index) => index % 2 === 1)) };
  }
  // Format 0.0 repeats the offset and numbytes keys once per segment.
  const values = (key: string) => list.filter(([recordKey]) => recordKey === key).map(([, value]) => parseInt(decodeText(value), 10));
  const offsets = values('GNU.sparse.offset');
  return offsets.length === 0 ? null : { ...layout, segments: pairUp(offsets, values('GNU.sparse.numbytes')) };
}

/**
 * Turns the stored data of a sparse file back into the full file. It writes zeros for the holes, only as fast as the body is read.
 */
export default class SparseExpander {
  protected readonly body: PushStream<Uint8Array>;

  protected readonly realSize: number;

  protected readonly maxMapSize: number;

  protected segments: SparseSegment[] | null;

  /** Format 1.0 only: the numbers of the map read so far, and the digits of the next one. */
  protected mapNumbers: number[] = [];

  protected mapDigits = '';

  protected mapSize = 0;

  /** Format 1.0 only: the padding left after the map, which ends on a block boundary. */
  protected mapPadding = 0;

  protected index = 0;

  protected leftInSegment = 0;

  /** The offset in the expanded file of the next byte to write. */
  protected cursor = 0;

  constructor(body: PushStream<Uint8Array>, layout: SparseLayout, maxMapSize: number) {
    this.body = body;
    this.realSize = layout.realSize;
    this.segments = layout.segments;
    this.maxMapSize = maxMapSize;
  }

  async write(data: Uint8Array) {
    let rest = data;
    if (!this.segments || this.mapPadding > 0) {
      rest = this.readMap(rest);
    }
    while (rest.length > 0) {
      await this.enterSegment();
      const length = Math.min(this.leftInSegment, rest.length);
      await this.push(rest.subarray(0, length));
      this.leftInSegment -= length;
      this.cursor += length;
      rest = rest.subarray(length);
    }
  }

  /**
   * Writes the zeros after the last segment. Fails if the data did not fill the map.
   */
  async finish() {
    if (!this.segments || this.mapPadding > 0 || this.leftInSegment > 0) {
      throw new Error('Malformed tar archive: a sparse file has less data than its map describes.');
    }
    // Trailing segments of length zero mark a file that ends in a hole. A segment with a length needs data, which is missing.
    while (this.index < this.segments.length) {
      await this.enterSegment();
      if (this.leftInSegment > 0) {
        throw new Error('Malformed tar archive: a sparse file has less data than its map describes.');
      }
    }
    await this.zeros(this.realSize - this.cursor);
  }

  /**
   * Moves to the next segment once the current one is full, and writes the zeros of the hole before it.
   */
  protected async enterSegment() {
    if (this.leftInSegment > 0) {
      return;
    }
    const segment = this.segments![this.index++];
    if (!segment) {
      throw new Error('Malformed tar archive: a sparse file has more data than its map describes.');
    }
    if (segment.offset < this.cursor || segment.length < 0 || segment.offset + segment.length > this.realSize) {
      throw new Error('Malformed tar archive: a sparse map segment is out of order or out of range.');
    }
    await this.zeros(segment.offset - this.cursor);
    this.cursor = segment.offset;
    this.leftInSegment = segment.length;
  }

  /**
   * Reads the format 1.0 map: the segment count, then an offset and a length per segment, each on its own line.
   * Returns the bytes after the map and its padding.
   */
  protected readMap(data: Uint8Array): Uint8Array {
    let index = 0;
    while (!this.segments && index < data.length) {
      this.readMapByte(data[index++]);
    }
    const skip = Math.min(this.mapPadding, data.length - index);
    this.mapPadding -= skip;
    return data.subarray(index + skip);
  }

  protected readMapByte(byte: number) {
    if (++this.mapSize > this.maxMapSize) {
      throw new Error(`Tar sparse map size is greater than the specified max size of ${this.maxMapSize} bytes.`);
    }
    if (byte !== NEWLINE) {
      this.mapDigits += String.fromCharCode(byte);
      return;
    }
    this.mapNumbers.push(parseInt(this.mapDigits, 10));
    this.mapDigits = '';
    const [count] = this.mapNumbers;
    if (!(count >= 0)) {
      throw new Error('Malformed tar archive: invalid GNU sparse map.');
    }
    // Each segment takes at least 4 bytes of map, so a larger count can't fit in the limit.
    if (count > this.maxMapSize / 4) {
      throw new Error(`Tar sparse map size is greater than the specified max size of ${this.maxMapSize} bytes.`);
    }
    if (this.mapNumbers.length === count * 2 + 1) {
      const rest = this.mapNumbers.slice(1);
      this.segments = pairUp(rest.filter((_, index) => index % 2 === 0), rest.filter((_, index) => index % 2 === 1));
      this.mapPadding = (BLOCK_SIZE - (this.mapSize % BLOCK_SIZE)) % BLOCK_SIZE;
    }
  }

  protected async push(chunk: Uint8Array) {
    // A cancelled body discards its data, and extraction carries on with the next object.
    // A segment of length zero gives an empty chunk, which is not worth a read.
    if (this.body.isOpen && chunk.length > 0) {
      await this.body.push(chunk);
    }
  }

  protected async zeros(count: number) {
    for (let left = count; left > 0 && this.body.isOpen; left -= ZERO_CHUNK_SIZE) {
      await this.body.push(new Uint8Array(Math.min(left, ZERO_CHUNK_SIZE)));
    }
  }
}
