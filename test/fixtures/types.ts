/** One object as Python's tarfile reads it. The tests compare the extractor's output to this. */
export type FixtureEntry = {
  name: string,
  type: string,
  linkName: string,
  mode: number,
  userId: number,
  groupId: number,
  userName: string,
  groupName: string,
  modifiedTime: number,
  deviceMajorNumber?: number,
  deviceMinorNumber?: number,
  /** Set for regular files only. */
  size?: number,
  /** The SHA-256 of the body, in hex. Set for regular files only. */
  sha256?: string,
  attrs?: Record<string, string>,
  /** Values in base64. */
  xattrs?: Record<string, string>,
};

export type Fixture = {
  /** The writer and the format, such as `bsdtar-pax`. */
  id: string,
  /** The archive, gzipped and base64-encoded. */
  archive: string,
  ignoreZeros?: boolean,
  entries: FixtureEntry[],
};
