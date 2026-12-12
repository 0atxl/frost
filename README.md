# Frost

[![CI](https://github.com/0atxl/frost/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/0atxl/frost/actions/workflows/ci.yml)

[Website](https://getfrost.vercel.app) · [Downloads](https://github.com/0atxl/frost/releases/latest) · [Repository](https://github.com/0atxl/frost) · [CI runs](https://github.com/0atxl/frost/actions)

A local browser interface for files on your computer. It opens at Home and can navigate anywhere your user account has access. It requires no browser extension and does not upload files.

The toolbar shows clickable breadcrumbs. Click an ancestor to navigate, or click the current folder or press `/` to edit the full path in place. Enter navigates and Escape cancels. View options groups list/grid layouts, sorting, and an optional Kind column. Find files opens search; the separate filter icon narrows the current folder. The footer shows the folder name and item count. The sidebar, inspector, and Quick View are optional. With no file selected, the inspector shows the current folder and item count.

The standalone landing page is in `landing/`. It uses sample files for its interactive demo and runs independently of Frost's local file service.

## Run locally

Requires Linux, a supported Node.js release satisfying `>=22.13`, npm, Python 3 with PyGObject, and a working GIO/GVfs desktop session. CI uses Node.js 24. Desktop integration uses the same user session as your system file manager. Start Frost as your normal user, not with sudo.

On Ubuntu/Debian, install desktop dependencies with `sudo apt install python3-gi gir1.2-glib-2.0 gvfs gvfs-backends`. On Arch Linux, use `sudo pacman -S python-gobject gvfs`. Run inside your normal graphical desktop session with its session D-Bus available.

Clone the repository:

```sh
git clone https://github.com/0atxl/frost.git
cd frost
npm ci
npm run build
npm start
```

Open **http://127.0.0.1:4317**. Keep the process running while using Frost. Stop it with Ctrl+C. After updating backend files, stop and restart the process.

On first launch, enter an access key of at least 4 characters, press Enter, then enter it again to confirm. Subsequent visits show a single unlock field. Actions → Change access key accepts the current key and a new key, then locks every tab. Actions → Lock Frost locks the app. Actions → Automatic lock offers inactivity timeouts or Never. Sessions also expire after 12 hours and when the server restarts.

For development with live frontend updates:

```sh
npm run dev
```

The development UI uses port 4317 and proxies the filesystem service on port 4318. Production serves both from port 4317. Backend changes still require a restart.

## Features

- Full path entry, `~` expansion, back/forward/up navigation, Favorites, and pinned folders. Right-click a folder to pin or unpin it, or right-click empty space to pin the current folder.
- Grid and list layouts, sorting, hidden files, and filename filtering within the current folder. [Folder map and Space usage](#explore-storage) provide two ways to explore a folder.
- Use Collections to group references, assign labels and filter by folder. Use the Shelf to gather files from several folders for a copy, move or grouped ZIP. Removing a reference leaves the file in place.
- Paste a screenshot from the clipboard into a folder. Pin playing media to keep it available while browsing.
- A Spotlight-style Find panel with fuzzy filename matching, text-content search, optional subfolders, keyboard navigation, and matching-line previews. Open it with Find or Ctrl/Cmd + K.
- Drag-selection rectangles with edge scrolling, keyboard selection, copy/cut/paste, folder creation, and rename. Paste and Move to offer Keep Both, Skip, and Cancel remaining when names collide.
- Longer copies, moves, and ZIP operations show activity in the Inspector or status bar. Pause stops at the next safe boundary. Resume continues the same job. Cancel keeps completed items. Details lists any partial output. Closing the tab or locking Frost cancels transfers and paused archive jobs.
- Right-click files or folders to compress them into a ZIP beside the selection. Right-click a ZIP, TAR.GZ, or TGZ file to extract it into the folder named in the menu. Extraction allows up to 10,000 entries and 8 GiB of file contents. Frost rejects links and special files.
- System Trash with restore, Undo when the desktop returns the new Trash item, permanent deletion, and confirmed emptying. Old Frost Trash items remain available for recovery.
- Mounted drives and volumes in the Devices sidebar, refreshed every eight seconds. Unmounted volumes are labeled through their tooltip and remain disabled; mount or unlock them using the system desktop.
- Mounted SSHFS folders, including read-only mounts. Frost uses their local paths and does not establish SSH connections.
- Grid thumbnails for images, PDFs, and videos. Quick View supports images, PDFs, audio, video, Markdown, code, and text. Unsupported files retain metadata and can be checked for readable text.
- A resizable inspector and Quick View. Images and videos determine the preview window's proportions within screen limits; documents use a scrolling reading area. Space opens and closes Quick View.
- Choose **Convert** in the file menu to save JPEG, PNG, or WebP copies, or to arrange selected images as pages in one PDF. **Remove metadata** re-encodes JPEG, PNG, and WebP copies, applies the photo's orientation, and strips embedded metadata including GPS.
- Select one PDF and choose **Convert → PDF pages as images** to save all pages or a range such as `1,3-5`. Choose PNG or JPEG at 72, 150, or 300 DPI. Frost saves each page beside the PDF with its original page number, for example `Report - page 003.png`. The export accepts PDFs up to 100 MiB and renders up to 24 megapixels per page.
- **Convert → Word (.docx)** exports selectable PDF text as editable paragraphs. Tables and columns can lose their layout. Scans need OCR first. Only this conversion requires local Poppler (`poppler` on Arch, `poppler-utils` on Debian or Ubuntu).
- Select Word documents and choose **Convert → PDF** to save one PDF beside each `.docx`. Install LibreOffice Writer locally for this option. Frost uses a private headless session, so you can leave Writer open. Each document has a 90-second conversion limit and a 100 MiB PDF limit. The results list the saved PDFs and any documents that failed.
- In Quick View, **Edit file** opens crop, rotation, and resize controls for still images. For PDFs, preview, rotate, reorder, or remove pages. Both editors save a numbered copy beside the source when the name is taken. PDF page copies can lose document-level features such as bookmarks and interactive forms.
- Edit writable UTF-8 plain text and Markdown files up to 1 MiB in Quick View. Choose **Save changes** to write your draft. If another editor saves first, Frost shows its version beside your draft so you can merge the text or choose which version to keep.
- Unsaved text, image and PDF-page edits stay in memory when Frost locks. Unlock the same tab to resume editing. Closing the tab discards the draft.
- If Frost cannot safely replace the file, choose **Download draft** to save the text separately. An interrupted save can leave a hidden `.frost-edit-*` folder beside the file. After the exchange, its `version` entry holds the displaced file.
- Open in default app and an Open with submenu populated from registered Linux file associations, plus Open folder in new browser tab. In file menus, hover over Open with or click it to expand the submenu. In Quick View, click Open with for an anchored dropdown; the preview stays open. File changes made in Frost notify other tabs on the same origin.
- Light/dark/system appearance, a matching app lock, delayed loading indicator, and notifications with a countdown that pauses during interaction.

File operations affect real files. Archive actions and saved copies add a numbered suffix when the destination exists. Files changed concurrently by another process can cause an operation to fail. Refresh or refocus Frost after external changes.

## Available folders and state

The default starting directory is Home. An explicit path in the URL overrides it. The default accessible root is `/`; Linux permissions and read-only mounts still apply. System interfaces under `/proc`, `/sys`, and `/dev` can be listed but cannot be previewed or launched as documents. Frost's own data directory is excluded from browsing and file operations.

Set a narrower root or a different starting folder if needed:

```sh
FROST_ROOT=/home/you/Documents FROST_START_PATH=/home/you/Documents npm start
```

| Variable           | Default                                | Purpose                                                                                     |
| ------------------ | -------------------------------------- | ------------------------------------------------------------------------------------------- |
| `FROST_ROOT`       | `/`                                    | Root of the permitted filesystem tree. Paths and symlink targets outside it are rejected.   |
| `FROST_START_PATH` | Your home directory                    | Starting folder, unless the URL contains a path.                                            |
| `FROST_DATA_DIR`   | `.frost-data` in the working directory | Access-key hash, settings, and earlier Frost Trash. Use the same directory across launches. |
| `PORT`             | `4317`                                 | Production port. Development uses 4317 and 4318.                                            |

## App lock

The server verifies the access key using a salted scrypt hash and throttles failed attempts. The key is not stored in the browser. File APIs, previews, thumbnails, streams, operations, and desktop launching require an unlocked session. Manual locking invalidates all current sessions and closes active media streams. Tabs on the same origin synchronize lock state; status polling also detects server-side expiry. Already opened external applications are independent of Frost's lock.

The service listens only on `127.0.0.1`, checks hosts and origins, and uses an HttpOnly SameSite cookie plus a request token for mutations. Preview content is restricted: HTML displays as source, Markdown does not execute HTML or load remote images, and file responses have sandbox headers. This is a personal local app, not a remotely hosted file server. The lock does not encrypt files or replace the operating-system screen lock.

While locked, Ctrl/Cmd + F toggles local recovery instructions and Escape dismisses them. Recovery instructions do not bypass authentication. If you forget the key, stop Frost and remove only `FROST_DATA_DIR/access.json`, then restart to create a new key. Do not remove the whole data directory: it may contain earlier Frost Trash files. Anyone who already controls your OS account can perform this reset.

## Find

The existing filter narrows the visible folder by filename. **Find** opens a compact 460px panel above the center of the screen. Its height grows with results, then the list scrolls. Type to search, use arrow keys to select, Enter to open, and Escape to close. Names and Contents share the same panel: Names ranks fuzzy filename matches; Contents looks for a case-insensitive word or phrase inside text, code, or readable files without a recognized extension. Names/Contents sits beside the query; the folder scope and Subfolders checkbox share the row below. Enable Subfolders to search recursively. The current Show hidden files setting applies. Folder symlinks are not traversed, and special files, system interfaces, and Frost’s data folder are excluded. Filesystem permissions are unchanged, including on SSHFS.

Search runs on demand without a persistent index. It returns up to 250 results, examines up to 10,000 entries, and stops at the next filesystem-operation boundary after ten seconds. Slow or disconnected network mounts can delay an operation. Cancel stops the request and further traversal once pending filesystem I/O finishes. Contents reads the first 256 KB and returns up to five matching lines per file. A small Partial results indicator appears when limits or skipped files affect the results; hover or focus it for details. Opening a content result shows the matching line in Quick View.

## Explore storage

Open **Actions → Show space usage** for the current folder, right-click another folder or use the analysis control on a mounted device. The scan stays on the selected mount, skips system interfaces and Frost's internal data, and does not follow symbolic links. Choose a nested mount separately to scan it.

- **By folder** ranks direct children by allocated space. The treemap keeps the top 60 across list pages and groups any remaining space. Larger tiles can show one level of cached contents. Double-click a folder to go deeper and use the breadcrumb to return.
- **Largest files** collects up to 30 provisional results and 500 final results from the whole scan. Filter this list by name, path, extension, minimum size and type. Hover a row for its full path.
- **File types** includes all counted regular files. Choose a category to see its entries in Largest files. Small files in that category can fall outside the top 500.
- **On disk** measures allocated blocks. Hard links share one allocation, attributed to the first path counted. Skipped entries can make totals incomplete. Free space applies to the volume. Moving files to Trash can leave those blocks in use.

After the scan, select a result for **Quick View**, **Copy path**, **Reveal in folder** or **Show in map**. File changes are disabled during a scan. **Rescan** keeps the previous view visible while the new scan runs.

Open **View options → Folder map** to explore without a recursive scan. Click a folder to expand or collapse it. Drag the background to pan, use the zoom controls, or recenter on the selection. Use the arrow keys to navigate and Space to preview a file. **Analyze this folder** starts a scan. **Back to scan** returns to the previous results when available.

The map loads up to 24 items per step. Each branch displays up to 240 items and inspects at most 4,096 directory entries per request. **Open in files** takes you to the full folder. Very deep paths open up to 64 levels at a time. The map shows file lengths and loaded item counts. Use Space usage for allocated bytes.

See the [Linux milestone and owner checklist](docs/linux-milestone.md) for release readiness.

## Thumbnail cache

Grid view reuses thumbnails when you revisit a folder. Images, PDF pages, and video stills share a 32 MiB cache of compressed thumbnails per tab. The server has a separate 32 MiB cache for generated image thumbnails. Each cache holds up to 1,024 entries and drops the least recently used entries first. Decoding and displaying visible thumbnails uses additional memory.

Frost starts up to two thumbnail jobs per tab for tiles in or within 64 pixels of the visible area. Scrolling a tile out of that area cancels its unfinished work. The server runs up to two image-generation jobs at a time. File paths, kinds, modification times, and sizes identify cached versions. Refresh or refocus after external file changes so the folder listing picks up their new versions.

Locking clears the tab caches and the shared server cache. Automatic expiry clears each expired tab's cache, and the server cache clears when the last session expires. Closing a tab or restarting the server also discards its cache. Frost does not save thumbnail cache files or use persistent browser storage for them. Thumbnail responses use `Cache-Control: no-store`.

SVGs display directly. PDF thumbnails show page one. Video thumbnails show a single frame without playing sound. Protected PDFs, unsupported codecs, and files that fail to decode or exceed the ten-second thumbnail deadline show their file type's icon.

## Trash

Frost places new removals in the **Linux system Trash**, records the original path, and uses GIO to list and restore them. Its contents are shared with compatible desktop file managers. Restores do not overwrite existing files. Locations without Trash support report an error; Frost never substitutes permanent deletion automatically. Empty Trash deletes only the items shown at the time you confirm, including any earlier Frost Trash items in that view.

Earlier private Trash contents remain under `FROST_DATA_DIR/trash`. They are included alongside system Trash, without being migrated or removed automatically. Keep that directory until those items have been restored or deliberately deleted.

## Shortcuts

| Action                                           | Shortcut                             |
| ------------------------------------------------ | ------------------------------------ |
| Edit the path                                    | `/`                                  |
| Recovery help while locked                       | Ctrl/Cmd + F                         |
| Filter this folder                               | `F`                                  |
| Find names or contents                           | Ctrl/Cmd + K                         |
| Open folder or preview                           | Enter                                |
| Toggle Quick View / open folder                  | Space                                |
| Navigate selection                               | Arrow keys                           |
| Extend selection                                 | Shift + click or Shift + arrows      |
| Add/remove selected item                         | Ctrl/Cmd + click                     |
| Add a selection rectangle                        | Ctrl/Cmd or Shift + drag empty space |
| Select all visible items                         | Ctrl/Cmd + A                         |
| Copy / cut / paste                               | Ctrl/Cmd + C / X / V                 |
| Rename                                           | F2                                   |
| Move to Trash                                    | Delete                               |
| Request permanent deletion with confirmation     | Shift + Delete                       |
| Show hidden files                                | Ctrl/Cmd + Shift + .                 |
| Close Quick View / clear selection / cancel drag | Escape                               |

## Current limits

- Linux desktop integration only. Phones, internal tabs, and remote sharing are deferred.
- Find does not index the filesystem, extract text from PDF/Office documents, or search inside archives. The toolbar filter still searches only filenames in the open folder.
- Browser media playback depends on installed browser codecs. Use Open in default app for unsupported movies. Password-protected PDFs need an external reader.
- Text previews stop at 256 KB. Very large images keep their file icon. Grid and list views leave recursive folder sizes to the on-demand Space usage scan.
- Moves across filesystems check file contents, ownership, permissions, extended attributes, link targets and directory entries before removing the source. Frost declines a cross-filesystem move that would split hard links. If a file is open for writing or the filesystem cannot exclude writers, cleanup stops and Details reports what remains. A selection containing a mount point must be transferred in separate parts. System Trash support depends on the mount and the desktop.
- Cross-filesystem moves create new inodes. Ownership, extended attributes, ACLs and hard-link relationships can differ at the destination. Folder copies and same-filesystem moves require the mount to support Linux no-replace rename.
- No directory merging, overwrite workflow, filesystem repair, drive formatting, or phone management.

## CI and releases

The [CI workflow](https://github.com/0atxl/frost/actions/workflows/ci.yml) runs every existing test and compiles the application on remote GitHub runners. The [Release workflow](https://github.com/0atxl/frost/actions/workflows/release.yml) repeats those checks against the exact release commit, packages Linux x64 for the Ubuntu 22.04 / glibc 2.35 baseline with a supported Node 24 runtime and production dependencies, and exercises the extracted archive on Ubuntu 22.04 and 24.04 before publishing assets and SHA-256 checksums.

Use the [latest stable release](https://github.com/0atxl/frost/releases/latest) for downloads. On Arch Linux, install the [frost AUR package](https://aur.archlinux.org/packages/frost) with `yay -S frost` or `paru -S frost`, then run `frost`. See [installation, state preservation and release recovery](docs/distribution.md), [Vercel landing-page setup](landing/README.md), and [AUR maintenance](packaging/aur/README.md). Frost has no automatic updater. Remote checks do not cover real drives, SSHFS, graphical app launches, browser interactions or installed media codecs.

Frost is licensed under [MIT](LICENSE). Bundled dependencies retain their upstream licenses and notices.
