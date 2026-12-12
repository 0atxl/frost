import type { BranchItem, FolderBranch } from "../../shared/folder-map";

export interface MapBranch {
  result?: FolderBranch;
  loading?: boolean;
  error?: string;
  limit: number;
}
export interface MapPoint {
  item: BranchItem;
  x: number;
  y: number;
  parent?: MapPoint;
  more?: boolean;
}
export const nodeWidth = 158;
export const nodeHeight = 46;
const step = 58,
  column = 225;

// Reserve one row per visible leaf. A parent sits between its first and last
// child, so siblings never overlap and collapse only affects nearby branches.
export function mapLayout(
  root: BranchItem,
  branches: ReadonlyMap<string, MapBranch>,
) {
  const points: MapPoint[] = [];
  let rows = 0,
    depth = 0;
  function visit(
    item: BranchItem,
    level: number,
    parent?: MapPoint,
    more = false,
  ) {
    const node: MapPoint = { item, x: level * column, y: 0, parent, more };
    points.push(node);
    depth = Math.max(depth, level);
    const result = more ? undefined : branches.get(item.path)?.result;
    const children: MapPoint[] =
      result?.items.map((child) => visit(child, level + 1, node)) ?? [];
    if (result?.more) children.push(visit(item, level + 1, node, true));
    if (children.length) node.y = (children[0].y + children.at(-1)!.y) / 2;
    else node.y = rows++ * step;
    return node;
  }
  visit(root, 0);
  return { points, width: depth * column + nodeWidth, height: rows * step };
}
export function connector(node: MapPoint) {
  const parent = node.parent!;
  const start = parent.x + nodeWidth,
    middle = (start + node.x) / 2;
  const y1 = parent.y + nodeHeight / 2,
    y2 = node.y + nodeHeight / 2;
  return `M${start},${y1} C${middle},${y1} ${middle},${y2} ${node.x},${y2}`;
}
