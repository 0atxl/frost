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
import struct
import sys
import tarfile
import tempfile
import uuid
import time
import zipfile
import zlib
from contextlib import contextmanager


# The helper runs in isolated mode. Import only from its installed directory.
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
from linux_files import descriptor, DIR, mount_id, move_exclusive, private_folder

MAX_ENTRIES = 10_000
MAX_BYTES = 8 * 1024**3
MAX_METADATA = 16 * 1024**2
CHUNK = 256 * 1024
DOS_SPECIAL = 0x08 | 0x40 | 0x400  # Volume label, device, or reparse point.
UNSAFE_TYPE = "Archives may contain only regular files and folders. Links and special files are not supported."
PREVIEW_ROWS = 500
PREVIEW_PATH_CHARS = 4096
PREVIEW_OUTPUT_BYTES = 512 * 1024
PREVIEW_ZIP_BYTES = 8 * 1024**2
PREVIEW_TAR_BYTES = 64 * 1024**2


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
def directory_descriptor(path):
    # Keep each lookup anchored so a replaced ancestor cannot redirect a read or write.
    fd = os.open("/", DIR)
    try:
        for part in path.split("/"):
            if part:
                child = os.open(part, DIR, dir_fd=fd)
                os.close(fd)
                fd = child
        yield fd
    finally:
        os.close(fd)


def enter_parent(path):
    with directory_descriptor(path) as fd:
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

    def __init__(self, stage):
        self.stage = stage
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
        fd = os.dup(self.stage)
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
                        complete = False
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


def regular_input(fd, *, preview=False):
    info = os.fstat(fd)
    if preview:
        if not stat.S_ISREG(info.st_mode):
            raise ValueError("Only regular files can be read as archives.")
    elif not stat.S_ISREG(info.st_mode) or info.st_nlink > 1:
        raise ValueError(UNSAFE_TYPE)
    # Reopen the inspected inode for reading, without a second path lookup.
    return open(f"/proc/self/fd/{fd}", "rb")


def version(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def walk_inputs(job, directory, archive=None, expected=None):
    """Use the same bounded, mount-aware traversal for sizing and writing."""
    manifest = {}
    size = 0
    mount = mount_id(directory)

    def visit(parent, name, member):
        nonlocal size
        progress.checkpoint()
        if len(manifest) >= MAX_ENTRIES:
            raise ValueError("Compression exceeds the 10,000-entry limit.")
        with descriptor(name, os.O_PATH | os.O_NOFOLLOW, parent) as fd:
            if mount_id(fd) != mount:
                raise ValueError(f"Compression stopped at a mount boundary: {member}")
            info = os.fstat(fd)
            stamp = version(info)
            if expected is not None and expected.get(member) != stamp:
                raise ValueError(f"The selection changed before compression finished: {member}")
            manifest[member] = stamp
            is_dir = stat.S_ISDIR(info.st_mode)
            member_path(member, is_dir)
            if is_dir:
                if archive is not None:
                    item = zipfile.ZipInfo.from_file(f"/proc/self/fd/{fd}", member, strict_timestamps=False)
                    archive.writestr(item, b"")
                with descriptor(".", os.O_RDONLY | os.O_DIRECTORY, fd) as children, os.scandir(children) as items:
                    for child in items:
                        visit(children, child.name, member + "/" + child.name)
            else:
                with regular_input(fd) as source:
                    size += info.st_size
                    if archive is not None:
                        write_zip_file(archive, source, member)
            if version(os.stat(name, dir_fd=parent, follow_symlinks=False)) != stamp:
                raise ValueError(f"The selection changed during compression: {member}")

    for name in job["names"]:
        visit(directory, name, name)
    if expected is not None and manifest != expected:
        raise ValueError("An item disappeared from the selection during compression.")
    return manifest, size


def numbered_name(stem, index, extension=""):
    suffix = ("" if index == 1 else f" ({index})") + extension
    return stem.encode()[:255 - len(suffix)].decode(errors="ignore") + suffix


def shelf_members(sources):
    folders = {}
    used = set()
    members = {}
    for source in sources:
        parent, name = os.path.split(source)
        if parent not in folders:
            stem = os.path.basename(parent).replace("\\", "_") or "Root"
            stem = re.sub(r"^([A-Za-z]):", r"\1_", stem)
            for index in itertools.count(1):
                label = numbered_name(stem, index)
                if label.casefold() not in used:
                    folders[parent] = label
                    used.add(label.casefold())
                    break
        members[source] = folders[parent] + "/" + name
    return members


@contextmanager
def shelf_input(path, member):
    progress.checkpoint()
    parent, name = os.path.split(path)
    try:
        with directory_descriptor(parent) as folder, descriptor(name or ".", os.O_PATH | os.O_NOFOLLOW, folder) as fd:
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                raise ValueError("This shelf entry is now a folder.")
            member_path(member, False)
            with regular_input(fd) as source:
                before = version(os.fstat(fd))
                yield source
                if (version(os.stat(name, dir_fd=folder, follow_symlinks=False)) != before
                        or os.readlink(f"/proc/self/fd/{folder}") != parent):
                    raise ValueError("The shelf file moved or changed.")
    except FileNotFoundError as error:
        raise ValueError(f"{path}: This shelf file no longer exists.") from error
    except NotADirectoryError as error:
        raise ValueError(f"{path}: A source folder is no longer a directory or is a symbolic link.") from error
    except PermissionError as error:
        raise ValueError(f"{path}: Permission denied.") from error
    except ValueError as error:
        raise ValueError(f"{path}: {error}") from error


def write_zip_file(archive, source, member):
    entry = zipfile.ZipInfo.from_file(f"/proc/self/fd/{source.fileno()}", member, strict_timestamps=False)
    entry.compress_type = zipfile.ZIP_DEFLATED
    with archive.open(entry, "w") as destination:
        copy_bytes(source, destination, entry.file_size)


@contextmanager
def archive_holding(directory, job):
    # Prefer Frost's state directory when it is on the output mount.
    with directory_descriptor(job["dataDir"]) as state:
        if mount_id(state) == mount_id(directory) and os.fstat(state).st_dev == os.fstat(directory).st_dev:
            with private_folder(state, "archive-stage") as stage:
                yield stage
            return
    name = f".frost-zip-{os.geteuid()}"
    while name == job.get("reserved") or name in job.get("names", ()) or os.path.join(job["parent"], name) in job.get("sources", ()):
        name += "-2"
    with private_folder(directory, name) as stage:
        yield stage


@contextmanager
def named_shelf_stage(directory, job):
    with archive_holding(directory, job) as stage:
        fd, temporary = tempfile.mkstemp(prefix="archive-", dir=f"/proc/self/fd/{stage}")
        slot = os.path.basename(temporary)
        published = False

        def publish(name):
            nonlocal published
            if not os.path.samestat(os.fstat(fd), os.stat(slot, dir_fd=stage, follow_symlinks=False)):
                raise ValueError("The staged ZIP changed before publication.")
            move_exclusive(stage, slot, directory, name)
            published = True

        try:
            yield fd, publish
        except BaseException as error:
            if not published:
                try:
                    info = os.fstat(fd)
                    if ((info.st_dev, info.st_ino) in progress.preserve
                            or not os.path.samestat(info, os.stat(slot, dir_fd=stage, follow_symlinks=False))):
                        raise ValueError("The staged ZIP changed.")
                    os.unlink(slot, dir_fd=stage)
                except (ValueError, OSError):
                    recovery = os.path.join(os.readlink(f"/proc/self/fd/{stage}"), slot)
                    raise ValueError(f"{error} Inspect {recovery} for recovery.") from error
            raise
        finally:
            os.close(fd)


@contextmanager
def shelf_stage(directory, job):
    try:
        fd = os.open(".", os.O_TMPFILE | os.O_RDWR, 0o600, dir_fd=directory)
    except OSError as error:
        if error.errno not in (errno.EOPNOTSUPP, errno.EISDIR, errno.EINVAL, errno.ENOSYS):
            raise
        with named_shelf_stage(directory, job) as staged:
            yield staged
        return
    # Closing an unpublished inode discards exactly our own bytes.
    def publish(name):
        os.link(f"/proc/self/fd/{fd}", name, dst_dir_fd=directory, follow_symlinks=True)

    try:
        yield fd, publish
    finally:
        os.close(fd)


def publish_output(job, directory, fd, publish, extension):
    ready = os.fstat(fd)
    outputs_to_skip = set(job.get("sources", ()))
    for index in itertools.count(1):
        progress.checkpoint()
        if os.readlink(f"/proc/self/fd/{directory}") != job["parent"]:
            raise ValueError("The destination folder moved before publication.")
        if version(os.fstat(fd)) != version(ready):
            raise ValueError("The completed output changed before publication.")
        name = numbered_name(job["stem"], index, extension)
        destination = os.path.join(job["parent"], name)
        if name == job.get("reserved") or destination in outputs_to_skip:
            continue
        try:
            publish(name)
        except OSError as error:
            if error.errno in (errno.EEXIST, errno.ENOTEMPTY):
                continue
            raise
        # A public name is never a rollback target, even if this check fails.
        current = os.readlink(f"/proc/self/fd/{fd}")
        try:
            actual = os.path.join(os.readlink(f"/proc/self/fd/{directory}"), name)
            visible = os.stat(name, dir_fd=directory, follow_symlinks=False)
            if actual != destination or not os.path.samestat(ready, visible):
                raise ValueError("The destination changed during publication.")
        except (ValueError, OSError) as error:
            raise ValueError(f"Could not confirm the published output at {destination}. Last descriptor path: {current}.") from error
        progress.destination = destination
        progress.emit(force=True)
        return {"name": name, "version": f"{visible.st_dev}:{visible.st_ino}:{visible.st_ctime_ns}"}


def create_zip(job, directory):
    shelf = job["operation"] == "shelf-zip"
    if shelf:
        members = shelf_members(job["sources"])
        if len(members) > MAX_ENTRIES:
            raise ValueError("Compression exceeds the 10,000-entry limit.")
        progress.total = 0
        expected = {}
        for path, member in members.items():
            with shelf_input(path, member) as source:
                info = os.fstat(source.fileno())
                if job["versions"].get(path) != f"{info.st_dev}:{info.st_ino}:{info.st_ctime_ns}":
                    raise ValueError(f"The shelf file changed: {path}")
                expected[path] = version(info)
                progress.total += info.st_size
    else:
        expected, progress.total = walk_inputs(job, directory)

    progress.checkpoint()
    with shelf_stage(directory, job) as (fd, publish):
        progress.phase = "running"
        progress.emit(force=True)
        with os.fdopen(fd, "wb", closefd=False) as stream:
            progress.writers.add(stream)
            try:
                with zipfile.ZipFile(stream, "w") as archive:
                    if shelf:
                        for path, member in members.items():
                            with shelf_input(path, member) as source:
                                if version(os.fstat(source.fileno())) != expected[path]:
                                    raise ValueError(f"The shelf file changed: {path}")
                                write_zip_file(archive, source, member)
                    else:
                        walk_inputs(job, directory, archive, expected)
            finally:
                progress.writers.discard(stream)
        os.fsync(fd)
        return publish_output(job, directory, fd, publish, ".zip")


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


class PreviewLimit(Exception):
    pass


class ArchiveListing:
    def __init__(self):
        self.members = []
        self.partial = None
        self.output_bytes = 0

    def add(self, name, kind, size):
        if len(self.members) == PREVIEW_ROWS:
            raise PreviewLimit("Quick View shows up to 500 members.")
        shortened = len(name) > PREVIEW_PATH_CHARS
        if shortened:
            name = name[:PREVIEW_PATH_CHARS - 1] + "…"
        member = {"path": name, "kind": kind, "size": size if kind == "file" and 0 <= size < 2**53 else None}
        self.output_bytes += len(json.dumps(member)) + 2  # Include the list separator.
        if self.output_bytes > PREVIEW_OUTPUT_BYTES:
            raise PreviewLimit("The member details exceeded the 512 KiB limit.")
        if shortened:
            self.partial = "Some paths were shortened to 4,096 characters."
        self.members.append(member)


def zip_preview_fields(record, raw_name, extra):
    encoding = "utf-8" if record[zipfile._CD_FLAG_BITS] & 0x800 else "cp437"
    name = raw_name.decode(encoding)
    size = record[zipfile._CD_UNCOMPRESSED_SIZE]
    position = 0
    name_crc = None
    # Read ZIP64 sizes and optional Unicode names without building ZipInfo
    # objects or reading member data.
    while position + 4 <= len(extra):
        field, length = struct.unpack_from("<HH", extra, position)
        position += 4
        if position + length > len(extra):
            raise zipfile.BadZipFile("A ZIP member has damaged extra fields.")
        if field == 1 and size == 0xFFFFFFFF:
            if length < 8:
                raise zipfile.BadZipFile("A ZIP64 member is missing its size.")
            size, = struct.unpack_from("<Q", extra, position)
        if field == 0x7075 and length >= 5 and extra[position] == 1:
            crc, = struct.unpack_from("<I", extra, position + 1)
            if name_crc is None:
                name_crc = zlib.crc32(raw_name)
            if crc == name_crc:
                name = extra[position + 5:position + length].decode("utf-8") or name
        position += length
    return name, size


def preview_zip(source, listing):
    end = zipfile._EndRecData(source)
    if not end:
        raise zipfile.BadZipFile("This file is not a valid ZIP archive.")
    if end[zipfile._ECD_DISK_NUMBER] or end[zipfile._ECD_DISK_START]:
        raise zipfile.BadZipFile("ZIP archives split across disks are unsupported.")
    directory_end = end[zipfile._ECD_LOCATION]
    if end[zipfile._ECD_SIGNATURE] == zipfile.stringEndArchive64:
        # Python versions differ in the location stored in the end record,
        # but both leave the stream just after the fixed ZIP64 end record.
        directory_end = source.tell() - zipfile.sizeEndCentDir64
    directory_start = directory_end - end[zipfile._ECD_SIZE]
    if directory_start < end[zipfile._ECD_OFFSET]:
        raise zipfile.BadZipFile("The ZIP directory offset is invalid.")

    source.seek(directory_start)
    while source.tell() < directory_end:
        if len(listing.members) == PREVIEW_ROWS:
            raise PreviewLimit("Quick View shows up to 500 members.")
        available = directory_end - source.tell()
        header_size = min(available, zipfile.sizeCentralDir)
        if source.tell() + header_size - directory_start > PREVIEW_ZIP_BYTES:
            raise PreviewLimit("The ZIP directory exceeded the 8 MiB reading limit.")
        header = source.read(header_size)
        if len(header) != zipfile.sizeCentralDir or not header.startswith(zipfile.stringCentralDir):
            raise zipfile.BadZipFile("The ZIP directory is damaged or incomplete.")
        record = struct.unpack(zipfile.structCentralDir, header)
        name_len = record[zipfile._CD_FILENAME_LENGTH]
        extra_len = record[zipfile._CD_EXTRA_FIELD_LENGTH]
        comment_len = record[zipfile._CD_COMMENT_LENGTH]
        record_end = source.tell() + name_len + extra_len + comment_len
        if record_end > directory_end:
            raise zipfile.BadZipFile("A ZIP directory entry is incomplete.")
        if record_end - directory_start > PREVIEW_ZIP_BYTES:
            raise PreviewLimit("The ZIP directory exceeded the 8 MiB reading limit.")
        raw_name, extra = source.read(name_len), source.read(extra_len)
        if len(raw_name) != name_len or len(extra) != extra_len:
            raise zipfile.BadZipFile("A ZIP directory entry is incomplete.")
        source.seek(record_end)
        name, size = zip_preview_fields(record, raw_name, extra)
        attributes = record[zipfile._CD_EXTERNAL_FILE_ATTRIBUTES]
        mode = stat.S_IFMT(attributes >> 16)
        if mode == stat.S_IFLNK:
            kind = "link"
        elif name.endswith("/") or mode == stat.S_IFDIR or attributes & 0x10:
            kind = "folder"
        else:
            kind = "file" if mode in (0, stat.S_IFREG) and not attributes & DOS_SPECIAL else "other"
        listing.add(name, kind, size)
    if len(listing.members) != end[zipfile._ECD_ENTRIES_TOTAL]:
        raise zipfile.BadZipFile("The ZIP directory has an invalid member count.")


class PreviewReader:
    def __init__(self, source, limit_message):
        self.source = source
        self.limit_message = limit_message
        self.position = 0

    def read(self, size):
        remaining = PREVIEW_TAR_BYTES - self.position
        if size < 0 or (size and not remaining):
            raise PreviewLimit(self.limit_message)
        data = self.source.read(min(size, remaining))
        self.position += len(data)
        return data


class PreviewTarStream(PreviewReader):
    end_block = False

    def tell(self):
        return self.position

    def read(self, size):
        if size > MAX_METADATA:
            raise PreviewLimit("A TAR metadata record exceeded the 16 MiB reading limit.")
        if size > PREVIEW_TAR_BYTES - self.position:
            raise PreviewLimit(self.limit_message)
        data = super().read(size)
        self.end_block = size == tarfile.BLOCKSIZE and data == bytes(tarfile.BLOCKSIZE)
        return data

    def seek(self, offset):
        # tarfile skips member bodies to get to the next header. Walk forward
        # in bounded chunks so a declared size cannot bypass the byte budget.
        if offset < self.position:
            raise tarfile.ReadError("The TAR archive has an invalid member offset.")
        if offset > PREVIEW_TAR_BYTES:
            raise PreviewLimit(self.limit_message)
        while self.position < offset:
            if not self.read(min(offset - self.position, CHUNK)):
                raise tarfile.ReadError("A TAR member ended before its declared size.")
        return self.position


def preview_tar(source, listing):
    compressed = PreviewReader(source, "The compressed TAR exceeded the 64 MiB reading limit.")
    with gzip.GzipFile(fileobj=compressed, mode="rb") as inflated:
        stream = PreviewTarStream(inflated, "The expanded TAR exceeded the 64 MiB reading limit.")
        with tarfile.open(fileobj=stream, mode="r:") as archive:
            for item in archive:
                if item.isdir():
                    kind = "folder"
                elif item.issym() or item.islnk():
                    kind = "link"
                else:
                    kind = "file" if item.isfile() else "other"
                listing.add(item.name, kind, item.size)
        if not stream.end_block:
            raise tarfile.ReadError("The TAR archive has a damaged or missing end header.")
        # Finish reading zero padding so gzip can check its trailer.
        while block := stream.read(min(CHUNK, max(1, PREVIEW_TAR_BYTES - stream.tell()))):
            if block.strip(b"\0"):
                raise tarfile.ReadError("Unexpected data at the end of the TAR archive.")


def run_preview(job):
    listing = ArchiveListing()
    try:
        enter_parent(job["parent"])
        with descriptor(job["name"], os.O_PATH | os.O_NOFOLLOW) as fd, regular_input(fd, preview=True) as source:
            read = preview_zip if job["zip"] else preview_tar
            read(source, listing)
    except PreviewLimit as error:
        listing.partial = " ".join(filter(None, (listing.partial, str(error))))
    except PermissionError:
        return {"error": "You do not have permission to read this archive.", "status": 403}
    except FileNotFoundError:
        return {"error": "This archive no longer exists.", "status": 404}
    except (OSError, EOFError, ValueError, zipfile.BadZipFile, tarfile.TarError, struct.error, zlib.error, RecursionError) as error:
        return {"error": f"Could not read the archive. {str(error)[:500]}"}
    return {"listing": {"members": listing.members, "partial": listing.partial}}


def run(job):
    global progress
    progress = Progress(job.get("progress", False), job.get("controlled", False))
    progress.emit(force=True)
    enter_parent(job["parent"])
    with descriptor(".", DIR) as directory:
        if job["operation"] != "extract":
            return create_zip(job, directory)
        with archive_holding(directory, job) as stage:
            output = NewItems(stage)
            slot = str(uuid.uuid4())
            output.mkdir((slot,), stage)
            published = False
            try:
                archive_name = job["names"][0]
                progress.phase = "running"
                progress.emit(force=True)
                with descriptor(archive_name, os.O_PATH | os.O_NOFOLLOW, directory) as fd, regular_input(fd) as source:
                    before = version(os.fstat(fd))
                    extract = extract_zip if archive_name.lower().endswith(".zip") else extract_tar
                    extract(source, Extraction(output, slot))
                    if before != version(os.stat(archive_name, dir_fd=directory, follow_symlinks=False)):
                        raise ValueError("The archive changed during extraction.")

                def publish(name):
                    nonlocal published
                    move_exclusive(stage, slot, directory, name)
                    published = True

                with output.directory((slot,)) as root:
                    return publish_output(job, directory, root, publish, "")
            except BaseException as error:
                if not published and not output.rollback():
                    recovery = os.path.join(os.readlink(f"/proc/self/fd/{stage}"), slot)
                    raise ValueError(f"{error} Inspect the partial extraction at {recovery}.") from error
                raise


if __name__ == "__main__":
    try:
        # Keep malformed parser metadata inside this worker's memory budget.
        soft, hard = resource.getrlimit(resource.RLIMIT_AS)
        limit = min(value for value in (soft, hard, 256 * 1024**2) if value != resource.RLIM_INFINITY)
        resource.setrlimit(resource.RLIMIT_AS, (limit, hard))
        job = json.load(sys.stdin)
        result = run_preview(job) if job["operation"] == "preview" else run(job)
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
