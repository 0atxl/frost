export interface ArchiveListing {
  members: {
    path: string;
    kind: "file" | "folder" | "link" | "other";
    size: number | null;
  }[];
  partial: string | null;
}

export function extractionStem(name: string): string | null {
  const suffix = /\.(?:tar\.gz|tgz|zip)$/i.exec(name);
  if (!suffix) return null;
  const stem = name.slice(0, suffix.index);
  return !stem || stem === "." || stem === ".." ? "Archive" : stem;
}

export function extractionLabel(stem: string, siblings: Set<string>) {
  const encoder = new TextEncoder();
  let stemBytes = encoder.encode(stem).length;
  const characters = Array.from(stem);
  let name = stem;
  for (let index = 2; siblings.has(name); index++) {
    const suffix = ` (${index})`;
    while (stemBytes + suffix.length > 255) {
      stemBytes -= encoder.encode(characters.pop()).length;
    }
    name = characters.join("") + suffix;
  }
  return `Extract to ${name}/`;
}
