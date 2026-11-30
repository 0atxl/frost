"""Conditional saves for local UTF-8 files. All renames use pinned directories."""
import codecs
import ctypes
import errno
import fcntl
import hashlib
import os
import re
import signal
import stat
import tempfile
from collections import Counter
from contextlib import ExitStack


RENAME_EXCHANGE = 2
UNSAFE_REPLACEMENT = "Frost cannot safely replace this file here. Choose Download draft to save a separate copy."


def snapshot(fd, limit):
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_size > limit:
        raise ValueError("Choose a regular UTF-8 text file of 1 MiB or smaller.")
    with os.fdopen(os.dup(fd), "rb") as stream:
        stream.seek(0)
        data = stream.read(limit + 1)
    after = os.fstat(fd)
    if len(data) != before.st_size or before.st_ctime_ns != after.st_ctime_ns:
        raise ValueError("The file changed while Frost was reading it. Try again.")
    if b"\0" in data:
        raise ValueError("This file contains binary data.")
    try:
        text = data.decode("utf-8-sig", errors="strict")
    except UnicodeDecodeError as error:
        raise ValueError("This editor supports UTF-8 text. The file uses another encoding.") from error
    identity = f"{before.st_dev}:{before.st_ino}:{before.st_mtime_ns}:{before.st_mode}:"
    version = hashlib.sha256(identity.encode() + data).hexdigest()
    return {"version": version, "text": text.replace("\r\n", "\n").replace("\r", "\n")}, data


def encode_draft(text, data, limit):
    endings = re.findall(rb"\r\n|\r|\n", data)
    default = Counter(endings).most_common(1)[0][0] if endings else b"\n"
    lines = text.replace("\r\n", "\n").replace("\r", "\n").encode("utf-8").split(b"\n")
    encoded = bytearray(codecs.BOM_UTF8 if data.startswith(codecs.BOM_UTF8) else b"")
    for index, line in enumerate(lines):
        if index:
            encoded.extend(endings[index - 1] if index <= len(endings) else default)
        encoded.extend(line)
    if len(encoded) > limit or b"\0" in encoded:
        raise ValueError("Save UTF-8 text of 1 MiB or smaller.")
    return encoded


def exchange(stage, directory, name):
    rename = getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
    if rename is None:
        raise ValueError(UNSAFE_REPLACEMENT)
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(stage, b"version", directory, os.fsencode(name), RENAME_EXCHANGE):
        code = ctypes.get_errno()
        if code in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP, errno.EXDEV):
            raise ValueError(UNSAFE_REPLACEMENT)
        raise OSError(code, os.strerror(code))


def hold_read_lease(fd):
    # A writer with the old inode open could keep writing after an exchange.
    # The kernel refuses a read lease in that case and signals a break for new writers.
    signal.signal(signal.SIGIO, signal.SIG_IGN)
    try:
        fcntl.fcntl(fd, fcntl.F_SETLEASE, fcntl.F_RDLCK)
    except OSError as error:
        if error.errno == errno.EAGAIN:
            raise ValueError("Another program has this file open for writing. Try again after it closes or download your draft.") from error
        raise ValueError(UNSAFE_REPLACEMENT) from error


def edit_text(job):
    path = job["path"]
    parent, name = os.path.split(path)
    limit = job["limit"]
    with ExitStack() as stack:
        def held(fd):
            stack.callback(os.close, fd)
            return fd

        directory = held(os.open(parent, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY))
        anchor = f"/proc/self/fd/{directory}"

        def check_parent():
            if os.readlink(anchor) != parent:
                raise ValueError("The folder moved. Reopen the file before saving.")

        def open_source():
            check_parent()
            entry = held(os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=directory))
            entry_path = f"/proc/self/fd/{entry}"
            if not stat.S_ISREG(os.fstat(entry).st_mode) or os.readlink(entry_path) != path:
                raise ValueError("Open a regular text file directly to edit it.")
            if not os.access(entry_path, os.W_OK, effective_ids=True):
                raise ValueError("This file is read-only.")
            return held(os.open(entry_path, os.O_RDONLY | os.O_NONBLOCK))

        fd = open_source()
        current, data = snapshot(fd, limit)
        if "text" not in job:
            return current
        if current["version"] != job["version"]:
            return {"saved": False, "current": current}

        encoded = encode_draft(job["text"], data, limit)
        staging = tempfile.mkdtemp(prefix=".frost-edit-", dir=anchor)
        stage = held(os.open(staging, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY))
        new = None
        exchanged = False
        try:
            new = held(os.open("version", os.O_EXCL | os.O_CREAT | os.O_WRONLY, 0o600, dir_fd=stage))
            with os.fdopen(os.dup(new), "wb") as stream:
                stream.write(encoded)
            original = os.fstat(fd)
            created = os.fstat(new)
            if (original.st_uid, original.st_gid) != (created.st_uid, created.st_gid):
                os.fchown(new, original.st_uid, original.st_gid)
            os.fchmod(new, stat.S_IMODE(original.st_mode) & 0o777)
            for attr in os.listxattr(fd):
                if attr.startswith("user.") or attr == "system.posix_acl_access":
                    os.setxattr(new, attr, os.getxattr(fd, attr))
            os.fsync(new)

            hold_read_lease(fd)
            live = open_source()
            latest, _ = snapshot(live, limit)
            if latest["version"] != job["version"]:
                return {"saved": False, "current": latest}
            if fcntl.fcntl(fd, fcntl.F_GETLEASE) != fcntl.F_RDLCK:
                raise ValueError("Another program is writing this file. Try again or download your draft.")
            check_parent()
            exchange(stage, directory, name)
            exchanged = True

            # Both names exist on either side of the exchange. If an external
            # rename won the race, a second exchange could overwrite a third edit.
            try:
                check_parent()
                displaced = os.stat("version", dir_fd=stage, follow_symlinks=False)
                published = os.stat(name, dir_fd=directory, follow_symlinks=False)
                if not os.path.samestat(displaced, original) or not os.path.samestat(published, created):
                    raise ValueError("The file was replaced during the save.")
                previous, _ = snapshot(fd, limit)
                if previous["version"] != job["version"] or fcntl.fcntl(fd, fcntl.F_GETLEASE) != fcntl.F_RDLCK:
                    raise ValueError("Another program edited or opened the earlier file for writing.")
                os.unlink("version", dir_fd=stage)
            except (OSError, ValueError) as error:
                recovery = os.path.join(os.readlink(f"/proc/self/fd/{stage}"), "version")
                raise ValueError(f"{error} Your draft is still open. Inspect the earlier file at {recovery}.") from error

            return {"saved": True}
        finally:
            # Before publication this name holds our draft. After publication it
            # can hold someone else's file, even if the exchange was interrupted.
            try:
                if not exchanged and new is not None and os.path.samestat(
                    os.fstat(new), os.stat("version", dir_fd=stage, follow_symlinks=False)
                ):
                    os.unlink("version", dir_fd=stage)
            except FileNotFoundError:
                pass
            try:
                os.rmdir(staging)
            except OSError as error:
                if error.errno != errno.ENOTEMPTY:
                    raise
