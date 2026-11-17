"""Frost's Linux archive worker. All writes use exclusive creation in the selected folder."""

import errno
import gzip
import itertools
import json
import os
import re
import resource
import select
import stat
import sys
import tarfile
import time
import zipfile
from contextlib import contextmanager


MAX_ENTRIES = 10_000
MAX_BYTES = 8 * 1024**3
MAX_METADATA = 16 * 1024**2
CHUNK = 256 * 1024
DIR = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW
DOS_SPECIAL = 0x08 | 0x40 | 0x400  # Volume label, device, or reparse point.
UNSAFE_TYPE = "Archives may contain only regular files and folders. Links and special files are not supported."


class Canceled(Exception):
    pass


class Progress:
    def __init__(self, enabled, controlled=False):
        self.enabled = enabled
        self.controlled = controlled
        self.writers = set()
        self.preserve = set()
        self.processed = 0
        self.total = None
        self.destination = None
        self.last = 0
        self.phase = "preparing"

    def checkpoint(self):
        if not self.controlled:
            return
        paused = False
        if not select.select([3], [], [], 0)[0]:
            return
        snapshots = {}
        try:
            while True:
                commands = os.read(3, 256)
                if not commands or b"C" in commands:
                    raise Canceled("Canceled")
                paused = commands[-1:] == b"P"
                if paused:
                    for stream in self.writers:
                        stream.flush()
                        snapshots.setdefault(stream.fileno(), os.fstat(stream.fileno()))
                    print('{"control":"paused"}', file=sys.stderr, flush=True)
                if not select.select([3], [], [], None if paused else 0)[0]:
                    break
        finally:
            for fd, before in snapshots.items():
                now = os.fstat(fd)
                if (before.st_ctime_ns, before.st_size) != (now.st_ctime_ns, now.st_size):
                    self.preserve.add((before.st_dev, before.st_ino))
            if self.preserve:
                raise ValueError("The output changed while the operation was paused.")

    def emit(self, force=False):
        now = time.monotonic()
        if self.enabled and (force or now - self.last >= 0.25):
            self.last = now
            print(json.dumps({"processedBytes": self.processed, "totalBytes": self.total,
                              "phase": self.phase, "destination": self.destination}),
                  file=sys.stderr, flush=True)

    def advance(self, count):
        self.processed += count
        if self.total is not None and self.processed > self.total:
            self.total = None  # The source changed after its size was read.
        self.emit()


progress = Progress(False)


@contextmanager
def descriptor(name, flags, parent=None):
    fd = os.open(name, flags, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def enter_parent(path):
    # Node resolved and authorized this canonical path. A renamed ancestor
    # must not redirect the worker through a symlink between check and use.
    os.chdir("/")
    for part in path.split("/"):
        if part:
            with descriptor(part, DIR) as fd:
                os.fchdir(fd)


def member_path(name, directory):
    if len(os.fsencode(name)) > 4095:
        raise ValueError("An archive path exceeds the 4 KiB limit.")
    parts = tuple(part for part in name.split("/") if part and part != ".")
    if (not name or name.startswith("/") or "\\" in name or "\0" in name
            or ".." in parts or any(re.match(r"^[A-Za-z]:", part) for part in parts)
            or (not parts and not directory)):
        raise ValueError(f"Unsafe archive path: {name!r}.")
    if len(parts) > 128:
        raise ValueError("An archive path exceeds 128 levels.")
    return parts


class NewItems:
    """Track exclusive creates, including implicit directories, for rollback."""

    def __init__(self):
        self.created = {}

    def mkdir(self, parts, parent):
        os.mkdir(parts[-1], 0o700, dir_fd=parent)
        created = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISDIR(created.st_mode):
            raise ValueError("The output folder changed during extraction.")
        self.created[parts] = created

    def file(self, parts, parent, buffered=True):
        fd = os.open(parts[-1], os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=parent)
        self.created[parts] = os.fstat(fd)
        return self.writer(parts, fd, buffered)

    @contextmanager
    def writer(self, parts, fd, buffered):
        with os.fdopen(fd, "wb", buffering=-1 if buffered else 0) as stream:
            progress.writers.add(stream)
            try:
                yield stream
            finally:
                progress.writers.discard(stream)
                try:
                    stream.flush()
                finally:
                    self.created[parts] = os.fstat(fd)

    @contextmanager
    def directory(self, parts, create=False):
        fd = os.open(".", DIR)
        try:
            for index, name in enumerate(parts):
                key = parts[:index + 1]
                if key not in self.created:
                    if not create:
                        raise ValueError("The output folder changed during extraction.")
                    # Include directories implied by paths in the output limit.
                    if len(self.created) > MAX_ENTRIES:
                        raise ValueError("Extraction exceeds the 10,000-item limit.")
                    self.mkdir(key, fd)
                child = os.open(name, DIR, dir_fd=fd)
                os.close(fd)
                fd = child
                if not os.path.samestat(self.created[key], os.fstat(fd)):
                    raise ValueError("The output folder changed during extraction.")
            yield fd
        finally:
            os.close(fd)

    def rollback(self):
        # Never recursively delete a visible destination. Another process can
        # add or replace entries even while Frost holds its mutation queue.
        complete = True
        for parts, original in reversed(self.created.items()):
            try:
                with self.directory(parts[:-1]) as parent:
                    current = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False)
                    if (original.st_dev, original.st_ino) in progress.preserve:
                        complete = False
                        continue
                    if not os.path.samestat(original, current):
                        continue
                    if stat.S_ISDIR(original.st_mode):
                        os.rmdir(parts[-1], dir_fd=parent)
                    elif (current.st_ctime_ns, current.st_size) == (original.st_ctime_ns, original.st_size):
                        os.unlink(parts[-1], dir_fd=parent)
                    else:
                        complete = False
            except FileNotFoundError:
                pass
            except (OSError, ValueError):
                complete = False
        return complete


def copy_bytes(source, destination, size):
    """Bound each read and verify the stream against its declared length."""
    remaining = size
    while remaining:
        progress.checkpoint()
        block = source.read(min(remaining, CHUNK))
        if not block:
            raise ValueError("A file ended before its declared size.")
        written = 0
        while written < len(block):
            count = destination.write(block[written:])
            if not count:
                raise ValueError("The output stopped accepting data.")
            written += count
            progress.advance(count)
        remaining -= len(block)
    if source.read(1):
        raise ValueError("A file exceeds its declared size.")


def regular_input(fd):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink > 1:
        raise ValueError(UNSAFE_TYPE)
    # Reopen the inspected inode for reading, without a second path lookup.
    return open(f"/proc/self/fd/{fd}", "rb")


def compression_size(names):
    """Inspect through the same no-follow descriptors used by compression."""
    entries = 0

    def measure(name, parent=None):
        nonlocal entries
        progress.checkpoint()
        entries += 1
        if entries > MAX_ENTRIES:
            raise ValueError("Compression exceeds the 10,000-entry limit.")
        with descriptor(name, os.O_PATH | os.O_NOFOLLOW, parent) as fd:
            info = os.fstat(fd)
            if stat.S_ISDIR(info.st_mode):
                with descriptor(".", os.O_RDONLY | os.O_DIRECTORY, fd) as children:
                    with os.scandir(children) as items:
                        return sum(measure(item.name, children) for item in items)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink > 1:
                raise ValueError(UNSAFE_TYPE)
            return info.st_size

    return sum(measure(name) for name in names)


def compress(archive, parent, name, prefix=""):
    progress.checkpoint()
    path = prefix + name
    if len(archive.filelist) >= MAX_ENTRIES:
        raise ValueError("Compression exceeds the 10,000-entry limit.")
    with descriptor(name, os.O_PATH | os.O_NOFOLLOW, parent) as fd:
        directory = stat.S_ISDIR(os.fstat(fd).st_mode)
        member_path(path, directory)
        if directory:
            entry = zipfile.ZipInfo.from_file(f"/proc/self/fd/{fd}", path, strict_timestamps=False)
            archive.writestr(entry, b"")
            with descriptor(".", os.O_RDONLY | os.O_DIRECTORY, fd) as children:
                with os.scandir(children) as entries:
                    for child in entries:
                        compress(archive, children, child.name, path + "/")
        else:
            with regular_input(fd) as source:
                entry = zipfile.ZipInfo.from_file(f"/proc/self/fd/{fd}", path, strict_timestamps=False)
                entry.compress_type = zipfile.ZIP_DEFLATED
                with archive.open(entry, "w") as destination:
                    copy_bytes(source, destination, entry.file_size)


class Extraction:
    def __init__(self, output, root):
        self.output = output
        self.root = root
        self.entries = 0
        self.bytes = 0

    def member(self, name, directory, size, open_source):
        progress.checkpoint()
        self.entries += 1
        if self.entries > MAX_ENTRIES:
            raise ValueError("Extraction exceeds the 10,000-entry limit.")
        if size < 0 or (directory and size != 0):
            raise ValueError("An archive entry has an invalid size.")
        self.bytes += size
        if self.bytes > MAX_BYTES:
            raise ValueError("Extraction exceeds the 8 GiB limit.")
        parts = (self.root,) + member_path(name, directory)
        with self.output.directory(parts if directory else parts[:-1], create=True) as parent:
            if not directory:
                if len(self.output.created) > MAX_ENTRIES:
                    raise ValueError("Extraction exceeds the 10,000-item limit.")
                # Count completed filesystem writes, including short writes on
                # failure, rather than bytes waiting in a Python output buffer.
                with open_source() as source, self.output.file(parts, parent, buffered=False) as destination:
                    copy_bytes(source, destination, size)


def extract_zip(source, extraction):
    # ZipFile eagerly loads its central directory. Bound that allocation using
    # the same ZIP64-aware end record that the standard library will read.
    end = zipfile._EndRecData(source)
    if not end:
        raise ValueError("This file is not a valid ZIP archive.")
    if end[zipfile._ECD_ENTRIES_TOTAL] > MAX_ENTRIES:
        raise ValueError("Extraction exceeds the 10,000-entry limit.")
    if end[zipfile._ECD_SIZE] > MAX_METADATA:
        raise ValueError("The ZIP directory exceeds the 16 MiB metadata limit.")
    with zipfile.ZipFile(source) as archive:
        if len(archive.infolist()) > MAX_ENTRIES:
            raise ValueError("Extraction exceeds the 10,000-entry limit.")
        total = sum(item.file_size for item in archive.infolist())
        if 0 <= total <= MAX_BYTES:
            progress.total = total
            progress.emit(force=True)
        for item in archive.infolist():
            kind = stat.S_IFMT(item.external_attr >> 16)
            if kind not in (0, stat.S_IFREG, stat.S_IFDIR) or item.external_attr & DOS_SPECIAL:
                raise ValueError(UNSAFE_TYPE)
            directory = item.is_dir() or kind == stat.S_IFDIR or bool(item.external_attr & 0x10)
            member_path(item.orig_filename, directory)  # ZipInfo can truncate at NUL.
            if item.flag_bits & 1:
                raise ValueError("Password-protected ZIP files are not supported.")
            if item.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                raise ValueError("This ZIP compression method is not supported.")
            extraction.member(item.filename, directory, item.file_size, lambda: archive.open(item))


class TarStream:
    """Cap TAR metadata reads and inflated headers/padding as well as file data."""

    def __init__(self, source, extraction):
        self.source = source
        self.extraction = extraction
        self.end_block = False

    def tell(self):
        return self.source.tell()

    def seekable(self):
        return False

    def read(self, size):
        progress.checkpoint()
        if size < 0 or size > MAX_METADATA:
            raise ValueError("The TAR metadata exceeds the 16 MiB limit.")
        data = self.source.read(size)
        if self.tell() - self.extraction.bytes > MAX_METADATA:
            raise ValueError("The TAR metadata exceeds the 16 MiB limit.")
        self.end_block = size == tarfile.BLOCKSIZE and data == bytes(tarfile.BLOCKSIZE)
        return data

    def seek(self, offset):
        # We consume every regular member sequentially. Only the padding
        # between members needs to be skipped by tarfile.
        skip = offset - self.tell()
        if not 0 <= skip <= tarfile.BLOCKSIZE:
            raise ValueError("The TAR archive has an invalid member offset.")
        if skip:
            self.read(skip)
        return self.tell()


def extract_tar(source, extraction):
    with gzip.GzipFile(fileobj=source, mode="rb") as inflated:
        stream = TarStream(inflated, extraction)
        with tarfile.open(fileobj=stream, mode="r:") as archive:
            for item in archive:
                if item.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE) or item.sparse is not None:
                    raise ValueError(UNSAFE_TYPE)
                extraction.member(item.name, item.isdir(), item.size, lambda: archive.extractfile(item))
        if not stream.end_block:
            raise ValueError("The TAR archive has a damaged or missing end header.")
        # Consume padding to verify gzip's trailer and CRC, including for
        # archives whose last file ends well before the last compressed block.
        while block := stream.read(CHUNK):
            if block.strip(b"\0"):
                raise ValueError("Unexpected data at the end of the TAR archive.")


def run(job):
    global progress
    progress = Progress(job.get("progress", False), job.get("controlled", False))
    progress.emit(force=True)
    enter_parent(job["parent"])
    output = NewItems()
    extracting = job["operation"] == "extract"
    extension = "" if extracting else ".zip"
    try:
        if not extracting and progress.enabled:
            progress.total = compression_size(job["names"])
        for index in itertools.count(1):
            progress.checkpoint()
            suffix = ("" if index == 1 else f" ({index})") + extension
            stem = job["stem"].encode()[:255 - len(suffix)].decode(errors="ignore")
            name = stem + suffix
            if name == job.get("reserved"):
                continue
            try:
                if extracting:
                    output.mkdir((name,), None)
                else:
                    target = output.file((name,), None)
                break
            except FileExistsError:
                continue

        progress.destination = os.path.join(job["parent"], name)
        progress.phase = "running"
        progress.emit(force=True)

        if extracting:
            archive_name = job["names"][0]
            with descriptor(archive_name, os.O_PATH | os.O_NOFOLLOW) as fd, regular_input(fd) as source:
                extract = extract_zip if archive_name.lower().endswith(".zip") else extract_tar
                extract(source, Extraction(output, name))
        else:
            with target as destination, zipfile.ZipFile(destination, "w") as archive:
                for source_name in job["names"]:
                    compress(archive, None, source_name)
        progress.checkpoint()
        progress.emit(force=True)
        return name
    except BaseException as error:
        if not output.rollback():
            raise ValueError(f"{error} Some partial output could not be removed.") from error
        progress.emit(force=True)
        raise


if __name__ == "__main__":
    try:
        # Keep malformed parser metadata inside this worker's memory budget.
        soft, hard = resource.getrlimit(resource.RLIMIT_AS)
        limit = min(value for value in (soft, hard, 256 * 1024**2) if value != resource.RLIM_INFINITY)
        resource.setrlimit(resource.RLIMIT_AS, (limit, hard))
        result = {"name": run(json.load(sys.stdin))}
    except Canceled:
        result = {"canceled": True}
    except MemoryError:
        result = {"error": "The archive exceeds the memory limit for archive metadata."}
    except PermissionError:
        result = {"error": "Permission denied while reading the selection or writing the archive output.", "status": 403}
    except FileExistsError as error:
        result = {"error": f"An item named {error.filename!r} already exists in the extraction folder."}
    except OSError as error:
        if error.errno == errno.EROFS:
            result = {"error": "The destination is on a read-only filesystem.", "status": 403}
        elif error.errno == errno.ENOSPC:
            result = {"error": "There is not enough space in the destination folder."}
        else:
            result = {"error": str(error)}
    except Exception as error:
        result = {"error": str(error) or "The archive is damaged or incomplete."}
    print(json.dumps(result))
