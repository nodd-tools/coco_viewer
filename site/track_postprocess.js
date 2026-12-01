/**
- ============================================================================
- Offline Track Post-Processing for kwcoco Annotations (Browser ES Module)
- ============================================================================
 *
- Pipeline stages:
-   1. Tracklet Splitting (`splitTracklets`)
-      Splits existing tracks on velocity spikes, area/size jumps, large
-      temporal gaps, and border-exit-to-interior jumps.
-   2. Bidirectional Motion + Hungarian Re-linking (`relinkTracklets`)
-      Fits linear velocities to tracklet endpoints, computes symmetric
-      extrapolation + size continuity costs, and solves globally optimal
-      re-linking via an exact O(N^3) Hungarian solver.
 *
- All functions are pure with respect to the input kwcoco object (they do not
- mutate original annotations in place) and expose configurable parameters.
 */

// ============================================================================
// 1. Default Parameters
// ============================================================================

export const DEFAULT_PARAMS = Object.freeze({
  // --- Stage 1: Tracklet Splitting ---
  maxVelocity: 45,                // Max centroid speed (px / frame)
  maxGapFrames: 30,               // Hard-split if frame gap exceeds this
  maxAreaRatio: 2.5,              // Max ratio max(a1,a2)/min(a1,a2) between steps
  borderMargin: 30,               // Distance (px) from image edge considered "border"
  borderExitMinOutwardSpeed: 1.0, // Min outward velocity (px/frame) to flag border exit
  minTrackletLength: 3,           // Drop final tracks with fewer observations than this

  // --- Stage 2: Bidirectional Motion + Hungarian Re-linking ---
  relinkMaxGap: 25,               // Max frame gap allowed to re-link two tracklets
  relinkWindowFrames: 5,          // Number of endpoint frames used to estimate velocity
  relinkMaxCost: 80,              // Cost ceiling; pairs above this will not be linked
  relinkAreaWeight: 25,           // Weight on |log(areaB / areaA)| in the cost matrix
  relinkCategoryStrict: true,     // Only re-link tracklets with matching category_id
  relinkAllowBorderReentry: false // If false, block exited-border -> interior re-links
});

// ============================================================================
// 2. kwcoco Indexing & Geometry Helpers
// ============================================================================

/**
- Builds fast lookup tables from a kwcoco dataset so we can resolve frame
- indices, image dimensions, and video IDs in O(1).
 *
- @param {Object} kwcoco - Loaded kwcoco JSON object.
- @returns {{ imageById: Map<number, Object> }} Lookup map for image metadata.
 */
export function buildKwcocoIndex(kwcoco) {
  if (!kwcoco || !Array.isArray(kwcoco.images) || !Array.isArray(kwcoco.annotations)) {
    throw new Error("Invalid kwcoco object: expected 'images' and 'annotations' arrays.");
  }

  const imageById = new Map();
  const imagesByVideo = new Map();

  for (let i = 0; i < kwcoco.images.length; i++) {
    const img = kwcoco.images[i];
    const videoId = img.video_id !== undefined && img.video_id !== null ? img.video_id : "__default__";
    if (!imagesByVideo.has(videoId)) {
      imagesByVideo.set(videoId, []);
    }
    imagesByVideo.get(videoId).push(img);
  }

  for (const [videoId, imgs] of imagesByVideo.entries()) {
    // Sort by explicit frame_index if present, otherwise by image id
    imgs.sort((a, b) => {
      const fa = Number.isFinite(a.frame_index) ? a.frame_index : a.id;
      const fb = Number.isFinite(b.frame_index) ? b.frame_index : b.id;
      return fa - fb;
    });

    imgs.forEach((img, idx) => {
      const frame = Number.isFinite(img.frame_index) ? img.frame_index : idx;
      const meta = {
        id: img.id,
        videoId,
        frame,
        width: Number.isFinite(img.width) ? img.width : null,
        height: Number.isFinite(img.height) ? img.height : null
      };
      imageById.set(img.id, meta);
    });
  }

  return { imageById };
}

/**
- Extracts centroid, area, and dimensions from a COCO bbox [x, y, w, h].
- Fallback dimensions from segmentation shape are used if image width/height
- is missing on the image metadata.
 */
function parseAnnotationGeometry(ann, imgMeta) {
  const bbox = ann.bbox;
  if (!Array.isArray(bbox) || bbox.length < 4) {
    throw new Error(`Annotation id=${ann.id} is missing a valid [x, y, w, h] bbox.`);
  }
  const [x, y, w, h] = bbox;
  const cx = x + w * 0.5;
  const cy = y + h * 0.5;
  const area = Math.max(1, w * h);

  let imgW = imgMeta?.width ?? null;
  let imgH = imgMeta?.height ?? null;
  if ((imgW === null || imgH === null) && ann.segmentation) {
    const shape = ann.segmentation.size || ann.segmentation.shape;
    if (Array.isArray(shape) && shape.length >= 2) {
      imgH = imgH ?? shape[0];
      imgW = imgW ?? shape[1];
    }
  }

  return { x, y, w, h, cx, cy, area, imgW, imgH };
}

/**
- Fits a 2D constant-velocity model (vx, vy) to a slice of observations
- using ordinary least squares (OLS) against frame index.
 *
- @param {Array<Object>} obsSlice - Sorted observations with { frame, cx, cy }.
- @returns {{ vx: number, vy: number }}
 */
function fitLinearVelocity(obsSlice) {
  const n = obsSlice.length;
  if (n < 2) return { vx: 0, vy: 0 };

  let sumT = 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i++) {
    sumT += obsSlice[i].frame;
    sumX += obsSlice[i].cx;
    sumY += obsSlice[i].cy;
  }
  const meanT = sumT / n;
  const meanX = sumX / n;
  const meanY = sumY / n;

  let denom = 0;
  let numX = 0;
  let numY = 0;
  for (let i = 0; i < n; i++) {
    const dt = obsSlice[i].frame - meanT;
    denom += dt * dt;
    numX += dt * (obsSlice[i].cx - meanX);
    numY += dt * (obsSlice[i].cy - meanY);
  }

  if (denom < 1e-9) return { vx: 0, vy: 0 };
  return { vx: numX / denom, vy: numY / denom };
}

/**
- Checks whether an observation lies within `margin` pixels of any image edge
- and returns the outward unit normal(s) for each nearby border.
 */
function getBorderProximity(obs, margin) {
  if (margin <= 0 || obs.imgW === null || obs.imgH === null) {
    return { nearBorder: false, nearLeft: false, nearRight: false, nearTop: false, nearBottom: false };
  }
  const nearLeft = obs.x <= margin;
  const nearRight = obs.x + obs.w >= obs.imgW - margin;
  const nearTop = obs.y <= margin;
  const nearBottom = obs.y + obs.h >= obs.imgH - margin;
  return {
    nearBorder: nearLeft || nearRight || nearTop || nearBottom,
    nearLeft,
    nearRight,
    nearTop,
    nearBottom
  };
}

/**
- Evaluates whether a velocity vector (vx, vy) points outward across any
- border that the observation is currently near.
 */
function isMovingOutward(borderInfo, vx, vy, minOutwardSpeed) {
  if (!borderInfo.nearBorder) return false;
  if (borderInfo.nearLeft && -vx >= minOutwardSpeed) return true;
  if (borderInfo.nearRight && vx >= minOutwardSpeed) return true;
  if (borderInfo.nearTop && -vy >= minOutwardSpeed) return true;
  if (borderInfo.nearBottom && vy >= minOutwardSpeed) return true;
  return false;
}

/**
- Evaluates whether a velocity vector (vx, vy) points inward from any
- border that the observation is currently near.
 */
function isMovingInward(borderInfo, vx, vy, minInwardSpeed) {
  if (!borderInfo.nearBorder) return false;
  if (borderInfo.nearLeft && vx >= minInwardSpeed) return true;
  if (borderInfo.nearRight && -vx >= minInwardSpeed) return true;
  if (borderInfo.nearTop && vy >= minInwardSpeed) return true;
  if (borderInfo.nearBottom && -vy >= minInwardSpeed) return true;
  return false;
}

/**
- Computes summary metadata (start/end frames, border flags) for a tracklet.
 */
function finalizeTracklet(trackletId, originalTrackId, videoId, observations, params) {
  const n = observations.length;
  const first = observations[0];
  const last = observations[n - 1];

  const win = Math.max(2, Math.min(params.relinkWindowFrames, n));
  const headVel = fitLinearVelocity(observations.slice(0, win));
  const tailVel = fitLinearVelocity(observations.slice(n - win));

  const startBorder = getBorderProximity(first, params.borderMargin);
  const endBorder = getBorderProximity(last, params.borderMargin);

  // Flag border exit if last point is near the edge and moving outward
  // (or if tracklet has length 1 and is already sitting on the border).
  const exitedBorder = endBorder.nearBorder && (
    n === 1 || isMovingOutward(endBorder, tailVel.vx, tailVel.vy, params.borderExitMinOutwardSpeed)
  );
  const enteredBorder = startBorder.nearBorder && (
    n === 1 || isMovingInward(startBorder, headVel.vx, headVel.vy, params.borderExitMinOutwardSpeed)
  );

  // Majority category_id across observations
  const catCounts = new Map();
  let bestCat = first.ann.category_id;
  let bestCount = 0;
  for (let i = 0; i < n; i++) {
    const c = observations[i].ann.category_id;
    const cnt = (catCounts.get(c) || 0) + 1;
    catCounts.set(c, cnt);
    if (cnt > bestCount) {
      bestCount = cnt;
      bestCat = c;
    }
  }

  return {
    trackletId,
    originalTrackId,
    videoId,
    categoryId: bestCat,
    startFrame: first.frame,
    endFrame: last.frame,
    exitedBorder,
    enteredBorder,
    observations
  };
}

// ============================================================================
// 3. Stage 1: Tracklet Splitting
// ============================================================================

/**
- Splits existing kwcoco tracks into clean, physically plausible tracklets.
 *
- Split triggers between consecutive observations (prev -> curr):
-   1. Temporal gap > `maxGapFrames` (or duplicate/non-increasing frame)
-   2. Centroid speed `dist / dt` > `maxVelocity`
-   3. Area jump ratio `max(a1, a2) / min(a1, a2)` > `maxAreaRatio`
-   4. Border-exit rule: `prev` was near the image border moving outward,
-      followed by a gap (`dt > 1`), and `curr` reappears in the interior.
 *
- @param {Object} kwcoco - Loaded kwcoco dataset.
- @param {Object} [userParams] - Partial overrides for `DEFAULT_PARAMS`.
- @param {Object} [index] - Optional precomputed result of `buildKwcocoIndex`.
- @returns {{ tracklets: Array<Object>, untrackedAnnotations: Array<Object>, stats: Object }}
 */
export function splitTracklets(kwcoco, userParams = {}, index = null) {
  const params = { ...DEFAULT_PARAMS, ...userParams };
  const idx = index || buildKwcocoIndex(kwcoco);

  // Group annotations by (videoId, track_id)
  const trackGroups = new Map();
  const untrackedAnnotations = [];

  for (let i = 0; i < kwcoco.annotations.length; i++) {
    const ann = kwcoco.annotations[i];
    if (ann.track_id === undefined || ann.track_id === null) {
      untrackedAnnotations.push(ann);
      continue;
    }
    const imgMeta = idx.imageById.get(ann.image_id);
    if (!imgMeta) {
      untrackedAnnotations.push(ann);
      continue;
    }
    const geom = parseAnnotationGeometry(ann, imgMeta);
    const key = `${imgMeta.videoId}::${ann.track_id}`;
    if (!trackGroups.has(key)) {
      trackGroups.set(key, {
        videoId: imgMeta.videoId,
        originalTrackId: ann.track_id,
        obs: []
      });
    }
    trackGroups.get(key).obs.push({
      ann,
      frame: imgMeta.frame,
      imageId: ann.image_id,
      ...geom
    });
  }

  const tracklets = [];
  let nextTrackletId = 1;
  let splitCount = 0;
  let borderExitSplits = 0;

  for (const group of trackGroups.values()) {
    // Sort chronologically by frame
    group.obs.sort((a, b) => a.frame - b.frame);

    let current = [group.obs[0]];

    for (let i = 1; i < group.obs.length; i++) {
      const prev = current[current.length - 1];
      const curr = group.obs[i];
      const dt = curr.frame - prev.frame;

      let shouldSplit = false;
      let isBorderExitSplit = false;

      if (dt <= 0 || dt > params.maxGapFrames) {
        shouldSplit = true;
      } else {
        // 1. Velocity gate
        const dist = Math.hypot(curr.cx - prev.cx, curr.cy - prev.cy);
        const speed = dist / dt;
        if (speed > params.maxVelocity) {
          shouldSplit = true;
        }

        // 2. Area continuity gate
        if (!shouldSplit) {
          const areaRatio = Math.max(curr.area, prev.area) / Math.min(curr.area, prev.area);
          if (areaRatio > params.maxAreaRatio) {
            shouldSplit = true;
          }
        }

        // 3. Border-exit-to-interior rule
        if (!shouldSplit && dt > 1 && params.borderMargin > 0) {
          const prevBorder = getBorderProximity(prev, params.borderMargin);
          const currBorder = getBorderProximity(curr, params.borderMargin);
          if (prevBorder.nearBorder && !currBorder.nearBorder) {
            const win = Math.min(current.length, params.relinkWindowFrames);
            const vel = fitLinearVelocity(current.slice(current.length - win));
            if (current.length === 1 || isMovingOutward(prevBorder, vel.vx, vel.vy, params.borderExitMinOutwardSpeed)) {
              shouldSplit = true;
              isBorderExitSplit = true;
            }
          }
        }
      }

      if (shouldSplit) {
        tracklets.push(
          finalizeTracklet(nextTrackletId++, group.originalTrackId, group.videoId, current, params)
        );
        current = [curr];
        splitCount++;
        if (isBorderExitSplit) borderExitSplits++;
      } else {
        current.push(curr);
      }
    }

    if (current.length > 0) {
      tracklets.push(
        finalizeTracklet(nextTrackletId++, group.originalTrackId, group.videoId, current, params)
      );
    }
  }

  return {
    tracklets,
    untrackedAnnotations,
    stats: {
      inputTracks: trackGroups.size,
      splitTracklets: tracklets.length,
      splitsPerformed: splitCount,
      borderExitSplits
    }
  };
}

// ============================================================================
// 4. Exact O(N^3) Hungarian Algorithm (Shortest Augmenting Paths)
// ============================================================================

/**
- Solves the linear sum assignment problem (minimum total cost) for a square
- or rectangular cost matrix using the Jonker-Volgenant / Kuhn-Munkres
- potential formulation.
 *
- @param {Array<Float64Array|Array<number>>} costMatrix - R x C matrix of finite costs.
- @returns {Array<[number, number]>} Array of assigned [row, col] pairs.
 */
export function solveHungarian(costMatrix) {
  const numRows = costMatrix.length;
  if (numRows === 0) return [];
  const numCols = costMatrix[0].length;
  if (numCols === 0) return [];

  // Pad to square matrix of size N = max(numRows, numCols)
  const n = Math.max(numRows, numCols);
  const INF = 1e15;

  // 1-indexed arrays for standard shortest-augmenting-path formulation
  const u = new Float64Array(n + 1);
  const v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1);
  const way = new Int32Array(n + 1);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(n + 1).fill(INF);
    const used = new Uint8Array(n + 1);

    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = INF;
      let j1 = 0;

      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const c = (i0 <= numRows && j <= numCols) ? costMatrix[i0 - 1][j - 1] : 0;
        const cur = c - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }

      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignments = [];
  for (let j = 1; j <= numCols; j++) {
    const row = p[j] - 1;
    const col = j - 1;
    if (row >= 0 && row < numRows) {
      assignments.push([row, col]);
    }
  }
  return assignments;
}

// ============================================================================
// 5. Stage 2: Bidirectional Motion + Hungarian Re-linking
// ============================================================================

/**
- Computes the bidirectional motion + size continuity cost of linking
- tracklet A (ending earlier) to tracklet B (starting later).
- Returns Infinity if the pair violates hard constraints.
 */
function computePairwiseLinkCost(trackletA, trackletB, velA, velB, params) {
  const dt = trackletB.startFrame - trackletA.endFrame;
  if (dt <= 0 || dt > params.relinkMaxGap) return Infinity;

  if (params.relinkCategoryStrict && trackletA.categoryId !== trackletB.categoryId) {
    return Infinity;
  }

  // Prevent an exited-border fish from re-linking to a fish in the interior
  if (!params.relinkAllowBorderReentry && trackletA.exitedBorder && !trackletB.enteredBorder) {
    return Infinity;
  }

  const obsA = trackletA.observations[trackletA.observations.length - 1];
  const obsB = trackletB.observations[0];

  // Hard velocity & area plausibility check across the gap
  const rawDist = Math.hypot(obsB.cx - obsA.cx, obsB.cy - obsA.cy);
  if (rawDist / dt > params.maxVelocity) return Infinity;

  const areaRatio = Math.max(obsA.area, obsB.area) / Math.min(obsA.area, obsB.area);
  if (areaRatio > params.maxAreaRatio) return Infinity;

  // Forward extrapolation of A to B's start frame
  const predBx = obsA.cx + velA.vx * dt;
  const predBy = obsA.cy + velA.vy * dt;
  const forwardErr = Math.hypot(predBx - obsB.cx, predBy - obsB.cy);

  // Backward extrapolation of B to A's end frame
  const predAx = obsB.cx - velB.vx * dt;
  const predAy = obsB.cy - velB.vy * dt;
  const backwardErr = Math.hypot(predAx - obsA.cx, predAy - obsA.cy);

  // Symmetric bidirectional error + log-area dissimilarity
  const motionCost = 0.5 * (forwardErr + backwardErr);
  const areaCost = params.relinkAreaWeight * Math.abs(Math.log(obsB.area / obsA.area));

  return motionCost + areaCost;
}

/**
- Globally re-links fragmented tracklets per video using bidirectional
- constant-velocity extrapolation and the Hungarian algorithm.
 *
- Because valid edges strictly increase in time (a DAG), using an N x N
- cost matrix capped at `relinkMaxCost` is mathematically equivalent to
- minimum-cost matching with an explicit "leave unmatched" cost of
- `relinkMaxCost`, and directly yields disjoint chains (A -> B -> C).
 *
- @param {Array<Object>} tracklets - Output tracklets from `splitTracklets`.
- @param {Object} [userParams] - Partial overrides for `DEFAULT_PARAMS`.
- @returns {{ tracklets: Array<Object>, stats: Object }}
 */
export function relinkTracklets(tracklets, userParams = {}) {
  const params = { ...DEFAULT_PARAMS, ...userParams };

  // Group tracklets by videoId
  const byVideo = new Map();
  for (let i = 0; i < tracklets.length; i++) {
    const t = tracklets[i];
    if (!byVideo.has(t.videoId)) byVideo.set(t.videoId, []);
    byVideo.get(t.videoId).push(t);
  }

  const mergedTracklets = [];
  let nextId = 1;
  let linksMade = 0;

  for (const [videoId, videoTracklets] of byVideo.entries()) {
    const n = videoTracklets.length;
    if (n === 0) continue;

    // Precompute endpoint velocities for each tracklet
    const headVels = new Array(n);
    const tailVels = new Array(n);
    for (let i = 0; i < n; i++) {
      const obs = videoTracklets[i].observations;
      const w = Math.max(2, Math.min(params.relinkWindowFrames, obs.length));
      headVels[i] = fitLinearVelocity(obs.slice(0, w));
      tailVels[i] = fitLinearVelocity(obs.slice(obs.length - w));
    }

    // Build N x N cost matrix capped at relinkMaxCost
    const cap = params.relinkMaxCost;
    const costMatrix = new Array(n);
    for (let i = 0; i < n; i++) {
      const row = new Float64Array(n);
      row.fill(cap);
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const c = computePairwiseLinkCost(
          videoTracklets[i],
          videoTracklets[j],
          tailVels[i],
          headVels[j],
          params
        );
        if (c < cap) {
          row[j] = c;
        }
      }
      costMatrix[i] = row;
    }

    // Solve global assignment
    const assignments = solveHungarian(costMatrix);

    // Extract accepted directed links (cost strictly below cap)
    const nextOf = new Int32Array(n).fill(-1);
    const hasPred = new Uint8Array(n);
    for (let k = 0; k < assignments.length; k++) {
      const [i, j] = assignments[k];
      if (costMatrix[i][j] < cap) {
        nextOf[i] = j;
        hasPred[j] = 1;
        linksMade++;
      }
    }

    // Stitch chains starting from every tracklet without a predecessor
    const visited = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      if (hasPred[i] || visited[i]) continue;

      const combinedObs = [];
      let cur = i;
      const origId = videoTracklets[i].originalTrackId;
      while (cur !== -1 && !visited[cur]) {
        visited[cur] = 1;
        const obs = videoTracklets[cur].observations;
        for (let m = 0; m < obs.length; m++) {
          combinedObs.push(obs[m]);
        }
        cur = nextOf[cur];
      }

      combinedObs.sort((a, b) => a.frame - b.frame);
      mergedTracklets.push(
        finalizeTracklet(nextId++, origId, videoId, combinedObs, params)
      );
    }
  }

  return {
    tracklets: mergedTracklets,
    stats: {
      inputTracklets: tracklets.length,
      linksMade,
      outputTracks: mergedTracklets.length
    }
  };
}

// ============================================================================
// 6. End-to-End Pipeline Orchestrator
// ============================================================================

/**
- Runs the complete offline post-processing pipeline on a loaded kwcoco object:
-   1. `splitTracklets`
-   2. `relinkTracklets`
-   3. Filter out short orphan tracks (< `minTrackletLength`)
-   4. Reassemble a fresh kwcoco object with updated `annotations` and `tracks`
 *
- @param {Object} kwcoco - Original kwcoco dataset (not mutated).
- @param {Object} [userParams] - Partial overrides for `DEFAULT_PARAMS`.
- @returns {{ kwcoco: Object, tracklets: Array<Object>, stats: Object }}
 */
export function postprocessKwcocoTracks(kwcoco, userParams = {}) {
  const params = { ...DEFAULT_PARAMS, ...userParams };
  const index = buildKwcocoIndex(kwcoco);

  // Stage 1: Split corrupted tracks
  const splitResult = splitTracklets(kwcoco, params, index);

  // Stage 2: Re-link fragmented tracklets
  const relinkResult = relinkTracklets(splitResult.tracklets, params);

  // Filter short orphan tracks
  const keptTracklets = [];
  let droppedTracklets = 0;
  for (let i = 0; i < relinkResult.tracklets.length; i++) {
    const t = relinkResult.tracklets[i];
    if (t.observations.length >= params.minTrackletLength) {
      keptTracklets.push(t);
    } else {
      droppedTracklets++;
    }
  }

  // Reassign clean contiguous track IDs and build output annotations/tracks
  const outAnnotations = splitResult.untrackedAnnotations.map((a) => ({ ...a }));
  const outTracks = [];

  for (let i = 0; i < keptTracklets.length; i++) {
    const finalTrackId = i + 1;
    const t = keptTracklets[i];
    t.trackletId = finalTrackId;

    outTracks.push({
      id: finalTrackId,
      name: `track_${finalTrackId}`
    });

    for (let j = 0; j < t.observations.length; j++) {
      const annCopy = {
        ...t.observations[j].ann,
        track_id: finalTrackId
      };
      outAnnotations.push(annCopy);
    }
  }

  // Keep annotations ordered cleanly by image_id then id
  outAnnotations.sort((a, b) => (a.image_id - b.image_id) || (a.id - b.id));

  const outKwcoco = {
    ...kwcoco,
    annotations: outAnnotations,
    tracks: outTracks
  };

  return {
    kwcoco: outKwcoco,
    tracklets: keptTracklets,
    stats: {
      inputTracks: splitResult.stats.inputTracks,
      splitTracklets: splitResult.stats.splitTracklets,
      splitsPerformed: splitResult.stats.splitsPerformed,
      borderExitSplits: splitResult.stats.borderExitSplits,
      linksMade: relinkResult.stats.linksMade,
      droppedTracklets,
      finalTracks: keptTracklets.length
    }
  };
}
