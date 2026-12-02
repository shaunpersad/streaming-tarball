import TarObject, { TarObjectHeader } from './TarObject.js';
import extract, { ExtractOptions } from './extract.js';
import extractStream, { ExtractStream, ExtractStreamOptions } from './extractStream.js';

export {
  TAR_OBJECT_TYPE_BLOCK_SPECIAL,
  TAR_OBJECT_TYPE_CHAR_SPECIAL,
  TAR_OBJECT_TYPE_CONTIGUOUS,
  TAR_OBJECT_TYPE_DIRECTORY,
  TAR_OBJECT_TYPE_FIFO,
  TAR_OBJECT_TYPE_FILE,
  TAR_OBJECT_TYPE_GNU_DUMP_DIR,
  TAR_OBJECT_TYPE_GNU_MULTI_VOLUME,
  TAR_OBJECT_TYPE_GNU_NEXT_LINK_NAME,
  TAR_OBJECT_TYPE_GNU_NEXT_NAME,
  TAR_OBJECT_TYPE_GNU_SPARSE,
  TAR_OBJECT_TYPE_GNU_VOLUME_HEADER,
  TAR_OBJECT_TYPE_HARD_LINK,
  TAR_OBJECT_TYPE_PAX_GLOBAL,
  TAR_OBJECT_TYPE_PAX_NEXT,
  TAR_OBJECT_TYPE_SOLARIS_EXTENDED,
  TAR_OBJECT_TYPE_SYM_LINK,
} from './TarObject.js';

export type {
  ExtractOptions,
  ExtractStream,
  ExtractStreamOptions,
  TarObject,
  TarObjectHeader,
};

export {
  extract,
  extractStream,
};
