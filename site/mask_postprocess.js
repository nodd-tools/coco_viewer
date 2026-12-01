/**
- Port of Meta SAM's remove_small_regions (8-connected) with cropped-mask fixes:
- - In "holes" mode: pads with a 1-px zero border, explicitly excludes the unified
-   exterior component (preventing pinched-off corners from being filled), and
-   omits the empty-mask safeguard so all small interior holes are filled.
- - In "islands" mode: preserves the empty-mask safeguard so small valid objects
-   are never completely erased.
 *
- @param {Uint8Array} mask - Binary mask (0 or 1), row-major (y * w + x).
- @param {number} w - Mask width.
- @param {number} h - Mask height.
- @param {number} areaThresh - Minimum area in pixels.
- @param {"islands"|"holes"} [mode="islands"] - Remove small 1-blobs or fill small 0-holes.
- @returns {{ mask: Uint8Array, changed: boolean }}
 */
export function removeSmallRegions(mask, w, h, areaThresh, mode = "islands") {
  if (w <= 0 || h <= 0 || areaThresh <= 0) {
    return { mask, changed: false };
  }

  const isHoles = mode === "holes";
  const target = isHoles ? 0 : 1;
  const fillVal = 1 - target;

  // Pad by 1px of zeros in "holes" mode so all exterior background & pinched corners
  // merge into a single connected component anchored at (0, 0).
  const pw = isHoles ? w + 2 : w;
  const ph = isHoles ? h + 2 : h;
  const pn = pw * ph;

  let workMask = mask;
  if (isHoles) {
    workMask = new Uint8Array(pn);
    for (let y = 0; y < h; y++) {
      workMask.set(mask.subarray(y * w, (y + 1) * w), (y + 1) * pw + 1);
    }
  }

  const labels = new Int32Array(pn); // 0 = unvisited
  const stack = new Int32Array(pn);  // flat DFS stack
  const areas = [0];                 // 1-indexed component areas
  let numLabels = 0;

  // 1. 8-connected component labeling
  for (let i = 0; i < pn; i++) {
    if (workMask[i] !== target || labels[i] !== 0) continue;

    const label = ++numLabels;
    let area = 0;
    let top = 0;
    stack[top++] = i;
    labels[i] = label;

    while (top > 0) {
      const idx = stack[--top];
      area++;
      const x = idx % pw;
      const y = (idx - x) / pw;

      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= ph) continue;
        const rowOffset = ny * pw;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= pw) continue;
          const nIdx = rowOffset + nx;
          if (workMask[nIdx] === target && labels[nIdx] === 0) {
            labels[nIdx] = label;
            stack[top++] = nIdx;
          }
        }
      }
    }
    areas.push(area);
  }

  // 2. Collect components smaller than areaThresh
  const exteriorLabel = isHoles ? labels[0] : 0;
  const small = new Uint8Array(numLabels + 1);
  let smallCount = 0;
  let largestLabel = 0;
  let largestArea = -1;

  for (let l = 1; l <= numLabels; l++) {
    if (isHoles && l === exteriorLabel) continue; // never fill exterior background

    if (areas[l] > largestArea) {
      largestArea = areas[l];
      largestLabel = l;
    }
    if (areas[l] < areaThresh) {
      small[l] = 1;
      smallCount++;
    }
  }

  // 3. Empty-mask safeguard (islands mode only)
  if (!isHoles && smallCount === numLabels && largestLabel > 0) {
    small[largestLabel] = 0;
    smallCount--;
  }

  if (smallCount === 0) return { mask, changed: false };

  // 4. Flip small components into output buffer
  const out = new Uint8Array(mask);
  if (isHoles) {
    for (let y = 0; y < h; y++) {
      const dstOff = y * w;
      const srcOff = (y + 1) * pw + 1;
      for (let x = 0; x < w; x++) {
        if (small[labels[srcOff + x]]) out[dstOff + x] = fillVal;
      }
    }
  } else {
    for (let i = 0; i < pn; i++) {
      if (small[labels[i]]) out[i] = fillVal;
    }
  }

  return { mask: out, changed: true };
}

/**
- Decodes an uncompressed KWCoco Fortran-order ("F") RLE directly into a cropped
- row-major Uint8Array bounded by the annotation's bbox.
 *
- @param {{ size: [number, number], counts: number[] }} segmentation
- @param {[number, number, number, number]} bbox - COCO [x, y, w, h]
- @returns {{ mask: Uint8Array, x0: number, y0: number, w: number, h: number }}
 */
export function decodeCroppedRle(segmentation, bbox) {
  const [H, W] = segmentation.size;
  const [bx, by, bw, bh] = bbox;

  const x0 = Math.max(0, Math.floor(bx));
  const y0 = Math.max(0, Math.floor(by));
  const x1 = Math.min(W, Math.ceil(bx + bw));
  const y1 = Math.min(H, Math.ceil(by + bh));

  const cw = Math.max(0, x1 - x0);
  const ch = Math.max(0, y1 - y0);
  const mask = new Uint8Array(cw * ch);

  if (cw === 0 || ch === 0) return { mask, x0, y0, w: cw, h: ch };

  const minIdx = x0 * H;
  const maxIdx = x1 * H;
  const counts = segmentation.counts;

  let cursor = 0;
  for (let i = 0; i < counts.length; i++) {
    const len = counts[i];
    const end = cursor + len;

    if ((i & 1) === 1 && end > minIdx) {
      if (cursor >= maxIdx) break; // past right edge of bbox

      let pos = Math.max(cursor, minIdx);
      const limit = Math.min(end, maxIdx);

      while (pos < limit) {
        const x = Math.floor(pos / H);
        const yStart = pos - x * H;
        const colEnd = (x + 1) * H;
        const runEnd = Math.min(limit, colEnd);
        const yEnd = runEnd - x * H;

        const cyStart = Math.max(yStart, y0);
        const cyEnd = Math.min(yEnd, y1);
        const lx = x - x0;

        for (let y = cyStart; y < cyEnd; y++) {
          mask[(y - y0) * cw + lx] = 1;
        }
        pos = runEnd;
      }
    }
    cursor = end;
  }

  return { mask, x0, y0, w: cw, h: ch };
}

/**
- Recomputes a tight COCO [x, y, w, h] bounding box from a cropped binary mask.
 *
- @param {Uint8Array} mask
- @param {number} w
- @param {number} h
- @param {number} x0 - Crop x-offset in full-frame coordinates.
- @param {number} y0 - Crop y-offset in full-frame coordinates.
- @returns {[number, number, number, number] | null}
 */
export function computeTightBbox(mask, w, h, x0, y0) {
  let minX = w, minY = h, maxX = -1, maxY = -1;

  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      if (mask[rowOff + x]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX) return null;
  return [x0 + minX, y0 + minY, maxX - minX + 1, maxY - minY + 1];
}
