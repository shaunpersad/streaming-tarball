import { TarObject, extract } from '../../src/index.js';
import { readAll, toStream } from './tar.js';

export type CollectedObject = {
  name: string,
  type: string,
  linkName: string,
  size: number,
  body: Uint8Array | null,
};

const decoder = new TextDecoder();

export const text = (bytes: Uint8Array | null) => (bytes ? decoder.decode(bytes) : null);

/**
 * Reads every object and its body in order, the way a typical consumer does.
 */
export async function collect(stream: ReadableStream<TarObject>): Promise<CollectedObject[]> {
  const objects: CollectedObject[] = [];
  for await (const { header, body } of stream) {
    objects.push({
      name: header.name,
      type: header.type,
      linkName: header.linkName,
      size: header.size,
      body: body ? await readAll(body) : null,
    });
  }
  return objects;
}

export async function collectBytes(bytes: Uint8Array, chunkSize = 1000): Promise<CollectedObject[]> {
  return collect(extract(toStream(bytes, chunkSize)));
}

export async function gunzipBase64(base64: string): Promise<Uint8Array> {
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return readAll(stream);
}
