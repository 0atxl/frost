interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

// Split each rectangle across its long side, near half the remaining bytes.
// Tiny and zero-byte items are still present in the accompanying list.
export function treemap(sizes: number[], width: number, height: number) {
  const boxes: { index: number; rect: Rect }[] = [];
  const sums = [0];
  for (const size of sizes) sums.push(sums[sums.length - 1] + size);
  function split(first: number, end: number, rect: Rect) {
    if (rect.width < 1 || rect.height < 1 || first >= end) return;
    const total = sums[end] - sums[first];
    if (total <= 0) return;
    if (end - first === 1) {
      boxes.push({ index: first, rect });
      return;
    }
    const half = sums[first] + total / 2;
    let lo = first + 1,
      hi = end - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sums[mid] < half) lo = mid + 1;
      else hi = mid;
    }
    const pivot =
      lo > first + 1 && half - sums[lo - 1] < sums[lo] - half ? lo - 1 : lo;
    const fraction = (sums[pivot] - sums[first]) / total;
    if (rect.width >= rect.height) {
      const w = fraction * rect.width;
      split(first, pivot, { ...rect, width: w });
      split(pivot, end, { ...rect, x: rect.x + w, width: rect.width - w });
    } else {
      const h = fraction * rect.height;
      split(first, pivot, { ...rect, height: h });
      split(pivot, end, { ...rect, y: rect.y + h, height: rect.height - h });
    }
  }
  split(0, sizes.length, { x: 0, y: 0, width, height });
  return boxes;
}
