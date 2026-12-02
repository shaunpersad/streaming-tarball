/**
 * Checks the built package in any runtime. Node.js, workerd, and the browsers all call this with the loaded module.
 */

const encoder = new TextEncoder();

function header(name, size, type = '0') {
  const block = new Uint8Array(512);
  const put = (offset, value) => block.set(encoder.encode(value), offset);
  put(0, name);
  put(100, '0000644\0');
  put(108, '0000000\0');
  put(116, '0000000\0');
  put(124, `${size.toString(8).padStart(11, '0')}\0`);
  put(136, '00000000000\0');
  block.fill(0x20, 148, 156);
  put(156, type);
  put(257, 'ustar\x0000');
  put(148, `${block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `);
  return block;
}

function entry(name, body, type = '0') {
  const data = typeof body === 'string' ? encoder.encode(body) : body;
  const padded = new Uint8Array(Math.ceil(data.length / 512) * 512);
  padded.set(data);
  return [header(name, data.length, type), padded];
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function tar(entries) {
  return concat([...entries.flatMap(([name, body, type]) => entry(name, body, type)), new Uint8Array(1024)]);
}

function streamOf(bytes, chunkSize = 100) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      controller.enqueue(bytes.slice(offset, offset + chunkSize));
      offset += chunkSize;
      if (offset >= bytes.length) {
        controller.close();
      }
    },
  }, { highWaterMark: 0 });
}

/**
 * Reads a stream with a reader. `new Response(stream)` would also work, but Chromium and Firefox replace a stream's error with a generic one.
 */
async function readAll(stream) {
  const chunks = [];
  const reader = stream.getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    chunks.push(next.value);
  }
  return concat(chunks);
}

async function names(objects) {
  const result = [];
  const reader = objects.getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    result.push(`${next.value.header.name}:${(await next.value.text()) ?? ''}`);
  }
  return result.join(',');
}

export async function runSmoke({ extract, extractStream, TAR_OBJECT_TYPE_DIRECTORY }) {
  const passed = [];
  const check = (name, ok) => {
    if (!ok) {
      throw new Error(`Smoke check failed: ${name}`);
    }
    passed.push(name);
  };

  const simple = tar([['dir/', '', TAR_OBJECT_TYPE_DIRECTORY], ['dir/a.txt', 'hello'], ['b.txt', 'x'.repeat(2000)]]);
  check('extracts names and bodies', await names(extract(streamOf(simple))) === `dir/:,dir/a.txt:hello,b.txt:${'x'.repeat(2000)}`);
  check('works with pipeThrough', await names(streamOf(simple).pipeThrough(extractStream())) === `dir/:,dir/a.txt:hello,b.txt:${'x'.repeat(2000)}`);

  const gzipped = await readAll(streamOf(simple).pipeThrough(new CompressionStream('gzip')));
  check('decompresses gzip input', (await names(extract(streamOf(gzipped)))).startsWith('dir/:,dir/a.txt:hello'));

  const inner = tar([['inner.txt', 'nested']]);
  const reader = extract(streamOf(tar([['inner.tar', inner], ['after.txt', 'after']]))).getReader();
  const outer = (await reader.read()).value;
  check('extracts a tar from a body stream', await names(extract(outer.body)) === 'inner.txt:nested');
  check('moves on after a nested extract', (await reader.read()).value.header.name === 'after.txt');

  const skipping = extract(streamOf(simple)).getReader();
  await (await skipping.read()).value.discard();
  await (await skipping.read()).value.discard();
  check('discards bodies', await (await skipping.read()).value.text() === 'x'.repeat(2000));

  // b.txt's data starts at byte 2048, after three header blocks and one data block, so this cuts its body short.
  const truncated = extract(streamOf(simple.subarray(0, 2048 + 1000))).getReader();
  await (await truncated.read()).value.discard();
  await (await truncated.read()).value.discard();
  const open = (await truncated.read()).value;
  const failure = await readAll(open.body).then(() => null, (err) => err);
  check('errors the open body on truncated input', failure instanceof Error && /ended in the middle/.test(failure.message));

  return passed;
}
