"""JSON bridge to the current Linux desktop. Never accepts a shell command."""
from contextlib import contextmanager
from datetime import datetime
from urllib.parse import quote_from_bytes
import json
import os
import re
import sys
import stat
import uuid
from linux_files import DIR, descriptor, mount_id, mount_record, move_exclusive, private_folder
import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

NOFOLLOW = Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS
TRASH = Gio.File.new_for_uri("trash:///")

def trash_items():
    result = []
    iterator = TRASH.enumerate_children("standard::name,standard::display-name,trash::orig-path,trash::deletion-date", NOFOLLOW, None)
    try:
        while True:
            info = iterator.next_file(None)
            if info is None:
                break
            child = TRASH.get_child(info.get_name())
            original = info.get_attribute_byte_string("trash::orig-path") or ""
            result.append({"id": "system:" + child.get_uri(), "name": info.get_display_name(), "originalPath": original,
                           "trashedAt": info.get_attribute_string("trash::deletion-date") or "", "source": "system"})
    finally:
        iterator.close(None)
    return result

def trash_file(item_id):
    if not item_id.startswith("system:trash:///"):
        raise ValueError("Invalid trash item.")
    file = Gio.File.new_for_uri(item_id[len("system:"):])
    parent = file.get_parent()
    if parent is None or not parent.equal(TRASH):
        raise ValueError("Invalid trash item.")
    return file

def check_trash_mounts(path):
    source = os.fsencode(path)
    with open("/proc/self/mountinfo", "rb") as mounts:
        for line in mounts:
            mount = re.sub(rb"\\([0-7]{3})", lambda match: bytes([int(match[1], 8)]), line.split()[4])
            if mount == source or mount.startswith(source + b"/"):
                raise ValueError("The selection includes a mount point. Select items inside it separately.")


def check_trash_target(data):
    check_trash_mounts(data["path"])
    parent = os.path.dirname(data["path"])
    directory = os.lstat(parent)
    entry = os.lstat(data["path"])
    if (os.path.realpath(parent) != parent
            or [str(directory.st_dev), str(directory.st_ino)] != data["parent"]
            or [str(entry.st_dev), str(entry.st_ino), str(entry.st_ctime_ns)] != data["entry"]):
        raise ValueError("The selected item changed. Refresh or rescan before trying again.")

@contextmanager
def trash_location(parent, source):
    data_home = os.path.realpath(GLib.get_user_data_dir())
    os.makedirs(data_home, mode=0o700, exist_ok=True)
    with descriptor(data_home, DIR) as home:
        if mount_id(home) == mount_id(parent):
            trash_path = os.path.join(data_home, "Trash")
            if os.path.commonpath([source, trash_path]) in (source, trash_path):
                raise ValueError("This selection overlaps the desktop Trash directory.")
            with private_folder(home, "Trash") as trash:
                yield trash, source, trash_path
            return
    fields, _ = mount_record(parent)
    top = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[4])
    uid = str(os.geteuid())
    if os.path.commonpath([source, top]) != top or source == top:
        raise ValueError("Frost could not identify the mount's Trash directory.")
    with descriptor(top, DIR) as root:
        if mount_id(root) != mount_id(parent):
            raise ValueError("The selected mount changed.")
        try:
            shared = os.open(".Trash", DIR, dir_fd=root)
        except (FileNotFoundError, NotADirectoryError, PermissionError):
            shared = None
        if shared is not None:
            try:
                if os.fstat(shared).st_mode & stat.S_ISVTX and mount_id(shared) == mount_id(root):
                    if os.path.commonpath([source, os.path.join(top, ".Trash")]) == os.path.join(top, ".Trash"):
                        raise ValueError("This selection is already in Trash.")
                    with private_folder(shared, uid) as trash:
                        yield trash, os.path.relpath(source, top), os.path.join(top, ".Trash", uid)
                    return
            finally:
                os.close(shared)
        private = ".Trash-" + uid
        if os.path.commonpath([source, os.path.join(top, private)]) == os.path.join(top, private):
            raise ValueError("This selection is already in Trash.")
        with private_folder(root, private) as trash:
            yield trash, os.path.relpath(source, top), os.path.join(top, private)


def trash_selected(data):
    source = data["path"]
    parent_path, name = os.path.split(source)
    check_trash_target(data)
    capability = Gio.File.new_for_path(source).query_info("access::can-trash", NOFOLLOW, None)
    if not capability.get_attribute_boolean("access::can-trash"):
        raise ValueError("The desktop Trash is unavailable for this item.")
    with descriptor(parent_path, DIR) as parent, descriptor(name, os.O_PATH | os.O_NOFOLLOW, parent) as entry:
        selected = os.fstat(entry)
        if [str(selected.st_dev), str(selected.st_ino), str(selected.st_ctime_ns)] != data["entry"]:
            raise ValueError("The selected item changed.")
        def check_parent():
            current = os.fstat(parent)
            if (os.readlink(f"/proc/self/fd/{parent}") != parent_path
                    or [str(current.st_dev), str(current.st_ino)] != data["parent"]):
                raise ValueError("The selected folder changed.")
        check_parent()
        with trash_location(parent, source) as (trash, original, trash_path), private_folder(trash, "info", nested=True) as info, \
                private_folder(trash, "files", nested=True) as files, private_folder(trash, ".frost-stage") as stage:
            def check_trash():
                for folder, expected in ((trash, trash_path), (files, os.path.join(trash_path, "files")),
                                         (info, os.path.join(trash_path, "info"))):
                    if os.readlink(f"/proc/self/fd/{folder}") != expected:
                        raise ValueError("The desktop Trash directory moved.")

            # Reserve the freedesktop Trash metadata before committing its payload.
            token = uuid.uuid4().hex
            stored = os.fsencode(name)[:190].decode("utf-8", "ignore") + "-" + token
            record = stored + ".trashinfo"
            meta = os.open(record, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=info)
            captured = committed = False
            try:
                with os.fdopen(meta, "w", encoding="ascii") as stream:
                    stamp = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
                    stream.write(f"[Trash Info]\nPath={quote_from_bytes(os.fsencode(original))}\nDeletionDate={stamp}\n")
                    stream.flush()
                    os.fsync(stream.fileno())
                check_parent()
                check_trash()
                check_trash_target(data)
                move_exclusive(parent, name, stage, stored)
                captured = True
                if not os.path.samestat(selected, os.stat(stored, dir_fd=stage, follow_symlinks=False)):
                    raise ValueError("The selected name was replaced before it could be moved to Trash.")
                check_parent()
                if stat.S_ISDIR(selected.st_mode):
                    check_trash_mounts(os.path.join(os.readlink(f"/proc/self/fd/{stage}"), stored))
                check_trash()
                move_exclusive(stage, stored, files, stored)
                committed = True
                check_trash()
                if not os.path.samestat(selected, os.stat(stored, dir_fd=files, follow_symlinks=False)):
                    raise ValueError("The published Trash item changed.")
            except BaseException as error:
                if committed:
                    recovery = os.readlink(f"/proc/self/fd/{entry}")
                    raise ValueError(f"{error} The item left its source. Its last known location is {recovery}.") from error
                if captured:
                    try:
                        check_parent()
                        move_exclusive(stage, stored, parent, name)
                    except (ValueError, OSError):
                        recovery = os.path.join(os.readlink(f"/proc/self/fd/{stage}"), stored)
                        raise ValueError(f"{error} Frost kept the captured item at {recovery}.") from error
                os.unlink(record, dir_fd=info)
                raise
    return token


def devices():
    monitor = Gio.VolumeMonitor.get()
    context = GLib.MainContext.default()
    while context.pending():
        context.iteration(False)
    result, seen = [], set()
    def add(name, mount, identity, removable=False):
        root = mount.get_root() if mount else None
        location = root.get_path() if root else None
        # Phone and virtual URI backends are deliberately outside this release.
        if mount and not location:
            return
        if location == "/" or location in seen:
            return
        readonly = False
        if location:
            seen.add(location)
            try:
                readonly = bool(os.statvfs(location).f_flag & os.ST_RDONLY)
            except OSError:
                pass
        result.append({"id": identity, "name": name, "path": location, "readOnly": readonly, "removable": removable})
    for volume in monitor.get_volumes():
        mount = volume.get_mount()
        drive = volume.get_drive()
        root = volume.get_activation_root()
        if root and root.get_uri_scheme() in ("mtp", "afc", "gphoto2"):
            continue
        add(volume.get_name(), mount, volume.get_uuid() or volume.get_name(), bool(drive and drive.is_removable()))
    for mount in monitor.get_mounts():
        add(mount.get_name(), mount, mount.get_uuid() or mount.get_root().get_uri())
    return result

def run(data):
    command = data["command"]
    if command == "edit-text":
        from text_editor import edit_text
        return edit_text(data)
    if command == "devices":
        return devices()
    if command == "list-trash":
        return trash_items()
    if command == "trash":
        return trash_selected(data)
    if command == "restore":
        file = trash_file(data["id"])
        file.move(Gio.File.new_for_path(data["destination"]), Gio.FileCopyFlags.NOFOLLOW_SYMLINKS, None, None, None)
        return True
    if command == "delete-trash":
        # GVfs deletes a top-level Trash item recursively; its children are immutable.
        trash_file(data["id"]).delete(None)
        return True
    if command in ("applications", "open"):
        file = Gio.File.new_for_path(data["path"])
        if command == "applications" or data.get("application"):
            info = file.query_info("standard::content-type", Gio.FileQueryInfoFlags.NONE, None)
            content_type = info.get_content_type()
            default = Gio.AppInfo.get_default_for_type(content_type, False)
            applications = Gio.AppInfo.get_all_for_type(content_type) or []
            if default:
                applications.insert(0, default)
            unique = {}
            for app in applications:
                if app.get_id() and (app.should_show() or (default and app.equal(default))):
                    unique[app.get_id()] = app
            if command == "applications":
                return sorted([{"id": ident, "name": app.get_display_name(), "isDefault": bool(default and app.equal(default))}
                               for ident, app in unique.items()], key=lambda item: (not item["isDefault"], item["name"].casefold()))
            chosen = unique.get(data["application"])
            if chosen is None:
                raise ValueError("This application is no longer registered for this file type.")
        # Keep a launched player's logs and lifetime separate from this JSON pipe.
        saved_out, saved_err = os.dup(1), os.dup(2)
        with open(os.devnull, "w") as quiet:
            try:
                os.dup2(quiet.fileno(), 1)
                os.dup2(quiet.fileno(), 2)
                if data.get("application"):
                    chosen.launch([file], None)
                else:
                    Gio.AppInfo.launch_default_for_uri(file.get_uri(), None)
            finally:
                os.dup2(saved_out, 1)
                os.dup2(saved_err, 2)
                os.close(saved_out)
                os.close(saved_err)
        return True
    raise ValueError("Unknown desktop action.")

try:
    print(json.dumps({"result": run(json.load(sys.stdin))}))
except Exception as error:
    print(json.dumps({"error": error.message if isinstance(error, GLib.Error) else str(error)}))
    sys.exit(1)
