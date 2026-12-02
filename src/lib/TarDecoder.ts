import TarObject, {
  TAR_OBJECT_TYPE_FILE,
  TAR_OBJECT_TYPE_GNU_NEXT_LINK_NAME,
  TAR_OBJECT_TYPE_GNU_NEXT_NAME,
  TAR_OBJECT_TYPE_PAX_GLOBAL,
  TAR_OBJECT_TYPE_PAX_NEXT,
  TAR_OBJECT_TYPE_SOLARIS_EXTENDED,
  TarObjectHeader,
} from '../TarObject.js';
import PushStream from './PushStream.js';
import { Entry, resolveEntry } from './entry.js';
import { BLOCK_SIZE, hasValidChecksum, isZeroBlock, parseHeader } from './header.js';
import { PAX_KEY_LINK_NAME, PAX_KEY_NAME, PaxRecord, parsePaxRecords } from './pax.js';
import SparseExpander, { gnuSparseExtension } from './sparse.js';

export type TarDecoderOptions = {
  /**
   * The most metadata the decoder holds in memory at once, in bytes: the pax entries and GNU long names for one object, its sparse map, and the global pax records.
   * Defaults to 1 MiB.
   */
  maxMetadataSize?: number,
  /** Reads past zero blocks instead of stopping at the end-of-archive marker, so concatenated archives extract in full. Defaults to false. */
  ignoreZeros?: boolean,
  /** Skips a block whose header checksum does not match, and looks for the next valid header, as GNU tar does. Defaults to false, which errors. */
  skipInvalidHeaders?: boolean,
  /** The most objects allowed. Defaults to no limit. */
  maxObjects?: number,
  /** The largest input allowed in total, in bytes. Defaults to no limit. */
  maxTotalSize?: number,
};

enum State {
  Header,
  SparseExtension,
  Data,
  Padding,
  End,
}

const METADATA_TYPES = new Set<string>([
  TAR_OBJECT_TYPE_PAX_GLOBAL,
  TAR_OBJECT_TYPE_PAX_NEXT,
  TAR_OBJECT_TYPE_SOLARIS_EXTENDED,
  TAR_OBJECT_TYPE_GNU_NEXT_NAME,
  TAR_OBJECT_TYPE_GNU_NEXT_LINK_NAME,
]);

/** Receives the stored data of an object and writes it to the object's body. */
type BodySink = {
  write(data: Uint8Array): Promise<void>,
  finish(): Promise<void>,
};

function plainSink(body: PushStream<Uint8Array>): BodySink {
  return {
    // A cancelled body discards its data, and extraction carries on with the next object.
    write: async (data) => { await body.push(data); },
    finish: async () => {},
  };
}

function toUint8Array(view: ArrayBufferView): Uint8Array {
  return view instanceof Uint8Array ? view : new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Turns tar bytes into a stream of objects, each with its own body stream.
 *
 * The objects stream and each body stream wait only on their own reader.
 * A reader of a body never waits on a reader of the objects stream, which is what prevents deadlock in chained pipelines.
 * Every failure reaches the open body as well as the objects stream, so no reader is left waiting.
 */
export default class TarDecoder {
  readonly objects: PushStream<TarObject>;

  protected readonly options: Required<TarDecoderOptions>;

  protected state = State.Header;

  protected block = new Uint8Array(BLOCK_SIZE);

  protected blockFill = 0;

  protected sawZeroBlock = false;

  protected totalSize = 0;

  protected numObjects = 0;

  protected dataLeft = 0;

  protected paddingLeft = 0;

  protected body: PushStream<Uint8Array> | null = null;

  protected sink: BodySink | null = null;

  /** The type of the metadata entry being read, or null while reading an object's body. */
  protected metadataType: string | null = null;

  protected metadata: Uint8Array[] = [];

  protected globalRecords = new Map<string, Uint8Array>();

  /** Records for the next object only, in order. GNU long names join them as `path` and `linkpath` records. */
  protected nextRecords: PaxRecord[] = [];

  /** The bytes of metadata held for the next object, across every metadata entry since the last object. */
  protected nextMetadataSize = 0;

  /** The bytes held in global pax records. */
  protected globalMetadataSize = 0;

  /** An old GNU sparse header whose map continues in extension blocks. */
  protected pendingSparse: Entry | null = null;

  protected writableController: WritableStreamDefaultController | null = null;

  constructor(options: TarDecoderOptions = {}) {
    this.options = {
      maxMetadataSize: options.maxMetadataSize ?? 1_048_576,
      ignoreZeros: options.ignoreZeros ?? false,
      skipInvalidHeaders: options.skipInvalidHeaders ?? false,
      maxObjects: options.maxObjects ?? Infinity,
      maxTotalSize: options.maxTotalSize ?? Infinity,
    };
    this.objects = new PushStream((reason) => this.handleReaderCancel(reason));
  }

  /**
   * Builds the writable side. Its backpressure follows whichever stream the decoder is feeding.
   */
  createWritable(): WritableStream<ArrayBufferView> {
    return new WritableStream<ArrayBufferView>({
      start: (controller) => this.attach(controller),
      write: (chunk) => this.guard(() => this.write(chunk)),
      close: () => this.guard(() => this.close()),
      abort: (reason) => this.fail(reason),
    });
  }

  protected attach(controller: WritableStreamDefaultController) {
    this.writableController = controller;
  }

  protected async write(chunk: ArrayBufferView) {
    const bytes = toUint8Array(chunk);
    this.totalSize += bytes.length;
    if (this.totalSize > this.options.maxTotalSize) {
      throw new Error(`Total size is greater than the specified max size of ${this.options.maxTotalSize} bytes.`);
    }
    let offset = 0;
    while (offset < bytes.length) {
      offset = await this.consume(bytes, offset);
    }
  }

  protected close() {
    if (this.state === State.Data || this.state === State.SparseExtension || this.blockFill > 0 || this.nextRecords.length > 0) {
      throw new Error('Malformed tar archive: the input ended in the middle of an entry.');
    }
    this.objects.close();
  }

  protected async guard(action: () => void | Promise<void>) {
    try {
      await action();
    } catch (err) {
      this.fail(err);
      throw err;
    }
  }

  /**
   * Errors the objects stream and the open body, so every reader sees the failure.
   *
   * The open body errors first, and the objects stream errors one task later.
   * workerd leaves a rejection unhandled when a pipe's source errors while the sink is still writing.
   * The delay lets a sink that reads the body fail first, so the pipe stops cleanly.
   */
  protected fail(reason: unknown) {
    if (!this.body?.isOpen) {
      this.objects.error(reason);
      return;
    }
    this.body.error(reason);
    setTimeout(() => this.objects.error(reason), 0);
  }

  /**
   * Stops reading input once nobody can receive more of it.
   *
   * If a body is still being read, the decoder finishes that body and stops when the next object would start.
   */
  protected handleReaderCancel(reason: unknown) {
    if (this.objects.isCancelled && !this.body?.isOpen) {
      this.writableController?.error(reason);
    }
  }

  /**
   * Consumes bytes from `offset` for the current state, and returns the offset of the first unconsumed byte.
   */
  protected async consume(bytes: Uint8Array, offset: number): Promise<number> {
    switch (this.state) {
      case State.Header:
      case State.SparseExtension:
        return this.consumeBlock(bytes, offset);
      case State.Data:
        return this.consumeData(bytes, offset);
      case State.Padding:
        return this.consumePadding(bytes, offset);
      default:
        // Anything after the end-of-archive marker is ignored.
        return bytes.length;
    }
  }

  protected async consumeBlock(bytes: Uint8Array, offset: number): Promise<number> {
    const length = Math.min(BLOCK_SIZE - this.blockFill, bytes.length - offset);
    this.block.set(bytes.subarray(offset, offset + length), this.blockFill);
    this.blockFill += length;
    if (this.blockFill === BLOCK_SIZE) {
      // The parsed header keeps views of this block, so the next header gets a new one.
      const { block } = this;
      this.block = new Uint8Array(BLOCK_SIZE);
      this.blockFill = 0;
      await (this.state === State.SparseExtension ? this.handleSparseExtension(block) : this.handleBlock(block));
    }
    return offset + length;
  }

  protected async consumeData(bytes: Uint8Array, offset: number): Promise<number> {
    const length = Math.min(this.dataLeft, bytes.length - offset);
    const data = bytes.subarray(offset, offset + length);
    this.dataLeft -= length;
    if (this.metadataType) {
      this.metadata.push(data.slice());
    } else {
      await this.sink?.write(data);
    }
    if (this.dataLeft === 0) {
      await this.finishData();
    }
    return offset + length;
  }

  protected consumePadding(bytes: Uint8Array, offset: number): number {
    const length = Math.min(this.paddingLeft, bytes.length - offset);
    this.paddingLeft -= length;
    if (this.paddingLeft === 0) {
      this.state = State.Header;
    }
    return offset + length;
  }

  protected async handleBlock(block: Uint8Array) {
    if (isZeroBlock(block)) {
      this.handleZeroBlock();
      return;
    }
    this.sawZeroBlock = false;
    if (!hasValidChecksum(block)) {
      this.handleInvalidHeader();
      return;
    }
    const header = parseHeader(block);
    if (METADATA_TYPES.has(header.type)) {
      await this.startMetadata(header);
    } else {
      await this.startObject(header, block);
    }
  }

  protected handleInvalidHeader() {
    if (!this.options.skipInvalidHeaders) {
      throw new Error('Malformed tar archive: a header checksum does not match.');
    }
  }

  /**
   * Two zero blocks in a row mark the end of the archive, unless the caller asked to read past them.
   */
  protected handleZeroBlock() {
    if (this.sawZeroBlock && !this.options.ignoreZeros) {
      this.state = State.End;
      this.objects.close();
    }
    this.sawZeroBlock = true;
  }

  protected async startMetadata(header: TarObjectHeader) {
    // The limit covers all the metadata the decoder holds at once, so a chain of metadata entries can't grow memory without bound.
    const held = header.type === TAR_OBJECT_TYPE_PAX_GLOBAL ? this.globalMetadataSize : this.nextMetadataSize;
    if (held + header.size > this.options.maxMetadataSize) {
      throw new Error(`Tar metadata entry size is greater than the specified max size of ${this.options.maxMetadataSize} bytes.`);
    }
    this.metadataType = header.type;
    this.metadata = [];
    this.beginData(header.size);
    if (header.size === 0) {
      await this.finishData();
    }
  }

  protected async startObject(header: TarObjectHeader, block: Uint8Array) {
    const entry = resolveEntry(header, block, this.globalRecords, this.nextRecords);
    this.nextRecords = [];
    this.nextMetadataSize = 0;
    if (entry.hasSparseExtension) {
      this.pendingSparse = entry;
      this.state = State.SparseExtension;
      return;
    }
    await this.openObject(entry);
  }

  protected async handleSparseExtension(block: Uint8Array) {
    const entry = this.pendingSparse!;
    const segments = entry.sparse!.segments!;
    const extension = gnuSparseExtension(block);
    segments.push(...extension.segments);
    if (segments.length * 24 > this.options.maxMetadataSize) {
      throw new Error(`Tar sparse map size is greater than the specified max size of ${this.options.maxMetadataSize} bytes.`);
    }
    if (!extension.isExtended) {
      this.pendingSparse = null;
      await this.openObject(entry);
    }
  }

  /**
   * Emits an object. For a sparse file, the header reports the expanded file as a regular file.
   */
  protected async openObject({ header, storedSize, sparse }: Entry) {
    if (++this.numObjects > this.options.maxObjects) {
      throw new Error(`Number of objects is greater than the specified max of ${this.options.maxObjects}.`);
    }
    if (sparse) {
      if (!(sparse.realSize >= 0)) {
        throw new Error('Malformed tar archive: a sparse file has no valid real size.');
      }
      header.type = TAR_OBJECT_TYPE_FILE;
      header.size = sparse.realSize;
    }
    const hasBody = sparse ? sparse.realSize > 0 : storedSize > 0;
    const body = hasBody ? new PushStream<Uint8Array>((reason) => this.handleReaderCancel(reason)) : null;
    const sink = body && (sparse ? new SparseExpander(body, sparse, this.options.maxMetadataSize) : plainSink(body));
    // Register the body before the reader can see the object, so a cancel that follows at once finds it open.
    this.body = body;
    this.sink = sink;
    this.beginData(storedSize);
    if (!await this.objects.push(new TarObject(header, body?.readable))) {
      throw new Error('The objects stream was cancelled.');
    }
    // A sparse file that is all hole has no stored data, but its body still needs its zeros.
    if (storedSize === 0) {
      await this.finishData();
    }
  }

  protected beginData(size: number) {
    // A negative size would move the decoder backward in the input, and parse the same bytes again.
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error('Malformed tar archive: an entry has an invalid size.');
    }
    this.dataLeft = size;
    this.paddingLeft = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE;
    this.state = State.Data;
  }

  protected async finishData() {
    if (this.metadataType) {
      this.applyMetadata(this.metadataType, concatBytes(this.metadata));
      this.metadataType = null;
      this.metadata = [];
    } else {
      await this.sink?.finish();
      this.body?.close();
      this.body = null;
      this.sink = null;
      // Nobody can receive another object, so stop reading the input now.
      this.handleReaderCancel(new Error('The objects stream was cancelled.'));
    }
    this.state = this.paddingLeft > 0 ? State.Padding : State.Header;
  }

  /**
   * Stores the records from a metadata entry. Global pax records apply to every later object, and the rest apply to the next object only.
   */
  protected applyMetadata(type: string, data: Uint8Array) {
    if (type === TAR_OBJECT_TYPE_GNU_NEXT_NAME || type === TAR_OBJECT_TYPE_GNU_NEXT_LINK_NAME) {
      const end = data.indexOf(0);
      this.nextRecords.push([type === TAR_OBJECT_TYPE_GNU_NEXT_NAME ? PAX_KEY_NAME : PAX_KEY_LINK_NAME, end === -1 ? data : data.subarray(0, end)]);
      this.nextMetadataSize += data.length;
      return;
    }
    const records = parsePaxRecords(data);
    if (type === TAR_OBJECT_TYPE_PAX_GLOBAL) {
      records.forEach(([key, value]) => this.globalRecords.set(key, value));
      this.globalMetadataSize = 0;
      this.globalRecords.forEach((value, key) => {
        this.globalMetadataSize += key.length + value.length;
      });
    } else {
      // A loop, because spreading a large list of records into push() can overflow the stack.
      records.forEach((record) => this.nextRecords.push(record));
      this.nextMetadataSize += data.length;
    }
  }
}
