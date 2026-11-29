import { useLayoutEffect, useRef, useState } from "react";
import type { FileEntry } from "../../shared/types";
import { requestThumbnail, thumbnailKey } from "@/lib/thumbnail-cache";
import { FileIcon } from "./file-icon";

export function CachedThumbnail({ file }: { file: FileEntry }) {
  const host = useRef<HTMLSpanElement>(null);
  const key = thumbnailKey(file);
  const [image, setImage] = useState<{ key: string; url: string } | null>(null);
  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    let alive = true;
    let objectUrl = "";
    let unsubscribe: (() => void) | undefined;
    const release = () => {
      unsubscribe?.();
      unsubscribe = undefined;
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = "";
        setImage(null);
      }
    };
    const observer = new IntersectionObserver(
      (entries) => {
        if (!alive) return;
        if (!entries.at(-1)?.isIntersecting) {
          release();
        } else if (!unsubscribe) {
          unsubscribe = requestThumbnail(file, {
            loaded(blob) {
              objectUrl = URL.createObjectURL(blob);
              setImage({ key, url: objectUrl });
            },
            failed: () => setImage(null),
          });
        }
      },
      { root: node.closest(".file-scroll"), rootMargin: "64px" },
    );
    observer.observe(node);
    return () => {
      alive = false;
      observer.disconnect();
      release();
    };
  }, [key]);
  return (
    <span ref={host} className="cached-thumbnail">
      {image?.key === key ? (
        <img
          src={image.url}
          alt=""
          decoding="async"
          onError={() => setImage((current) => current === image ? null : current)}
        />
      ) : (
        <FileIcon kind={file.kind} size={file.kind === "image" ? 52 : 44} />
      )}
    </span>
  );
}
