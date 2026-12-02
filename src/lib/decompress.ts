import { BLOCK_SIZE, hasValidChecksum } from './header.js';

type Signature = { name: string, bytes: number[] };

const GZIP: Signature = { name: 'gzip', bytes: [0x1f, 0x8b] };

/** Formats that web streams can't decompress. Detecting them gives a clear error instead of a checksum error. */
const UNSUPPORTED: Signature[] = [
  { name: 'bzip2', bytes: [0x42, 0x5a, 0x68] },
  { name: 'xz', bytes: [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00] },
  { name: 'zstd', bytes: [0x28, 0xb5, 0x2f, 0xfd] },
  { name: 'lzip', bytes: [0x4c, 0x5a, 0x49, 0x50] },
  { name: 'Unix compress', bytes: [0x1f, 0x9d] },
];

const matches = (head: Uint8Array, { bytes }: Signature) => bytes.every((byte, index) => head[index] === byte);

function toUint8Array(view: ArrayBufferView): Uint8Array {
  return view instanceof Uint8Array ? view : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

async function forward(reader: ReadableStreamDefaultReader<ArrayBufferView>, controller: ReadableStreamDefaultController<Uint8Array>) {
  const { done, value } = await reader.read();
  if (done) {
    controller.close();
  } else {
    controller.enqueue(toUint8Array(value));
  }
}

/**
 * Reads chunks until there is a whole block, or the input ends. Returns the chunks and their first bytes.
 */
async function peek(reader: ReadableStreamDefaultReader<ArrayBufferView>) {
  const chunks: Uint8Array[] = [];
  const head = new Uint8Array(BLOCK_SIZE);
  let length = 0;
  while (length < BLOCK_SIZE) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    const chunk = toUint8Array(value);
    chunks.push(chunk);
    head.set(chunk.subarray(0, BLOCK_SIZE - length), length);
    length += Math.min(chunk.length, BLOCK_SIZE - length);
  }
  return { chunks, head: head.subarray(0, length) };
}

/**
 * Builds a stream that gives back the peeked chunks, then the rest of the input.
 */
function replay(chunks: Uint8Array[], reader: ReadableStreamDefaultReader<ArrayBufferView>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const next = chunks.shift();
      return next ? controller.enqueue(next) : forward(reader, controller);
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
}

/**
 * Picks the decompressor for the input. A first block that is a valid tar header means the input is not compressed,
 * so a file name that happens to start with a signature, such as `BZh`, is never mistaken for one.
 */
async function open(source: ReadableStreamDefaultReader<ArrayBufferView>): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const { chunks, head } = await peek(source);
  const input = replay(chunks, source);
  if (head.length === BLOCK_SIZE && hasValidChecksum(head)) {
    return input.getReader();
  }
  const unsupported = UNSUPPORTED.find((signature) => matches(head, signature));
  if (unsupported) {
    await source.cancel();
    throw new Error(`The input is compressed with ${unsupported.name}, which this runtime can't decompress. Decompress it before you extract it.`);
  }
  if (!matches(head, GZIP)) {
    return input.getReader();
  }
  // The DOM types declare the writable side as taking any BufferSource. A Uint8Array is one, but TypeScript can't relate the stream types.
  const gunzip = new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;
  return input.pipeThrough(gunzip).getReader();
}

/**
 * Decompresses gzip input, and passes other input through.
 *
 * It recognizes the format from the first bytes, and only once a reader asks for data.
 * Formats that web streams can't decompress, such as bzip2 and xz, cause a clear error.
 */
export default function decompress(stream: ReadableStream<ArrayBufferView>): ReadableStream<Uint8Array> {
  const source = stream.getReader();
  let output: ReadableStreamDefaultReader<Uint8Array> | null = null;
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      output ??= await open(source);
      await forward(output, controller);
    },
    cancel: (reason) => (output ?? source).cancel(reason),
  }, { highWaterMark: 0 });
}
