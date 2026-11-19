"""Publish transfers and unnamed screenshot files without replacing entries."""

import ctypes
import errno
import json
import os
import sys
from contextlib import contextmanager


@contextmanager
def parent(spec):
    path, dev, ino, mount = spec
    fd = os.open(path, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        st = os.fstat(fd)
        with open(f"/proc/self/fdinfo/{fd}") as info:
            mounts = [line.split()[1] for line in info if line.startswith("mnt_id:")]
        if ((st.st_dev, st.st_ino) != (int(dev), int(ino)) or mounts != [mount]
                or os.readlink(f"/proc/self/fd/{fd}") != path):
            raise OSError(errno.ESTALE, "folder changed")
        yield fd
    finally:
        os.close(fd)


rename = getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
if rename is not None:
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
for line in sys.stdin:
    request = json.loads(line)
    try:
        if len(request) == 2:
            dst, new = request
            with parent(dst) as destination_dir:
                # Use linkat with AT_SYMLINK_FOLLOW on the inherited O_TMPFILE.
                os.link("/proc/self/fd/3", new, dst_dir_fd=destination_dir, follow_symlinks=True)
        else:
            src, dst, old, new, dev, ino, version = request
            if rename is None:
                raise OSError(errno.ENOSYS, "no atomic no-replace rename")
            with parent(src) as source_dir, parent(dst) as destination_dir:
                st = os.stat(old, dir_fd=source_dir, follow_symlinks=False)
                if (st.st_dev, st.st_ino, st.st_ctime_ns) != (int(dev), int(ino), int(version)):
                    raise OSError(errno.ESTALE, "source changed")
                if rename(source_dir, os.fsencode(old), destination_dir, os.fsencode(new), 1):
                    code = ctypes.get_errno()
                    raise OSError(code, os.strerror(code))
    except OSError as error:
        print(errno.errorcode.get(error.errno, "EIO"), flush=True)
    else:
        print("OK", flush=True)
