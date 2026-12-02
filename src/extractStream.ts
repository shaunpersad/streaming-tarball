import TarObject from './TarObject.js';
import TarDecoder, { TarDecoderOptions } from './lib/TarDecoder.js';

export type ExtractStreamOptions = TarDecoderOptions;

export type ExtractStream = {
  readable: ReadableStream<TarObject>,
  writable: WritableStream<ArrayBufferView>,
};

/**
 * Creates a stream that you write tar bytes to, and read tar objects from.
 *
 * Use it with `pipeThrough()`. Read or discard each object's body before you read the next object:
 * the extractor only moves past an object once its body is consumed or cancelled.
 */
export default function extractStream(options?: ExtractStreamOptions): ExtractStream {
  const decoder = new TarDecoder(options);
  return {
    readable: decoder.objects.readable,
    writable: decoder.createWritable(),
  };
}
