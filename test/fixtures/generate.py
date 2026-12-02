#!/usr/bin/env python3
"""Builds test/fixtures/archives.ts.

It archives one tree of tricky entries with every tar writer on this machine, in every format each one supports.
The expected entries come from Python's tarfile, which reads each archive independently of the code under test.
The archives are gzipped and base64-encoded, so the tests also run inside workerd, which has no file system access.

Run it on macOS with bsdtar, pax, git, go, perl, and ruby installed: python3 test/fixtures/generate.py
"""

import base64
import gzip
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
OUTPUT = os.path.join(HERE, 'archives.ts')

OWNER = {'uid': 1000, 'gid': 1000, 'uname': 'user', 'gname': 'group'}
OLD_TIME = -315619200  # 1960-01-01, which needs a negative time.

LONG_DIR = 'a-directory-with-a-fairly-long-name/another-directory-with-a-fairly-long-name'
LONG = LONG_DIR + '/a-file-whose-name-pushes-the-path-past-one-hundred-bytes.txt'
DEEP_DIRS = ['v' * 60, 'v' * 60 + '/' + 'w' * 60, 'v' * 60 + '/' + 'w' * 60 + '/' + 'x' * 60]
VERY_LONG = DEEP_DIRS[-1] + '/' + 'y' * 60 + '-a-name-past-two-hundred-fifty-five-bytes.txt'
SPARSE_SIZE = 1_048_576

# Paths in archive order. A hard link comes after its target, so writers that detect hard links store the second one as a link.
ENTRIES = [
    'dir', 'dir/empty-dir',
    'a-directory-with-a-fairly-long-name', LONG_DIR, LONG,
    *DEEP_DIRS, VERY_LONG,
    'café.txt', '文件.txt', 'empty.txt', 'three-thousand.txt', 'binary.bin',
    'link.txt', 'long-link',
    'hard-a.txt', 'hard-b.txt',
    'fifo', 'old.txt', 'sparse.bin', 'xattr.txt',
]

# Entries that formats without long names or negative times can't hold.
NEEDS_LONG_NAMES = {VERY_LONG, 'long-link'}
NEEDS_NEGATIVE_TIME = {'old.txt'}
USTAR = [path for path in ENTRIES if path not in NEEDS_LONG_NAMES | NEEDS_NEGATIVE_TIME]
V7 = [path for path in USTAR if path != 'fifo' and len(path) < 100]


def build_tree(root):
    for path in ['dir/empty-dir', LONG_DIR, DEEP_DIRS[-1]]:
        os.makedirs(os.path.join(root, path))
    files = {
        LONG: b'hello from a long path\n',
        VERY_LONG: b'hello from a very long path\n',
        'café.txt': 'unicode\n'.encode(),
        '文件.txt': '文件\n'.encode(),
        'empty.txt': b'',
        'three-thousand.txt': b'x' * 3000,
        'binary.bin': bytes(range(256)) * 16,
        'hard-a.txt': b'hard link target\n',
        'old.txt': b'from 1960\n',
        'xattr.txt': b'has an extended attribute\n',
    }
    for path, data in files.items():
        with open(os.path.join(root, path), 'wb') as file:
            file.write(data)
    os.link(os.path.join(root, 'hard-a.txt'), os.path.join(root, 'hard-b.txt'))
    os.symlink('empty.txt', os.path.join(root, 'link.txt'))
    os.symlink('z' * 150, os.path.join(root, 'long-link'))
    os.mkfifo(os.path.join(root, 'fifo'))
    os.utime(os.path.join(root, 'old.txt'), (OLD_TIME, OLD_TIME))
    subprocess.run(['xattr', '-w', 'user.test', 'extended value', os.path.join(root, 'xattr.txt')], check=True)
    # Seeking past the end leaves holes, so the file is sparse on APFS.
    with open(os.path.join(root, 'sparse.bin'), 'wb') as file:
        file.write(b'S' * 4096)
        file.seek(600_000)
        file.write(b'T' * 4096)
        file.truncate(SPARSE_SIZE)


def run(args, cwd, stdin=None, env=None):
    result = subprocess.run(args, cwd=cwd, input=stdin, capture_output=True, env={**os.environ, **(env or {})}, timeout=120)
    if result.returncode != 0:
        raise RuntimeError(f'{args[0]} failed: {result.stderr.decode(errors="replace")}')
    return result.stdout


def bsdtar(root, fmt, paths):
    listing = '\n'.join(paths).encode() + b'\n'
    return run(['bsdtar', '--format', fmt, '--no-mac-metadata', '-n',
                '--uid', '1000', '--gid', '1000', '--uname', 'user', '--gname', 'group',
                '-cf', '-', '-T', '-'], root, listing, {'COPYFILE_DISABLE': '1'})


def bsd_pax(root, fmt, paths):
    # macOS pax opens a FIFO to read it, which blocks forever.
    paths = [path for path in paths if path != 'fifo']
    listing = '\n'.join(paths).encode() + b'\n'
    return run(['pax', '-w', '-d', '-x', fmt], root, listing, {'COPYFILE_DISABLE': '1'})


def python_tar(root, fmt, paths):
    def owner(info):
        info.uid, info.gid, info.uname, info.gname = OWNER['uid'], OWNER['gid'], OWNER['uname'], OWNER['gname']
        return info

    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode='w', format=fmt) as archive:
        for path in paths:
            archive.add(os.path.join(root, path), arcname=path, recursive=False, filter=owner)
    return out.getvalue()


def python_special(fmt):
    """Entries that only a program can make: a huge uid, a name that is not UTF-8, device files, and a contiguous file."""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode='w', format=fmt, encoding='utf-8', errors='surrogateescape') as archive:
        def add(name, data=None, **fields):
            info = tarfile.TarInfo(name)
            info.mtime = 1_700_000_000
            for key, value in fields.items():
                setattr(info, key, value)
            info.size = len(data) if data is not None else 0
            archive.addfile(info, io.BytesIO(data) if data is not None else None)

        add('big-uid.txt', b'big uid\n', uid=3_000_000, gid=4_000_000, uname='u' * 31, gname='g' * 31)
        add(b'latin-\xe9.txt'.decode('utf-8', 'surrogateescape'), b'latin-1 name\n')
        add('char-device', type=tarfile.CHRTYPE, devmajor=4, devminor=64)
        add('block-device', type=tarfile.BLKTYPE, devmajor=8, devminor=1)
        add('contiguous.bin', b'contiguous\n', type=tarfile.CONTTYPE)
        add('old-again.txt', b'old\n', mtime=OLD_TIME)
    return out.getvalue()


GO_PROGRAM = r'''
package main

import (
	"archive/tar"
	"io"
	"os"
	"path/filepath"
	"time"
)

func main() {
	format := map[string]tar.Format{"ustar": tar.FormatUSTAR, "pax": tar.FormatPAX, "gnu": tar.FormatGNU}[os.Args[1]]
	root := os.Args[2]
	w := tar.NewWriter(os.Stdout)
	for _, path := range os.Args[3:] {
		full := filepath.Join(root, path)
		info, err := os.Lstat(full)
		check(err)
		link := ""
		if info.Mode()&os.ModeSymlink != 0 {
			link, err = os.Readlink(full)
			check(err)
		}
		hdr, err := tar.FileInfoHeader(info, link)
		check(err)
		hdr.Name = path
		if info.IsDir() {
			hdr.Name += "/"
		}
		hdr.Uid, hdr.Gid, hdr.Uname, hdr.Gname = 1000, 1000, "user", "group"
		hdr.Format = format
		if format == tar.FormatUSTAR {
			hdr.ModTime = hdr.ModTime.Truncate(time.Second)
			hdr.AccessTime, hdr.ChangeTime = time.Time{}, time.Time{}
		} else {
			hdr.AccessTime, hdr.ChangeTime = hdr.ModTime, hdr.ModTime
		}
		if format == tar.FormatPAX && path == "xattr.txt" {
			hdr.PAXRecords = map[string]string{"SCHILY.xattr.user.test": "extended value"}
		}
		check(w.WriteHeader(hdr))
		if hdr.Typeflag == tar.TypeReg {
			file, err := os.Open(full)
			check(err)
			_, err = io.Copy(w, file)
			check(err)
			file.Close()
		}
	}
	check(w.Close())
}

func check(err error) {
	if err != nil {
		panic(err)
	}
}
'''


def go_tar(root, fmt, paths, work):
    program = os.path.join(work, 'gotar.go')
    with open(program, 'w') as file:
        file.write(GO_PROGRAM)
    return run(['go', 'run', program, fmt, root, *paths], work)


PERL_PROGRAM = r'''
use strict;
use Archive::Tar;
my $tar = Archive::Tar->new;
for my $file ($tar->add_files(@ARGV)) {
    $file->uid(1000); $file->gid(1000); $file->uname('user'); $file->gname('group');
}
binmode STDOUT;
print $tar->write;
'''


def perl_tar(root, paths):
    return run(['perl', '-e', PERL_PROGRAM, *paths], root)


RUBY_PROGRAM = r'''
require 'rubygems/package'
io = StringIO.new(''.b)
Gem::Package::TarWriter.new(io) do |tar|
  ARGV.each do |path|
    stat = File.lstat(path)
    if stat.directory?
      tar.mkdir(path, stat.mode & 0o7777)
    elsif stat.symlink?
      tar.add_symlink(path, File.readlink(path), stat.mode & 0o7777)
    else
      tar.add_file_simple(path, stat.mode & 0o7777, stat.size) { |f| f.write(File.binread(path)) }
    end
  end
end
$stdout.binmode
$stdout.write(io.string)
'''


def ruby_tar(root, paths):
    return run(['ruby', '-e', RUBY_PROGRAM, *paths], root)


GIT_FILES = [LONG, VERY_LONG, 'café.txt', '文件.txt', 'empty.txt', 'three-thousand.txt', 'binary.bin', 'link.txt']


def git_archive(root, work):
    repo = os.path.join(work, 'repo')
    os.makedirs(repo)
    for path in GIT_FILES:
        target = os.path.join(repo, path)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        source = os.path.join(root, path)
        if os.path.islink(source):
            os.symlink(os.readlink(source), target)
        else:
            shutil.copyfile(source, target)
    env = {
        'GIT_AUTHOR_NAME': 'test', 'GIT_AUTHOR_EMAIL': 'test@example.com', 'GIT_AUTHOR_DATE': '2024-01-01T00:00:00Z',
        'GIT_COMMITTER_NAME': 'test', 'GIT_COMMITTER_EMAIL': 'test@example.com', 'GIT_COMMITTER_DATE': '2024-01-01T00:00:00Z',
        'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_CONFIG_NOSYSTEM': '1',
    }
    run(['git', 'init', '-q', '-b', 'main'], repo, env=env)
    run(['git', 'add', '-A'], repo, env=env)
    run(['git', 'commit', '-q', '-m', 'fixture'], repo, env=env)
    return run(['git', 'archive', '--format=tar', '--prefix=repo/', 'HEAD'], repo, env=env)


# Hand-built archives, for formats that no writer on this machine produces. They follow the GNU tar manual:
# https://www.gnu.org/software/tar/manual/html_node/Standard.html and .../Sparse-Formats.html

def put(block, offset, length, value):
    block[offset:offset + length] = value[:length].ljust(length, b'\0')


def octal(block, offset, length, value):
    put(block, offset, length, b'%0*o\0' % (length - 1, value))


def raw_header(name, size, kind=b'0', gnu=False, fill=None):
    block = bytearray(512)
    put(block, 0, 100, name.encode())
    octal(block, 100, 8, 0o644)
    octal(block, 108, 8, OWNER['uid'])
    octal(block, 116, 8, OWNER['gid'])
    octal(block, 124, 12, size)
    octal(block, 136, 12, 1_700_000_000)
    block[156:157] = kind
    block[257:265] = b'ustar  \0' if gnu else b'ustar\x0000'
    put(block, 265, 32, OWNER['uname'].encode())
    put(block, 297, 32, OWNER['gname'].encode())
    if fill:
        fill(block)
    block[148:156] = b' ' * 8
    block[148:156] = b'%06o\0 ' % sum(block)
    return bytes(block)


def padded(data):
    return data + bytes(-len(data) % 512)


def pax_entry(records):
    body = b''
    for key, value in records:
        rest = b' %s=%s\n' % (key.encode(), value.encode())
        length = len(rest) + 1
        while len(str(length)) + len(rest) != length:
            length = len(str(length)) + len(rest)
        body += str(length).encode() + rest
    return raw_header('PaxHeader', len(body), b'x') + padded(body)


def regular(name, data):
    return raw_header(name, len(data), b'0') + padded(data)


END = bytes(1024)
SEGMENTS = [(0, 1000), (20_000, 512), (30_000, 3000), (50_000, 10), (60_000, 700), (90_000, 100)]
REAL_SIZE = 100_000  # The file ends in a hole.
AFTER = regular('after.txt', b'the entry after the sparse file\n')


def sparse_data():
    return b''.join(bytes((index * 7 + offset) % 251 for index in range(length)) for offset, length in SEGMENTS)


def sparse_slots(segments):
    return b''.join(b'%011o\0%011o\0' % segment for segment in segments)


def old_gnu_sparse():
    """Type S, with 4 segments in the header and the rest in an extension block."""
    data = sparse_data()

    def fill(block):
        put(block, 386, 96, sparse_slots(SEGMENTS[:4]))
        block[482] = 1
        octal(block, 483, 12, REAL_SIZE)

    extension = bytearray(512)
    put(extension, 0, 504, sparse_slots(SEGMENTS[4:]))

    def all_hole(block):
        put(block, 386, 24, sparse_slots([(5000, 0)]))
        octal(block, 483, 12, 5000)

    return (raw_header('old-sparse.bin', len(data), b'S', True, fill) + bytes(extension) + padded(data)
            + raw_header('all-hole.bin', 0, b'S', True, all_hole) + AFTER + END)


def pax_sparse_00():
    records = [('GNU.sparse.size', str(REAL_SIZE)), ('GNU.sparse.numblocks', str(len(SEGMENTS)))]
    for offset, length in SEGMENTS:
        records += [('GNU.sparse.offset', str(offset)), ('GNU.sparse.numbytes', str(length))]
    data = sparse_data()
    return pax_entry(records) + raw_header('sparse-0.0.bin', len(data)) + padded(data) + AFTER + END


def pax_sparse_01():
    records = [('GNU.sparse.size', str(REAL_SIZE)), ('GNU.sparse.numblocks', str(len(SEGMENTS))),
               ('GNU.sparse.name', 'real-name-0.1.bin'),
               ('GNU.sparse.map', ','.join(f'{offset},{length}' for offset, length in SEGMENTS))]
    data = sparse_data()
    return pax_entry(records) + raw_header('GNUSparseFile.0/real-name-0.1.bin', len(data)) + padded(data) + AFTER + END


def pax_sparse_10():
    records = [('GNU.sparse.major', '1'), ('GNU.sparse.minor', '0'),
               ('GNU.sparse.name', 'real-name-1.0.bin'), ('GNU.sparse.realsize', str(REAL_SIZE))]
    sparse_map = padded(('\n'.join(str(n) for n in [len(SEGMENTS), *[v for s in SEGMENTS for v in s]]) + '\n').encode())
    stored = sparse_map + sparse_data()
    return pax_entry(records) + raw_header('GNUSparseFile.0/real-name-1.0.bin', len(stored)) + padded(stored) + AFTER + END


def gnu_special_types():
    """A volume label, an incremental dump directory, and a multi-volume continuation."""
    dump = b'Yfile.txt\0Nsubdir\0\0'
    rest = b'the rest of a file from the previous volume\n'

    def continuation(block):
        octal(block, 369, 12, 1000)  # The offset of this part in the whole file.

    return (raw_header('Volume label', 0, b'V', True) + raw_header('dumpdir/', len(dump), b'D', True) + padded(dump)
            + raw_header('continued.bin', len(rest), b'M', True, continuation) + padded(rest) + AFTER + END)


SYNTHETIC = [
    ('synthetic', 'old-gnu-sparse', old_gnu_sparse),
    ('synthetic', 'pax-sparse-0.0', pax_sparse_00),
    ('synthetic', 'pax-sparse-0.1', pax_sparse_01),
    ('synthetic', 'pax-sparse-1.0', pax_sparse_10),
    ('synthetic', 'gnu-special-types', gnu_special_types),
]


def anonymize(data):
    """Replaces the owner names in ustar and GNU headers, for writers that can't set them, and fixes each checksum."""
    data = bytearray(data)
    offset = 0
    while offset + 512 <= len(data):
        block = data[offset:offset + 512]
        if block == bytes(512):
            offset += 512
            continue
        if block[257:262] == b'ustar':
            data[offset + 265:offset + 297] = b'user'.ljust(32, b'\0')
            data[offset + 297:offset + 329] = b'group'.ljust(32, b'\0')
            data[offset + 148:offset + 156] = b' ' * 8
            checksum = sum(data[offset:offset + 512])
            data[offset + 148:offset + 156] = b'%06o\0 ' % checksum
        size = tarfile.nti(bytes(block[124:136]))
        offset += 512 + (size + 511) // 512 * 512
    return bytes(data)


def decode_name(text):
    """Matches the extractor: UTF-8 when valid, otherwise one character per byte."""
    raw = text.encode('utf-8', 'surrogateescape')
    try:
        return raw.decode('utf-8')
    except UnicodeDecodeError:
        return raw.decode('latin-1')


HEADER_KEYS = {'path', 'linkpath', 'size', 'uid', 'gid', 'uname', 'gname', 'mtime', 'atime', 'ctime'}


def xattrs_of(pax):
    result = {}
    for key, value in pax.items():
        if key.startswith('LIBARCHIVE.xattr.'):
            name = urllib.parse.unquote(key[len('LIBARCHIVE.xattr.'):])
            result[name] = base64.b64decode(value + '=' * (-len(value) % 4))
    for key, value in pax.items():
        if key.startswith('SCHILY.xattr.'):
            result.setdefault(key[len('SCHILY.xattr.'):], value.encode('utf-8', 'surrogateescape'))
    return {name: base64.b64encode(value).decode() for name, value in sorted(result.items())}


def header_name(data, member):
    """Returns the name Python should report, working around a Python bug.

    Python's tarfile joins bytes 345 to 500 onto the name as a ustar prefix even in GNU headers,
    where those bytes hold the access and change times (tarfile.py, TarInfo.frombuf). GNU tar ignores them there.
    """
    offset = member.offset
    took_long_name = False
    # Walk past GNU long name and long link entries to the real header.
    while data[offset + 156:offset + 157] in (b'L', b'K'):
        took_long_name = took_long_name or data[offset + 156:offset + 157] == b'L'
        size = tarfile.nti(data[offset + 124:offset + 136])
        offset += 512 + (size + 511) // 512 * 512
    block = data[offset:offset + 512]
    if took_long_name or block[257:265] != b'ustar  \0' or not block[345:500].strip(b'\0'):
        return member.name
    name = tarfile.nts(block[0:100], 'utf-8', 'surrogateescape')
    return name.rstrip('/') if member.isdir() else name


def oracle(data, ignore_zeros=False):
    """Reads an archive with Python's tarfile, and describes each member the way the tests compare them."""
    entries = []
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:', ignore_zeros=ignore_zeros) as archive:
        for member in archive:
            kind = member.type.decode()
            # Python reads types it does not know, such as GNU D, M, and V, as files with data.
            regular = member.isreg() or member.type not in tarfile.SUPPORTED_TYPES
            entry = {
                'name': decode_name(header_name(data, member)),
                'type': '0' if kind in ('\0', 'S') else kind,
                'linkName': decode_name(member.linkname),
                'mode': member.mode,
                'userId': member.uid,
                'groupId': member.gid,
                'userName': decode_name(member.uname),
                'groupName': decode_name(member.gname),
                'modifiedTime': member.mtime,
            }
            if member.ischr() or member.isblk():
                entry['deviceMajorNumber'] = member.devmajor
                entry['deviceMinorNumber'] = member.devminor
            if regular:
                body = archive.extractfile(member).read()
                entry['size'] = len(body)
                entry['sha256'] = hashlib.sha256(body).hexdigest()
            attrs = {key: decode_name(value) for key, value in member.pax_headers.items()
                     if key not in HEADER_KEYS and not key.startswith('GNU.sparse.') and value != ''}
            if attrs:
                entry['attrs'] = attrs
            xattrs = xattrs_of(member.pax_headers)
            if xattrs:
                entry['xattrs'] = xattrs
            entries.append(entry)
    return entries


def main():
    work = tempfile.mkdtemp()
    try:
        root = os.path.join(work, 'tree')
        os.makedirs(root)
        build_tree(root)
        archives = [
            ('bsdtar', 'pax', bsdtar(root, 'pax', ENTRIES)),
            ('bsdtar', 'paxr', bsdtar(root, 'paxr', ENTRIES)),
            ('bsdtar', 'gnutar', bsdtar(root, 'gnutar', ENTRIES)),
            ('bsdtar', 'ustar', bsdtar(root, 'ustar', USTAR)),
            ('bsdtar', 'v7tar', bsdtar(root, 'v7tar', V7)),
            ('pax', 'ustar', bsd_pax(root, 'ustar', USTAR)),
            ('pax', 'tar', bsd_pax(root, 'tar', V7)),
            ('python', 'ustar', python_tar(root, tarfile.USTAR_FORMAT, USTAR)),
            ('python', 'gnu', python_tar(root, tarfile.GNU_FORMAT, ENTRIES)),
            ('python', 'pax', python_tar(root, tarfile.PAX_FORMAT, ENTRIES)),
            ('python-special', 'gnu', python_special(tarfile.GNU_FORMAT)),
            ('python-special', 'pax', python_special(tarfile.PAX_FORMAT)),
            # Go's ustar writer accepts ASCII names only.
            ('go', 'ustar', go_tar(root, 'ustar', [path for path in USTAR if path.isascii()], work)),
            ('go', 'gnu', go_tar(root, 'gnu', ENTRIES, work)),
            ('go', 'pax', go_tar(root, 'pax', ENTRIES, work)),
            # Archive::Tar opens a FIFO to read it, which blocks forever.
            ('perl', 'ustar', perl_tar(root, [path for path in ENTRIES if path not in NEEDS_NEGATIVE_TIME | {'fifo'}])),
            ('ruby', 'ustar', ruby_tar(root, [path for path in USTAR if path not in ('fifo', 'hard-b.txt')])),
            ('git', 'pax', git_archive(root, work)),
            *[(tool, fmt, build()) for tool, fmt, build in SYNTHETIC],
        ]
        fixtures = []
        for tool, fmt, data in archives:
            # The hand-built archives already use the fixed owner.
            data = data if tool == 'synthetic' else anonymize(data)
            fixtures.append({'id': f'{tool}-{fmt}', 'archive': data, 'entries': oracle(data)})
        # Two archives joined end to end, as `cat a.tar b.tar` makes. Reading past the first end marker needs ignoreZeros.
        joined = anonymize(bsdtar(root, 'pax', ['café.txt', 'binary.bin'])) + anonymize(bsdtar(root, 'ustar', ['three-thousand.txt']))
        fixtures.append({'id': 'bsdtar-concatenated', 'ignoreZeros': True, 'archive': joined, 'entries': oracle(joined, ignore_zeros=True)})

        for fixture in fixtures:
            data = fixture['archive']
            if b'/Users/' in data or os.environ.get('USER', '\0').encode() in data:
                raise RuntimeError(f'{fixture["id"]} holds a local path or user name.')
            fixture['archive'] = base64.b64encode(gzip.compress(data, mtime=0)).decode()
            print(f'{fixture["id"]}: {len(fixture["entries"])} entries, {len(data)} bytes', file=sys.stderr)

        with open(OUTPUT, 'w') as file:
            file.write('// Generated by generate.py. Do not edit.\n')
            file.write("import type { Fixture } from './types.js';\n\n")
            file.write('export const fixtures: Fixture[] = ')
            json.dump(fixtures, file, ensure_ascii=False, indent=1)
            file.write(';\n')
    finally:
        shutil.rmtree(work)


if __name__ == '__main__':
    main()
