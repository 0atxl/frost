import { useLayoutEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import type { ArchiveListing } from "../../shared/archives";
import { api } from "@/lib/api";
import { formatSize } from "@/lib/utils";

const memberLabels = { file: "File", folder: "Folder", link: "Link", other: "Other" };

export function ArchivePreview({ path }: { path: string }) {
  const [listing, setListing] = useState<ArchiveListing | null>(null);
  const [error, setError] = useState("");

  useLayoutEffect(() => {
    const controller = new AbortController();
    void api.archivePreview(path, controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setListing(result);
      },
      (error: Error) => {
        if (!controller.signal.aborted) setError(error.message);
      },
    );
    return () => controller.abort();
  }, [path]);

  if (error) return <div className="preview-error" role="alert">{error}</div>;
  if (!listing)
    return (
      <div className="preview-loading" role="status">
        <LoaderCircle className="spin" size={20} />
        Reading archive
      </div>
    );

  return (
    <div className="archive-preview">
      {listing.partial && (
        <div className="preview-notice" role="status">Partial listing. {listing.partial}</div>
      )}
      {listing.members.length ? (
        <div className="archive-members" role="region" aria-label="Archive members" tabIndex={0}>
          <table>
            <thead>
              <tr><th scope="col">Path</th><th scope="col">Type</th><th scope="col">Size</th></tr>
            </thead>
            <tbody>
              {listing.members.map((member, index) => (
                <tr key={index}>
                  <td><bdi>{member.path}</bdi></td>
                  <td>{memberLabels[member.kind]}</td>
                  <td>{member.size === null ? "" : formatSize(member.size)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="preview-error">
          {listing.partial ? "No members could be listed within the preview limits." : "This archive is empty."}
        </div>
      )}
    </div>
  );
}
