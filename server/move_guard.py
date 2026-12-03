"""Linux metadata preservation and leased cleanup for cross-mount moves.

Descriptors 3 and 4 pin the source and its copy. Cleanup also inherits the
private holding directory and the destination parent as descriptors 5 and 6.
"""
import ctypes
import fcntl
import json
import os
import signal
import stat
import sys
from contextlib import ExitStack


def attributes(path, follow=True):
    return {key: os.getxattr(path, key, follow_symlinks=follow)
            for key in os.listxattr(path, follow_symlinks=follow)}


def preserve(job):
    original, copy = os.fstat(3), os.fstat(4)
    src, dst = "/proc/self/fd/3", "/proc/self/fd/4"
    if stat.S_ISLNK(original.st_mode):
        # Never change a symlink by looking up its public destination name again.
        # Only times can be set through an O_PATH symlink descriptor on Linux.
        first = os.path.join("/proc/self/fd/5", job["source"])
        second = os.path.join("/proc/self/fd/6", job["destination"])
        if (not os.path.samestat(original, os.lstat(first)) or not os.path.samestat(copy, os.lstat(second))
                or (original.st_uid, original.st_gid) != (copy.st_uid, copy.st_gid)
                or attributes(first, False) != attributes(second, False)):
            raise ValueError("Frost cannot preserve this symbolic link's metadata.")
        class Timespec(ctypes.Structure):
            _fields_ = [("seconds", ctypes.c_long), ("nanoseconds", ctypes.c_long)]
        times = (Timespec * 2)(*(Timespec(*divmod(int(value), 10**9)) for value in job["times"]))
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.utimensat(4, b"", times, 0x1000 | 0x100):  # AT_EMPTY_PATH | AT_SYMLINK_NOFOLLOW
            code = ctypes.get_errno()
            raise OSError(code, os.strerror(code))
    else:
        if (original.st_uid, original.st_gid) != (copy.st_uid, copy.st_gid):
            os.chown(dst, original.st_uid, original.st_gid)
        os.chmod(dst, stat.S_IMODE(original.st_mode))
        source_attrs, dest_attrs = attributes(src), attributes(dst)
        for key in dest_attrs.keys() - source_attrs.keys():
            os.removexattr(dst, key)
        for key, value in source_attrs.items():
            if dest_attrs.get(key) != value:
                os.setxattr(dst, key, value)
        if attributes(dst) != source_attrs:
            raise ValueError("The destination did not preserve the source's extended attributes.")
        os.utime(dst, ns=tuple(map(int, job["times"])))
    saved = os.fstat(4)
    if (saved.st_mode, saved.st_uid, saved.st_gid, saved.st_mtime_ns) != (
            original.st_mode, original.st_uid, original.st_gid, original.st_mtime_ns):
        raise ValueError("The destination cannot preserve the source permissions, ownership or modification time.")


def compare_metadata(job):
    before, after = os.fstat(3), os.fstat(4)
    if (before.st_mode, before.st_uid, before.st_gid) != (after.st_mode, after.st_uid, after.st_gid):
        raise ValueError("Source permissions or ownership changed before cleanup.")
    if stat.S_ISLNK(before.st_mode):
        first = os.path.join("/proc/self/fd/5", job["source"])
        second = os.path.join("/proc/self/fd/6", job["destination"])
        if not os.path.samestat(before, os.lstat(first)) or not os.path.samestat(after, os.lstat(second)):
            raise ValueError("A verified symbolic link changed before cleanup.")
        equal = attributes(first, False) == attributes(second, False)
    else:
        equal = attributes("/proc/self/fd/3") == attributes("/proc/self/fd/4")
    if not equal:
        raise ValueError("Source or destination attributes changed before cleanup.")


def unlink_verified(job):
    signal.signal(signal.SIGIO, signal.SIG_IGN)
    with ExitStack() as stack:
        # Existing writers make lease acquisition fail. Hold both leases through
        # unlink so a writer cannot invalidate the last completed verification.
        leases = []
        for fd, version in ((3, job["version"]), (4, job["outputVersion"])):
            held = os.open(f"/proc/self/fd/{fd}", os.O_RDONLY | os.O_NONBLOCK)
            stack.callback(os.close, held)
            try:
                fcntl.fcntl(held, fcntl.F_SETLEASE, fcntl.F_RDLCK)
            except OSError as error:
                raise ValueError("Frost could not exclude writers during source cleanup. Close any writers and inspect both copies.") from error
            if os.fstat(held).st_ctime_ns != int(version):
                raise ValueError("A verified file changed before source cleanup.")
            leases.append(held)
        compare_metadata(job)
        for held, parent, key in ((3, 5, "source"), (4, 6, "destination")):
            if not os.path.samestat(os.fstat(held), os.stat(job[key], dir_fd=parent, follow_symlinks=False)):
                raise ValueError("A verified filename changed before source cleanup.")
        if (os.readlink("/proc/self/fd/4") != job["destinationPath"]
                or os.fstat(3).st_ctime_ns != int(job["version"])
                or os.fstat(4).st_ctime_ns != int(job["outputVersion"])):
            raise ValueError("The verified source or destination changed during cleanup.")
        if any(fcntl.fcntl(held, fcntl.F_GETLEASE) != fcntl.F_RDLCK for held in leases):
            raise ValueError("A writer requested the file during source cleanup.")
        os.unlink(job["source"], dir_fd=5)


if __name__ == "__main__":
    try:
        request = json.load(sys.stdin)
        if request["action"] == "metadata":
            preserve(request)
        elif request["action"] == "compare":
            compare_metadata(request)
        elif request["action"] == "unlink":
            unlink_verified(request)
        else:
            raise ValueError("Unknown move operation.")
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
