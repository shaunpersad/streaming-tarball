export const TAR_OBJECT_TYPE_FILE = '0' as const;
export const TAR_OBJECT_TYPE_HARD_LINK = '1' as const;
export const TAR_OBJECT_TYPE_SYM_LINK = '2' as const;
export const TAR_OBJECT_TYPE_CHAR_SPECIAL = '3' as const;
export const TAR_OBJECT_TYPE_BLOCK_SPECIAL = '4' as const;
export const TAR_OBJECT_TYPE_DIRECTORY = '5' as const;
export const TAR_OBJECT_TYPE_FIFO = '6' as const;
export const TAR_OBJECT_TYPE_CONTIGUOUS = '7' as const;
export const TAR_OBJECT_TYPE_PAX_GLOBAL = 'g' as const;
export const TAR_OBJECT_TYPE_PAX_NEXT = 'x' as const;
/** The Solaris form of a pax extended header. The extractor treats it like `x`. */
export const TAR_OBJECT_TYPE_SOLARIS_EXTENDED = 'X' as const;
export const TAR_OBJECT_TYPE_GNU_NEXT_LINK_NAME = 'K' as const;
export const TAR_OBJECT_TYPE_GNU_NEXT_NAME = 'L' as const;
/** A GNU sparse file. The extractor expands it and reports it as a regular file. */
export const TAR_OBJECT_TYPE_GNU_SPARSE = 'S' as const;
/** A GNU incremental backup directory. Its body lists the directory's contents. */
export const TAR_OBJECT_TYPE_GNU_DUMP_DIR = 'D' as const;
/** The part of a file that continues from the previous volume of a GNU multi-volume archive. */
export const TAR_OBJECT_TYPE_GNU_MULTI_VOLUME = 'M' as const;
/** A GNU volume label. Its name holds the label. */
export const TAR_OBJECT_TYPE_GNU_VOLUME_HEADER = 'V' as const;

export type TarObjectHeader = {
  name: string,
  /** The permission and mode bits, such as `0o644`. */
  mode: number,
  userId: number,
  groupId: number,
  /** The size of the data, in bytes. For a sparse file, this is the expanded size. */
  size: number,
  /** Seconds since the Unix epoch. It can be negative, and pax archives can give a fraction. */
  modifiedTime: number,
  /** Seconds since the Unix epoch, when the archive records it. */
  accessTime?: number,
  /** Seconds since the Unix epoch, when the archive records it. */
  changeTime?: number,
  checksum: number,
  type: string,
  linkName: string,
  /* UStar */
  magicBytes: string,
  version: string,
  userName: string,
  groupName: string,
  deviceMajorNumber: number,
  deviceMinorNumber: number,
  prefix: string,
  /** Pax records that do not map to a header field, such as `comment`. */
  attrs: Record<string, string>,
  /** Extended attributes, from `SCHILY.xattr.*` and `LIBARCHIVE.xattr.*` pax records. */
  xattrs: Record<string, Uint8Array>,
};

export default class TarObject {
  readonly header: TarObjectHeader;

  /** The entry's data. It is undefined when the entry has no data, such as a directory or an empty file. */
  readonly body?: ReadableStream<Uint8Array>;

  constructor(header: TarObjectHeader, body?: ReadableStream<Uint8Array>) {
    this.header = header;
    this.body = body;
  }

  /**
   * Reads the whole body as UTF-8 text. Resolves to null when there is no body.
   */
  async text(): Promise<string | null> {
    if (!this.body) {
      return null;
    }
    const decoder = new TextDecoder();
    const reader = this.body.getReader();
    let text = '';
    for (let result = await reader.read(); !result.done; result = await reader.read()) {
      text += decoder.decode(result.value, { stream: true });
    }
    return text + decoder.decode();
  }

  /**
   * Skips the body. The extractor discards the rest of its data and moves on to the next object.
   */
  async discard(): Promise<void> {
    await this.body?.cancel();
  }
}
