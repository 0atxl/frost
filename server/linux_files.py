"""Descriptor-relative Linux operations for private staging and no-replace publication."""
import ctypes
import errno
import os
from contextlib import contextmanager

DIR = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW


@contextmanager
def descriptor(name, flags, parent=None):
    fd = os.open(name, flags, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def mount_id(fd):
    with open(f"/proc/self/fdinfo/{fd}") as info:
        return next(line.split()[1] for line in info if line.startswith("mnt_id:"))


def mount_record(fd):
    identity = mount_id(fd)
    with open("/proc/self/mountinfo", encoding="utf-8", errors="surrogateescape") as mounts:
        for line in mounts:
            fields, fs = line.rstrip().split(" - ", 1)
            if fields.split()[0] == identity:
                return fields.split(), fs.split()
    raise ValueError("The selected mount disappeared.")


@contextmanager
def private_folder(parent, name, *, nested=False):
    _, filesystem = mount_record(parent)
    kind, _, options = filesystem
    flags = set(options.split(","))
    if ((kind.startswith("fuse") and "allow_other" in flags and "default_permissions" not in flags)
            or (kind in ("cifs", "smb3") and ("noperm" in flags or not flags.intersection(("unix", "posix"))))):
        raise ValueError("Frost cannot establish a private staging directory on this mount.")
    try:
        os.mkdir(name, 0o700, dir_fd=parent)
    except FileExistsError:
        pass
    with descriptor(name, DIR, parent) as fd:
        info = os.fstat(fd)
        unsafe_mode = info.st_mode & (0o022 if nested else 0o077)
        if mount_id(parent) != mount_id(fd) or info.st_uid != os.geteuid() or unsafe_mode:
            raise ValueError(f"Frost needs a private, owner-only directory at {name}.")
        yield fd


def move_exclusive(source_dir, source, destination_dir, destination):
    rename = getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
    if rename is None:
        raise OSError(errno.ENOSYS, "Atomic no-replace rename is unavailable.")
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(source_dir, os.fsencode(source), destination_dir, os.fsencode(destination), 1):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
