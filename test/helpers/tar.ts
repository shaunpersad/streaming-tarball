export type TarEntry = {
  name: string,
  body?: Uint8Array | string,
  type?: string,
  linkName?: string,
  mode?: number,
  modifiedTime?: number,
  /** Pax records for this entry, written as a preceding `x` entry. */
  pax?: Record<string, string>,
  /** The type of the entry that holds `pax`. Defaults to `x`. Solaris tar writes `X`. */
  paxType?: string,
  /** Writes the name as a preceding GNU `L` entry instead of in the header. */
  gnuLongName?: boolean,
  /** Overrides the size field, to build malformed archives. */
  size?: number,
};

export type TarOptions = {
  format?: 'ustar' | 'gnu',
  /** Pax records that apply to every entry, written as a leading `g` entry. */
  globalPax?: Record<string, string>,
  /** Leaves out the two zero blocks that end the archive. */
  omitEnd?: boolean,
};

const encoder = new TextEncoder();
const BLOCK = 512;

const toBytes = (body: Uint8Array | string = '') => (typeof body === 'string' ? encoder.encode(body) : body);

function writeString(block: Uint8Array, offset: number, length: number, value: string) {
  block.set(encoder.encode(value).subarray(0, length), offset);
}

function writeOctal(block: Uint8Array, offset: number, length: number, value: number) {
  writeString(block, offset, length, `${value.toString(8).padStart(length - 1, '0')}\0`);
}

function header(entry: TarEntry, size: number, format: 'ustar' | 'gnu'): Uint8Array {
  const block = new Uint8Array(BLOCK);
  writeString(block, 0, 100, entry.name);
  writeOctal(block, 100, 8, entry.mode ?? 0o644);
  writeOctal(block, 108, 8, 0);
  writeOctal(block, 116, 8, 0);
  writeOctal(block, 124, 12, size);
  writeOctal(block, 136, 12, entry.modifiedTime ?? 0);
  block.fill(0x20, 148, 156);
  writeString(block, 156, 1, entry.type ?? '0');
  writeString(block, 157, 100, entry.linkName ?? '');
  writeString(block, 257, 8, format === 'gnu' ? 'ustar  \0' : 'ustar\x0000');
  writeString(block, 265, 32, 'user');
  writeString(block, 297, 32, 'group');
  const checksum = block.reduce((sum, byte) => sum + byte, 0);
  writeString(block, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);
  return block;
}

function padded(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(bytes.length / BLOCK) * BLOCK);
  out.set(bytes);
  return out;
}

/**
 * Encodes pax records. Each record's length counts its own digits and its UTF-8 bytes.
 */
export function paxRecords(records: Record<string, string>): Uint8Array {
  let text = '';
  for (const [key, value] of Object.entries(records)) {
    const rest = ` ${key}=${value}\n`;
    const restLength = encoder.encode(rest).length;
    let length = restLength + 1;
    while (String(length).length + restLength !== length) {
      length = String(length).length + restLength;
    }
    text += `${length}${rest}`;
  }
  return encoder.encode(text);
}

function entryBlocks(entry: TarEntry, format: 'ustar' | 'gnu'): Uint8Array[] {
  const blocks: Uint8Array[] = [];
  if (entry.pax) {
    const records = paxRecords(entry.pax);
    blocks.push(header({ name: 'PaxHeader', type: entry.paxType ?? 'x' }, records.length, format), padded(records));
  }
  if (entry.gnuLongName) {
    const name = encoder.encode(`${entry.name}\0`);
    blocks.push(header({ name: '././@LongLink', type: 'L' }, name.length, format), padded(name));
  }
  const body = toBytes(entry.body);
  blocks.push(header(entry, entry.size ?? body.length, format), padded(body));
  return blocks;
}

/**
 * Builds a tar archive in memory.
 */
export function buildTar(entries: TarEntry[], options: TarOptions = {}): Uint8Array {
  const format = options.format ?? 'ustar';
  const blocks: Uint8Array[] = [];
  if (options.globalPax) {
    const records = paxRecords(options.globalPax);
    blocks.push(header({ name: 'GlobalHead', type: 'g' }, records.length, format), padded(records));
  }
  for (const entry of entries) {
    blocks.push(...entryBlocks(entry, format));
  }
  if (!options.omitEnd) {
    blocks.push(new Uint8Array(BLOCK * 2));
  }
  const out = new Uint8Array(blocks.reduce((total, block) => total + block.length, 0));
  let offset = 0;
  for (const block of blocks) {
    out.set(block, offset);
    offset += block.length;
  }
  return out;
}

/**
 * Builds deterministic bytes that differ at every offset, so a misplaced chunk changes the result.
 */
export function patternBytes(length: number, seed = 0): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index++) {
    bytes[index] = (index * 31 + seed * 7 + (index >> 8)) % 251;
  }
  return bytes;
}

/**
 * Streams bytes in chunks of a fixed size, and records how many bytes were pulled and whether it was cancelled.
 */
export function trackedSource(bytes: Uint8Array, chunkSize: number) {
  const stats = { pulled: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = bytes.slice(stats.pulled, stats.pulled + chunkSize);
      stats.pulled += chunk.length;
      if (chunk.length > 0) controller.enqueue(chunk);
      if (stats.pulled >= bytes.length) controller.close();
    },
    cancel() {
      stats.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { stream, stats };
}

export function toStream(bytes: Uint8Array, chunkSize = 1000): ReadableStream<Uint8Array> {
  return trackedSource(bytes, chunkSize).stream;
}

export async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export const tick = (ms = 50) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});
