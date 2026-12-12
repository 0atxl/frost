import { useEffect, useRef } from "react";
import type { BranchItem } from "../../shared/folder-map";
import type { FileEntry } from "../../shared/types";
import { toast } from "../components/ui/notifications";
import { api } from "./api";

export function childPath(parent: string, name: string) {
  return (parent === "/" ? "" : parent) + "/" + name;
}

export function useExplorerPreview(
  onPreview: (file: FileEntry) => void,
  scope: string,
) {
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [scope]);
  return async (item: BranchItem) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    try {
      const file = await api.entry(item.path, controller.signal);
      if (controller.signal.aborted) return;
      if (
        !item.deletionIdentity ||
        file.deletionIdentity !== item.deletionIdentity ||
        file.kind === "folder" ||
        !file.accessible ||
        file.isSymlink
      )
        throw new Error(
          "This file changed or is unavailable. Refresh and select it again.",
        );
      onPreview(file);
    } catch (error) {
      if (!controller.signal.aborted) toast.error((error as Error).message);
    }
  };
}
