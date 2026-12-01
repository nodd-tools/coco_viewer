import { decodeCompressedRLE } from './dataset_manager.js';

/**
 * Clears the entire 2D annotation canvas.
 *
 * @param {HTMLCanvasElement|null} canvas
 */
export function clearCanvas(canvas) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }
}

/**
 * Maps a pointer event's client coordinates into canvas pixel coordinates and
 * returns all overlapping annotations ordered top-to-bottom.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {number} clientX
 * @param {number} clientY
 * @param {Array<Object>} visibleAnns
 * @param {import('./dataset_manager.js').DatasetManager} dataset
 * @returns {{ clickX: number, clickY: number, candidates: Array<Object> }}
 */
export function hitTestAnnotations(canvas, clientX, clientY, visibleAnns, dataset) {
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;

  const clickX = (clientX - rect.left) * scaleX;
  const clickY = (clientY - rect.top) * scaleY;

  const candidates = [];
  // Loop in reverse so top-most drawn annotations come first
  for (let i = visibleAnns.length - 1; i >= 0; i--) {
    const ann = visibleAnns[i];
    const bbox = dataset.getEffectiveBbox(ann);
    if (bbox) {
      const [x, y, w, h] = bbox;
      if (clickX >= x && clickX <= x + w && clickY >= y && clickY <= y + h) {
        candidates.push(ann);
      }
    }
  }

  return { clickX, clickY, candidates };
}

/**
 * Renders all visible filtered annotations for `currentIndex` onto `canvas`.
 *
 * @param {HTMLCanvasElement|null} canvas
 * @param {import('./dataset_manager.js').DatasetManager} dataset
 * @param {number} currentIndex
 * @param {Object} options
 */
export function renderFrame(canvas, dataset, currentIndex, options = {}) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (!options.annotationsVisible) return;

  const anns = dataset.getFilteredAnnotations(currentIndex);
  anns.forEach(ann => drawAnnotation(ctx, ann, dataset, currentIndex, options));
}

function drawAnnotation(ctx, ann, dataset, currentIndex, options) {
  const {
    lineOpts = {},
    colorByTrack = false,
    showSegmentation = false,
    showBbox = false,
    showKeypoints = false,
    showTails = false,
    labelsVisible = false,
    selectedAnnotation = null
  } = options;

  const category = dataset.getCategory(ann.category_id);

  // Resolve Color (Category vs Track)
  let renderColor = lineOpts[category.id]?.color || 'blue';
  const trackColor = colorByTrack ? dataset.getTrackColor(ann.track_id) : null;
  if (trackColor) {
    renderColor = trackColor;
  }

  // Clone options and inject resolved color
  const catOptions = { ...lineOpts[category.id], color: renderColor };
  const isSelected = Boolean(selectedAnnotation && selectedAnnotation.id === ann.id);
  const processedMask = dataset.getProcessedMask(ann);
  const effectiveBbox = (processedMask && processedMask.bbox) ? processedMask.bbox : ann.bbox;

  // --- Draw Segmentation (Back Layer) ---
  if (showSegmentation && ann.segmentation) {
    if (processedMask && processedMask.changed) {
      drawCroppedMask(ctx, processedMask, renderColor);
    } else {
      drawSegmentation(ctx, ann.segmentation, renderColor);
    }
  }

  // --- Draw Motion Tails ---
  if (showTails && ann.track_id !== undefined && effectiveBbox) {
    drawMotionTail(ctx, ann, dataset, currentIndex, renderColor);
  }

  // --- Draw Selection Highlight ---
  if (isSelected && effectiveBbox) {
    const [x, y, w, h] = effectiveBbox;
    ctx.save();
    ctx.strokeStyle = 'white';
    const baseLW = Math.max(3, ctx.canvas.width / 500);
    ctx.lineWidth = baseLW + 4;
    ctx.strokeRect(x, y, w, h);
    ctx.restore();
  }

  // --- Draw Bounding Box ---
  if (showBbox && effectiveBbox) {
    const [x, y, w, h] = effectiveBbox;
    ctx.strokeStyle = catOptions.color;
    const baseLW = Math.max(3, ctx.canvas.width / 500);
    ctx.lineWidth = baseLW;
    ctx.strokeRect(x, y, w, h);
  }

  // --- Draw Keypoints & Skeleton ---
  if (showKeypoints && ann.keypoints) {
    const kp = ann.keypoints;
    const points = [];
    for (let i = 0; i < kp.length; i += 3) {
      points.push([kp[i], kp[i + 1]]);
    }
    if (category.skeleton) {
      const baseLW = Math.max(2, ctx.canvas.width / 600);
      ctx.lineWidth = baseLW;
      category.skeleton.forEach(([i, j]) => {
        const pt1 = points[i - 1];
        const pt2 = points[j - 1];
        if (pt1 && pt2) {
          const edgeOpts = (catOptions.end && catOptions.end[j]) || {};
          const lineEnd = edgeOpts.lineEnd || 'circle';
          drawEdge(ctx, pt1, pt2, catOptions.color, lineEnd);
        }
      });
    }
  }

  // --- Draw Text Labels ---
  if (labelsVisible && effectiveBbox) {
    const [x, y] = effectiveBbox;
    let labelText = category.name;

    if (ann.track_id !== undefined) {
      labelText += ` [Trk:${ann.track_id}]`;
    }

    const effectiveProb = dataset.getEffectiveProb(ann);
    if (effectiveProb && effectiveProb[category.id] !== undefined) {
      labelText += ` (${effectiveProb[category.id].toFixed(2)})`;
    } else if (ann.score !== undefined) {
      labelText += ` (${ann.score.toFixed(2)})`;
    }

    ctx.save();
    const fontSize = Math.max(12, ctx.canvas.width / 60);
    ctx.font = `bold ${fontSize}px sans-serif`;
    ctx.textBaseline = 'top';

    const textMetrics = ctx.measureText(labelText);
    const textHeight = fontSize * 1.2;
    const padding = 4;
    const bgWidth = textMetrics.width + (padding * 2);
    const bgHeight = textHeight;

    ctx.fillStyle = catOptions.color;
    ctx.fillRect(x, y - bgHeight, bgWidth, bgHeight);

    ctx.fillStyle = 'white';
    ctx.fillText(labelText, x + padding, y - bgHeight + (padding / 2));
    ctx.restore();
  }
}

function drawEdge(ctx, pt1, pt2, color = 'blue', lineEnd = 'circle') {
  ctx.strokeStyle = color;
  ctx.beginPath();
  ctx.moveTo(...pt1);
  ctx.lineTo(...pt2);
  ctx.stroke();

  const drawFn = pointDrawerMap[lineEnd] || pointDrawerMap.circle;
  drawFn(ctx, pt1, pt2, color);
}

function drawCircle(ctx, pt1, pt2, color) {
  const r = Math.max(3, ctx.canvas.width / 500);
  ctx.beginPath();
  ctx.arc(...pt2, r, 0, 2 * Math.PI);
  ctx.fillStyle = color;
  ctx.fill();
}

function drawArrow(ctx, pt1, pt2, color) {
  const headLength = Math.max(10, ctx.canvas.width / 200);
  const dx = pt2[0] - pt1[0];
  const dy = pt2[1] - pt1[1];
  const angle = Math.atan2(dy, dx);
  ctx.beginPath();
  ctx.moveTo(pt2[0], pt2[1]);
  ctx.lineTo(pt2[0] - headLength * Math.cos(angle - Math.PI / 6), pt2[1] - headLength * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(pt2[0] - headLength * Math.cos(angle + Math.PI / 6), pt2[1] - headLength * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

const pointDrawerMap = {
  circle: drawCircle,
  arrow: drawArrow
};

function drawSegmentation(ctx, segmentation, color) {
  ctx.save();
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.28;

  // Case 1: RLE Mask (uncompressed array or compressed COCO string)
  if (!Array.isArray(segmentation) && typeof segmentation === 'object' && segmentation.counts !== undefined) {
    const dims = segmentation.size || segmentation.shape;
    if (!dims || dims.length < 2) {
      ctx.restore();
      return;
    }
    const [h, w] = dims;
    const order = segmentation.order || 'F';
    const counts = typeof segmentation.counts === 'string'
      ? decodeCompressedRLE(segmentation.counts)
      : segmentation.counts;

    ctx.beginPath();
    let pos = 0;
    for (let i = 0; i < counts.length; i++) {
      const runLen = counts[i];
      if (i % 2 === 1 && runLen > 0) {
        let cur = pos;
        let rem = runLen;
        if (order === 'C') {
          while (rem > 0) {
            const y = Math.floor(cur / w);
            const x = cur % w;
            const span = Math.min(rem, w - x);
            ctx.rect(x, y, span, 1);
            cur += span;
            rem -= span;
          }
        } else {
          // Column-major ('F') order (COCO / KWCOCO standard)
          while (rem > 0) {
            const x = Math.floor(cur / h);
            const y = cur % h;
            const span = Math.min(rem, h - y);
            ctx.rect(x, y, 1, span);
            cur += span;
            rem -= span;
          }
        }
      }
      pos += runLen;
    }
    ctx.fill();
    ctx.restore();
    return;
  }

  // Case 2: Polygons (MSCOCO flat arrays or KWCOCO {exterior, interiors})
  const polys = Array.isArray(segmentation) ? segmentation : [segmentation];
  ctx.beginPath();
  for (const poly of polys) {
    if (Array.isArray(poly) && poly.length >= 6 && typeof poly[0] === 'number') {
      ctx.moveTo(poly[0], poly[1]);
      for (let i = 2; i < poly.length; i += 2) {
        ctx.lineTo(poly[i], poly[i + 1]);
      }
      ctx.closePath();
    } else if (poly && Array.isArray(poly.exterior) && poly.exterior.length >= 3) {
      const traceRing = (ring) => {
        ctx.moveTo(ring[0][0], ring[0][1]);
        for (let i = 1; i < ring.length; i++) {
          ctx.lineTo(ring[i][0], ring[i][1]);
        }
        ctx.closePath();
      };
      traceRing(poly.exterior);
      if (Array.isArray(poly.interiors)) {
        for (const hole of poly.interiors) {
          if (hole.length >= 3) traceRing(hole);
        }
      }
    }
  }
  ctx.fill('evenodd');
  ctx.restore();
}

function drawCroppedMask(ctx, processed, color) {
  const { mask, x0, y0, w, h } = processed;
  ctx.save();
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.28;
  ctx.beginPath();

  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    let x = 0;
    while (x < w) {
      if (mask[rowOff + x]) {
        const startX = x;
        while (x < w && mask[rowOff + x]) x++;
        ctx.rect(x0 + startX, y0 + y, x - startX, 1);
      } else {
        x++;
      }
    }
  }

  ctx.fill();
  ctx.restore();
}

function drawMotionTail(ctx, ann, dataset, currentIndex, color) {
  const tailAnns = dataset.getTrackTail(ann.track_id, currentIndex, 15);
  if (tailAnns.length < 2) return;

  ctx.save();
  ctx.beginPath();
  ctx.strokeStyle = color;
  const baseLW = Math.max(2, ctx.canvas.width / 600);
  ctx.lineWidth = baseLW;
  ctx.globalAlpha = 0.6; // Make tails slightly transparent

  for (let i = 0; i < tailAnns.length; i++) {
    const tAnn = tailAnns[i];
    const bbox = dataset.getEffectiveBbox(tAnn);
    if (bbox) {
      // Center of bbox
      const cx = bbox[0] + (bbox[2] / 2);
      const cy = bbox[1] + (bbox[3] / 2);
      if (i === 0) {
        ctx.moveTo(cx, cy);
      } else {
        ctx.lineTo(cx, cy);
      }
    }
  }
  ctx.stroke();
  ctx.restore();
}
