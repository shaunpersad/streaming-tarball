import { describe, expect, it } from 'vitest';
import { TAR_OBJECT_TYPE_DIRECTORY, TarObject, extract } from '../src/index.js';
import { fixtures } from './fixtures/archives.js';
import { FixtureEntry } from './fixtures/types.js';
import { gunzipBase64 } from './helpers/collect.js';
import { readAll, toStream } from './helpers/tar.js';

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Describes an object the way the fixture generator describes what Python's tarfile read, using only the fields the fixture sets.
 */
async function describeObject({ header, body }: TarObject, expected: FixtureEntry | undefined): Promise<Partial<FixtureEntry>> {
  const bytes = body ? await readAll(body) : new Uint8Array(0);
  // Python drops the trailing slash from directory names.
  const name = header.type === TAR_OBJECT_TYPE_DIRECTORY ? header.name.replace(/\/+$/, '') : header.name;
  const actual: FixtureEntry = {
    name,
    type: header.type,
    linkName: header.linkName,
    mode: header.mode,
    userId: header.userId,
    groupId: header.groupId,
    userName: header.userName,
    groupName: header.groupName,
    modifiedTime: header.modifiedTime,
    deviceMajorNumber: header.deviceMajorNumber,
    deviceMinorNumber: header.deviceMinorNumber,
    size: bytes.length,
    sha256: await sha256(bytes),
    attrs: header.attrs,
    xattrs: Object.fromEntries(Object.entries(header.xattrs).map(([key, value]) => [key, toBase64(value)])),
  };
  const keys = new Set([...Object.keys(expected ?? {}), 'name', 'type', 'attrs', 'xattrs']);
  return Object.fromEntries([...keys].map((key) => [key, actual[key as keyof FixtureEntry]]));
}

function withDefaults(entry: FixtureEntry): FixtureEntry {
  return { ...entry, attrs: entry.attrs ?? {}, xattrs: entry.xattrs ?? {} };
}

describe('archives from real tar writers, checked against Python tarfile', () => {
  it.each(fixtures.map((fixture) => [fixture.id, fixture] as const))('%s', async (_id, fixture) => {
    const bytes = await gunzipBase64(fixture.archive);
    // An odd chunk size puts chunk edges in the middle of headers and bodies.
    const stream = extract(toStream(bytes, 777), { ignoreZeros: fixture.ignoreZeros });

    const actual: Array<Partial<FixtureEntry>> = [];
    for await (const obj of stream) {
      actual.push(await describeObject(obj, fixture.entries[actual.length]));
    }
    expect(actual).toEqual(fixture.entries.map(withDefaults));
  });
});
