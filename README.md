# streaming-tarball
Streaming tar decoder, built on web streams. Targeted for use in Cloudflare Workers, and works in any runtime with web streams.

## Supported runtimes
- Cloudflare Workers (workerd). It needs no `nodejs_compat` flag.
- Node.js 18 and later, from ES modules or CommonJS.
- Browsers: Chrome and Edge 85, Firefox 102, and Safari 14.1, or later. Gzip input also needs `DecompressionStream`, which arrived in Firefox 113 and Safari 16.4.
- Deno and Bun implement the same web streams, but the package is not tested on them.

## Features
- Extract tarballs of any size with no file system and low memory use.
- Reads the V7, ustar, pax, GNU, and Solaris formats: long names and link names, UTF-8 names, pax attributes, extended attributes, and times before 1970 or past 2242.
- Expands GNU sparse files (the old GNU format and pax formats 0.0, 0.1, and 1.0). It writes the zeros of a hole only as fast as you read them.
- Decompresses gzip input on its own.
- Applies backpressure. The extractor reads input only as fast as you read object bodies.
- Checks each header checksum, and errors on malformed or truncated input. No reader is left waiting.

## Installation
```shell
npm install streaming-tarball
```

The package ships ES module and CommonJS builds with type declarations, so `import` and `require` both work.

## Usage
Use `extract` to get a readable stream of tar objects. Each object has a header, and a body stream if it has data.
`obj.text()` reads the whole body as text.
```ts
import { extract } from 'streaming-tarball';

const response = await fetch('https://github.com/shaunpersad/streaming-tarball/archive/refs/heads/main.tar.gz');

// The extractor sees that the input is gzipped, and decompresses it.
for await (const obj of extract(response.body!)) {
  console.log('name:', obj.header.name, 'type:', obj.header.type, 'size:', obj.header.size);
  console.log('text body:', await obj.text());
}
```

The body is a stream of bytes (`ReadableStream<Uint8Array>`), so you can also pipe it somewhere:
```ts
for await (const { header, body } of extract(stream)) {
  if (body) {
    await body.pipeTo(someWritableStream);
  }
}
```

`extractStream()` returns the same extractor as a `{ readable, writable }` pair, for `pipeThrough()`.
It does not decompress, so pipe gzip input through `DecompressionStream` first:
```ts
import { extractStream } from 'streaming-tarball';

const objects = stream.pipeThrough(new DecompressionStream('gzip')).pipeThrough(extractStream());
```

### Compression
`extract` decompresses gzip input. It knows the format from the first bytes, so tar input passes through as it is.
Web streams can't decompress bzip2, xz, zstd, lzip, or Unix compress, so for those, `extract` errors with the format's name.
Decompress them with another library first, then pass the tar bytes to `extract`.
Set `decompress: false` to turn detection off.

### The one rule: read or discard each body
A body is a window into the input stream, so the extractor can't reach the next object until the current body is done.
For each object, do one of these before you ask for the next object:

- Read the body to the end.
- Call `obj.discard()`, or cancel the body with `obj.body.cancel()`. The extractor skips the rest of it and moves on.

If you collect objects first and read their bodies later, the stream waits for you to read the first body.
```ts
import { TAR_OBJECT_TYPE_FILE, extract } from 'streaming-tarball';

for await (const obj of extract(stream)) {
  if (obj.header.type === TAR_OBJECT_TYPE_FILE && obj.header.size < 100_000) {
    console.log('file found:', obj.header.name, 'text body:', await obj.text());
  } else {
    await obj.discard();
  }
}
```

A body can be the input to another extractor, so a tar inside a tar extracts as a stream too:
```ts
for await (const outer of extract(stream)) {
  if (outer.header.name.endsWith('.tar') && outer.body) {
    for await (const inner of extract(outer.body)) {
      await inner.discard();
    }
  } else {
    await outer.discard();
  }
}
```

### Errors and cancellation
- Any failure (a bad header checksum, a malformed pax record, a size limit, an error from the source) errors the objects stream and the body being read.
- If the input ends in the middle of an object, the body being read errors. If it ends after a pax entry or a GNU long name, before the object it describes, the objects stream errors.
- If you stop reading the objects stream (for example, you `break` out of a `for await` loop), the extractor still finishes the body you hold, then cancels the source.
- An archive may end without the end-of-archive marker, as long as it ends between objects.

### Untrusted archives
Names come from the archive as they are. A name can be absolute, such as `/etc/passwd`, or climb out of a folder, such as `../../etc/passwd`.
A link target can do the same. If you write objects to a file system, check each name and link target first, and skip any that would land outside your target folder.
A name from a pax record can also hold a NUL character, which some file system APIs treat as the end of the name. Reject names that contain one.

A sparse file reports its expanded size, which can be far larger than the archive. A small archive can describe a file of many terabytes. Check `header.size` before you read a body into memory.

## API
- `extract(stream, options?): ReadableStream<TarObject>`
- `extractStream(options?): { readable: ReadableStream<TarObject>, writable: WritableStream<ArrayBufferView> }`

| Option | Default | What it does |
|---|---|---|
| `decompress` | `true` | Decompresses gzip input. `extract` only. |
| `ignoreZeros` | `false` | Reads past zero blocks instead of stopping at the end-of-archive marker, so archives joined with `cat` extract in full. |
| `skipInvalidHeaders` | `false` | Skips a block whose header checksum does not match, and looks for the next valid header, as GNU tar does. When false, a bad checksum causes an error. |
| `maxMetadataSize` | 1 MiB | Limits the metadata the extractor holds in memory, in bytes: the pax entries and GNU long names for one object, its sparse map, and the global pax records. |
| `maxObjects` | no limit | Limits the number of objects. |
| `maxTotalSize` | no limit | Limits the size of the input, in bytes. |

Each limit causes an error when exceeded.

### TarObject
```ts
class TarObject {
  readonly header: TarObjectHeader;
  readonly body?: ReadableStream<Uint8Array>; // Undefined when the object has no data, such as a directory or an empty file.
  text(): Promise<string | null>; // Reads the body as UTF-8. Null when there is no body.
  discard(): Promise<void>; // Skips the body.
}
```

The header holds these fields:

| Field | Type | Notes |
|---|---|---|
| `name`, `linkName` | `string` | Full paths. Long names from pax and GNU entries are already applied. |
| `type` | `string` | Compare it to the constants below. |
| `size` | `number` | The size of the data. For a sparse file, the expanded size, which can be far larger than the archive. |
| `mode` | `number` | Permission and mode bits, such as `0o644`. |
| `userId`, `groupId`, `userName`, `groupName` | `number`, `string` | The owner. |
| `modifiedTime`, `accessTime?`, `changeTime?` | `number` | Seconds since the Unix epoch. They can be negative, and pax archives can give a fraction. |
| `deviceMajorNumber`, `deviceMinorNumber` | `number` | For device files. |
| `attrs` | `Record<string, string>` | Pax records that do not map to a header field, such as `comment`. `git archive` puts the commit ID there. |
| `xattrs` | `Record<string, Uint8Array>` | Extended attributes, from `SCHILY.xattr.*` and `LIBARCHIVE.xattr.*` records. |
| `checksum`, `magicBytes`, `version`, `prefix` | | Raw header details. |

Names are UTF-8. A name with bytes that are not valid UTF-8, as old archives can have, decodes as Latin-1, one character per byte, so no byte is lost.

Compare `header.type` to the exported constants to find the object type:
```ts
import {
  TAR_OBJECT_TYPE_BLOCK_SPECIAL,
  TAR_OBJECT_TYPE_CHAR_SPECIAL,
  TAR_OBJECT_TYPE_CONTIGUOUS,
  TAR_OBJECT_TYPE_DIRECTORY,
  TAR_OBJECT_TYPE_FIFO,
  TAR_OBJECT_TYPE_FILE,
  TAR_OBJECT_TYPE_HARD_LINK,
  TAR_OBJECT_TYPE_SYM_LINK,
} from 'streaming-tarball';
```

Links, device files, directories, and FIFOs have no body. A V7 archive marks a directory with a trailing slash on a file entry, and the extractor reports it as a directory.

GNU tar writes a few more types, which are also exported:
- `TAR_OBJECT_TYPE_GNU_DUMP_DIR` (`D`): a directory in an incremental backup. Its body lists the directory's contents.
- `TAR_OBJECT_TYPE_GNU_MULTI_VOLUME` (`M`): the part of a file that continues from the previous volume of a multi-volume archive. The extractor can't join volumes, so it reports each part as it is.
- `TAR_OBJECT_TYPE_GNU_VOLUME_HEADER` (`V`): a volume label, held in the name.
- `TAR_OBJECT_TYPE_GNU_SPARSE` (`S`): a sparse file. You never see this type, because the extractor expands the file and reports it as a regular file.

The metadata types (`TAR_OBJECT_TYPE_PAX_GLOBAL`, `TAR_OBJECT_TYPE_PAX_NEXT`, `TAR_OBJECT_TYPE_SOLARIS_EXTENDED`, `TAR_OBJECT_TYPE_GNU_NEXT_NAME`, `TAR_OBJECT_TYPE_GNU_NEXT_LINK_NAME`) are also exported.
The extractor applies these entries to the objects they describe, so they never appear in the stream.
