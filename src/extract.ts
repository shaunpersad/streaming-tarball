import TarObject from './TarObject.js';
import extractStream, { ExtractStreamOptions } from './extractStream.js';
import decompress from './lib/decompress.js';

export type ExtractOptions = ExtractStreamOptions & {
  /** Decompresses gzip input before extracting it. Defaults to true. */
  decompress?: boolean,
};

/**
 * Returns a readable stream of tar objects. Each object's body is its own stream of that object's data.
 *
 * Gzip input is decompressed first, unless `options.decompress` is false.
 */
export default function extract(stream: ReadableStream<ArrayBufferView>, options: ExtractOptions = {}): ReadableStream<TarObject> {
  const input = options.decompress === false ? stream : decompress(stream);
  return input.pipeThrough(extractStream(options));
}
