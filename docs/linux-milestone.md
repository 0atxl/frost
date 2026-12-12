# Frost Linux milestone

Baseline [e687825](https://github.com/0atxl/frost/commit/e687825). Target version 0.2.0 is provisional. Keep main’s version unchanged until sign-off.

## Status on 12 December 2026

Phases 1–4 are implemented on [codex/linux-space-and-folder-map](https://github.com/0atxl/frost/tree/codex/linux-space-and-folder-map). For phase 5, use [GitHub Actions](https://github.com/0atxl/frost/actions/workflows/ci.yml?query=branch%3Acodex%2Flinux-space-and-folder-map) for the full suite and build. Check the latest commit before sign-off. The [first integrated run](https://github.com/0atxl/frost/actions/runs/48935875859) passed. A focused Chromium inspection with disposable files covered the analyzer, following a file into the map, Quick View, returning to a scan, rescan, branch expansion, collapse and zoom. Both wide light and narrow dark layouts were inspected.

Phase 6 is open. Use `npm run dev` on the branch for this pass. The existing local production build can predate this work. The released package remains at 0.1.0. Phases 7–8 await owner sign-off.

## Delivery order

1. **File safety.** Preserve the selected identity through rename and shelf ZIP, flag stale references, and protect the unsaved draft when resolving a text conflict.
2. **Space usage.** Surface large files and file types during the original walk. Keep totals, filtering scope, skips and mount boundaries clear. Preserve selections by identity, keep the map stable across pages, add rescan and preview.
3. **Folder map.** Provide an on-demand branch view with keyboard and pointer controls, pan, zoom, recenter, Quick View, Reveal and two-way navigation to analysis. Bound work on large trees.
4. **Everyday use.** Improve menu discovery, folder picking, recovery details and space for the miniplayer. Preserve the compact light and dark layouts.
5. **Engineering verification.** Cover regressions, run the Linux suite with private desktop state, build and inspect the UI on disposable files. Record any limitations separately.
6. **Owner verification.** Use the checklist below on the release candidate. Resolve incorrect file changes and data loss before lesser UI issues.
7. **Linux release.** After sign-off, align the package and lockfile versions. Build a candidate using the release workflow, check the extracted package, then tag and publish with explicit authorization. Update the AUR recipe, checksums and installation instructions for the published archive. Review the separate npm branch before offering npm installation.
8. **Platform work.** After Linux, isolate native filesystem, volume, Trash, app launching and watcher behavior. Verify recovery semantics and packaging independently on Windows and macOS.

## Owner checklist

Use disposable copies, including a second filesystem. Record commit, filesystem, actions, expected and actual behavior, and recovery paths for each failure.

- [ ] Replace a file under the same name while Rename is open and after adding it to the shelf. Rename, copy, move and ZIP should reject a stale selection.
- [ ] Move nested files and a symlink across filesystems. Exercise Keep Both, Skip, cancellation, an open writer, hard links and user attributes. Compare both locations, Activity and the remaining cut list.
- [ ] Trash from the completed scan, restore with Undo or the desktop, and cancel permanent deletion. Check the restore path and rescan.
- [ ] Edit Markdown, change it externally, lock from a second tab and unlock the original tab. Keep both versions until an explicit choice. Dismiss dirty image and PDF editors and reopen saved copies.
- [ ] Preview and extract a grouped shelf ZIP with duplicate names in different folders. Repeat with an occupied output name, pause, resume and cancel. Inspect any recovery paths.
- [ ] Check references, labels, both recent presets, direct and recursive scope, overlapping folders and an unavailable source. Removing a reference must preserve the original. Paste a screenshot.
- [ ] Convert valid and invalid DOCX together beside an existing PDF. Export pages 1 and 3 of a three-image PDF twice. Check ordering, collision naming, orientation and metadata removal.
- [ ] Rename externally while browsing thumbnails. Pin media, navigate, use the shelf and Activity on a narrow window and lock. Check focus, selection, playback and shortcuts.
- [ ] Scan a large folder, try the largest-file and type views, page, rescan, cancel, and compare a nested mount with an explicitly selected mount. Check on-disk size and volume space separately.
- [ ] Explore a deep folder and a wide folder with the mouse and keyboard. Follow a large file into the map and back. Check hidden files, zoom, branch collapse, reduced motion, scroll restoration and dark mode.

