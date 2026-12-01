/**
- @fileoverview Offline Track Post-Processing for `kwcoco` Annotations (Browser ES Module).
 *
- ============================================================================
- Domain Context & Architectural Rationale (for future maintainers / AI sessions)
- ============================================================================
 *
- 1. Upstream Tracker & Failure Mode (SAM 3.1):
-    This module post-processes video object tracks originally produced by an
-    online tracker—specifically SAM 3.1—on underwater fish videos, including
-    BRUV (Baited Remote Underwater Video) deployments stored in `kwcoco` JSON.
 *
-    SAM 3.1's frame-to-frame mask propagation is generally high quality, EXCEPT
-    that its global-attention memory bank lacks a strict spatial motion model.
-    When a fish swims offscreen (or disappears), its appearance memory remains
-    active and can instantaneously "teleport" the track onto a visually similar
-    fish elsewhere in the frame.
 *
- 2. Design Philosophy ("Surgical, Do No Harm"):
-    Because the first-pass tracker is already strong on normal motion, we do NOT
-    want an aggressive shatter-and-rebuild pipeline. Over-splitting healthy tracks
-    creates short stubs that get discarded by `minTrackletLength` or fail to
-    re-link. Instead, Stage 1 is tuned to be conservative—only breaking tracks on
-    unmistakable physical or semantic anomalies (huge size-normalized jumps,
-    long gaps, or border-exit-to-interior teleports).
 *
- 3. Why Velocity Is Size-Normalized (Projective Geometry):
-    Underwater fish vary widely in pixel size, largely due to distance `Z` from
-    the camera. Under a pinhole camera model, both apparent size (px) and
-    apparent velocity (px/frame) scale as `1 / Z`. Dividing pixel speed by the
-    bounding-box diagonal cancels depth `Z` and measures speed in
-    **body-lengths per frame**.
-      - Bounding-box diagonal (`hypot(w, h)`) is preferred over `sqrt(w * h)`
-        because elongated fish inflate their axis-aligned box area when turning
-        to 45 degrees, whereas the diagonal stays relatively stable across rotation.
-      - A minimum pixel floor (`minVelocityFloorPx`) is paired with the relative
-        limit so very small, distant fish (10–15 px) are not over-split by 2–4 px
-        of detector/mask jitter, while large slow foreground objects automatically
-        get proportional tolerance for edge-segmentation jitter without needing
-        extra IoU heuristics.
 *
- 4. Why Re-linking Uses Diffusive Proximity (Not Constant Velocity):
-    In BRUV footage, fish mill around bait, hover, pivot 180 degrees, and dart
-    erratically. A constant-velocity linear extrapolation model actively hurts
-    re-linking because a fish turning behind an occluder will be extrapolated
-    away from its true reappearance point. Therefore, Stage 2 uses a zero-velocity
-    **isotropic diffusive (random-walk) proximity model**:
-      `(rawDist / avgDiag) / sqrt(dt) + relinkTimeWeight * dt + relinkAreaWeight * |log(areaB / areaA)|`
-    Linear velocity fitting (`fitLinearVelocity`) is retained ONLY for detecting
-    outward/inward motion near image borders.
 *
- 5. Pure Algorithms Module:
-    This file intentionally contains NO UI code, slider schemas, or framework
-    dependencies. The host UI imports this module and manages parameter controls.
-    All exported functions are pure with respect to the input `kwcoco` object
-    (original annotations are never mutated in place).
 */

// ============================================================================
// Type Definitions
// ============================================================================

/**
- Configuration parameters for the post-processing pipeline.
- All fields are optional when passed as overrides; omitted fields fall back
- to {@link DEFAULT_PARAMS}.
 *
- @typedef {Object} PostprocessParams
 *
- @property {boolean} splitEnabled
-   Master toggle for Stage 1 (`splitTracklets`). When `false`, existing tracks
-   are still wrapped into `Tracklet` objects so Stage 2 (`relinkTracklets`) can
-   run standalone (useful for stitching upstream breaks without splitting).
- @property {number} maxRelVelocity
-   Maximum plausible centroid speed in **bounding-box diagonals per frame**
-   (body-lengths/frame) for Stage 1 splitting.
- @property {number} minVelocityFloorPx
-   Absolute minimum allowed speed in **pixels per frame** for Stage 1 splitting.
-   Prevents tiny, distant detections (e.g., 10–15 px) from being over-split by
-   a few pixels of bounding-box jitter. Effective speed ceiling is
-   `Math.max(maxRelVelocity * avgDiag, minVelocityFloorPx)`.
- @property {number} maxGapFrames
-   Hard-split a track if the frame gap `dt` between consecutive observations
-   exceeds this value (or if `dt <= 0`).
- @property {number} maxAreaRatio
-   Maximum allowed bounding-box area ratio `max(a1, a2) / min(a1, a2)` across
-   a step in Stage 1. Kept relatively loose by default so partial occlusions
-   or cropping do not fragment valid tracks.
- @property {number} borderMargin
-   Distance in pixels from any image edge considered "near the border" for
-   border-exit/entry checks. Set to `0` to disable border logic completely.
- @property {number} borderExitMinOutwardSpeed
-   Minimum outward velocity component (px/frame) required near a border to
-   classify a tracklet end as an intentional exit (or start as an entry).
- @property {number} borderVelocityWindow
-   Number of observations at the head/tail of a tracklet used for OLS linear
-   velocity estimation when evaluating border entry/exit direction.
- @property {number} minTrackletLength
-   Minimum number of observations required for a final track to be kept.
-   Applied *after* re-linking so valid short fragments have a chance to merge
-   before orphan filtering.
 *
- @property {boolean} relinkEnabled
-   Master toggle for Stage 2 (`relinkTracklets`). When `false`, tracklets pass
-   through untouched (useful for surgical split-only cleanup).
- @property {number} relinkMaxRelVelocity
-   Maximum plausible centroid speed in **bounding-box diagonals per frame**
-   (body-lengths/frame) for Stage 2 re-linking hard gating.
- @property {number} relinkMinVelocityFloorPx
-   Absolute minimum allowed speed in **pixels per frame** for Stage 2 re-linking
-   hard gating.
- @property {number} relinkMaxAreaRatio
-   Maximum allowed bounding-box area ratio `max(a1, a2) / min(a1, a2)` across
-   a re-link gap in Stage 2.
- @property {number} relinkMaxGap
-   Maximum frame gap `dt` allowed when considering a directed link `A -> B`.
- @property {number} relinkMaxCost
-   Scale-free cost ceiling for the Hungarian assignment matrix. Pairs with cost
-   `>= relinkMaxCost` will never be linked; acts as the implicit "leave
-   unmatched" cost in the DAG matching formulation.
- @property {number} relinkTimeWeight
-   Per-frame penalty (`relinkTimeWeight * dt`) added to the re-link cost so the
-   solver prefers shorter temporal gaps when spatial distances are comparable.
- @property {number} relinkAreaWeight
-   Weight on `|log(areaB / areaA)|` in the re-link cost. Helps prevent large
-   foreground fish from linking to small background fish milling nearby.
- @property {boolean} relinkCategoryStrict
-   If `true`, only tracklets with matching majority `category_id` may be linked.
- @property {boolean} relinkAllowBorderReentry
-   If `false`, blocks a tracklet that exited through an image border from
-   re-linking to a tracklet that begins in the frame interior—directly
-   preventing SAM memory-bank teleports from exited fish to interior fish.
 */

/**
- Precomputed metadata for a single `kwcoco` image.
 *
- @typedef {Object} KwcocoImageMeta
- @property {number} id - Image ID (`img.id`).
- @property {number|string} videoId - Video ID (`img.video_id`), or `"__default__"` if absent.
- @property {number} frame - Monotonic frame index within the video.
- @property {number|null} width - Image width in pixels, if known.
- @property {number|null} height - Image height in pixels, if known.
 */

/**
- Fast O(1) lookup index built from a `kwcoco` dataset.
 *
- @typedef {Object} KwcocoIndex
- @property {Map<number, KwcocoImageMeta>} imageById - Map from `image_id` to metadata.
 */

/**
- Enriched single-frame detection belonging to a track or tracklet.
 *
- @typedef {Object} TrackObservation
- @property {Object} ann - Reference to the original `kwcoco` annotation (not mutated).
- @property {number} frame - Frame index resolved from `KwcocoIndex`.
- @property {number} imageId - `ann.image_id`.
- @property {number} x - Bounding-box left coordinate (px).
- @property {number} y - Bounding-box top coordinate (px).
- @property {number} w - Bounding-box width (px).
- @property {number} h - Bounding-box height (px).
- @property {number} cx - Bounding-box center X (px).
- @property {number} cy - Bounding-box center Y (px).
- @property {number} area - Bounding-box area `max(1, w * h)` (px^2).
- @property {number} diag - Bounding-box diagonal `max(1, hypot(w, h))` (px).
- @property {number|null} imgW - Resolved image width (px).
- @property {number|null} imgH - Resolved image height (px).
 */

/**
- Contiguous, chronologically sorted sequence of observations representing
- either a split fragment (after Stage 1) or a merged trajectory (after Stage 2).
 *
- @typedef {Object} Tracklet
- @property {number} trackletId - Internal ID assigned within the current stage.
- @property {number|string} originalTrackId - Upstream `track_id` from the first contributing fragment.
- @property {number|string} videoId - Video identifier (`"__default__"` if single-video).
- @property {number} categoryId - Majority-vote `category_id` across observations.
- @property {number} startFrame - Frame index of the first observation.
- @property {number} endFrame - Frame index of the last observation.
- @property {boolean} exitedBorder - True if the tracklet ended near a border moving outward.
- @property {boolean} enteredBorder - True if the tracklet started near a border moving inward.
- @property {Array<TrackObservation>} observations - Chronologically sorted observations.
 */

// ============================================================================
// 1. Default Parameters
// ============================================================================

/**
- Default hyperparameters calibrated for scale-free (body-length) gating and
- BRUV-style diffusive re-linking.
 *
- @type {Readonly<PostprocessParams>}
 */
export const DEFAULT_PARAMS = Object.freeze({
  // --- Stage 1: Tracklet Splitting ---
  splitEnabled: true,             // Toggle Stage 1 tracklet splitting
  maxRelVelocity: 2.0,            // Max centroid speed (bbox diagonals / frame)
  minVelocityFloorPx: 25,         // Minimum allowed speed (px / frame) for tiny detections
  maxGapFrames: 30,               // Hard-split if frame gap exceeds this
  maxAreaRatio: 3.5,              // Max ratio max(a1,a2)/min(a1,a2) between steps
  borderMargin: 30,               // Distance (px) from image edge considered "border"
  borderExitMinOutwardSpeed: 1.0, // Min outward velocity (px/frame) to flag border exit
  borderVelocityWindow: 5,        // Endpoint frames used to estimate border exit/entry velocity
  minTrackletLength: 3,           // Drop final tracks with fewer observations than this

  // --- Stage 2: Proximity + Hungarian Re-linking ---
  relinkEnabled: true,            // Toggle Stage 2 tracklet re-linking
  relinkMaxRelVelocity: 1.5,      // Max centroid speed (bbox diagonals / frame) across a re-link gap
  relinkMinVelocityFloorPx: 25,   // Minimum allowed speed (px / frame) across a re-link gap
  relinkMaxAreaRatio: 2.5,        // Max ratio max(a1,a2)/min(a1,a2) across a re-link gap
  relinkMaxGap: 25,               // Max frame gap allowed to re-link two tracklets
  relinkMaxCost: 2.5,             // Scale-free cost ceiling; pairs above this will not be linked
  relinkTimeWeight: 0.05,         // Per-frame gap penalty added to re-link cost
  relinkAreaWeight: 1.0,          // Weight on |log(areaB / areaA)| in the cost matrix
  relinkCategoryStrict: true,     // Only re-link tracklets with matching category_id
  relinkAllowBorderReentry: false // If false, block exited-border -> interior re-links
});

// ============================================================================
// 2. kwcoco Indexing & Geometry Helpers
// ============================================================================

/**
- Builds fast O(1) lookup tables from a `kwcoco` dataset to resolve frame
- indices, image dimensions, and video IDs for every annotation.
 *
- Design notes:
- - Images are grouped by `video_id` (defaulting to `"__default__"` for
-   single-video datasets) so tracks from different videos never interact.
- - Within each video, images are sorted by `frame_index` when present, falling
-   back to `img.id` to guarantee deterministic chronological ordering.
 *
- @param {Object} kwcoco - Loaded `kwcoco` JSON object with `images` and `annotations`.
- @returns {KwcocoIndex} Lookup index mapping `image_id` -> {@link KwcocoImageMeta}.
- @throws {Error} If `kwcoco` does not contain `images` and `annotations` arrays.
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
- Extracts centroid, area, bounding-box diagonal, and image dimensions from a
- COCO-format annotation (`bbox: [x, y, w, h]`).
 *
- Design notes:
- - `diag = Math.max(1, Math.hypot(w, h))` is used as our primary scale metric
-   because it is far more rotation-invariant for elongated fish than `sqrt(w * h)`.
- - If `width`/`height` are absent on the `kwcoco` image entry, we fall back to
-   `ann.segmentation.size` or `ann.segmentation.shape` (which follow `[H, W]` order).
 *
- @param {Object} ann - Raw `kwcoco` annotation object.
- @param {KwcocoImageMeta} imgMeta - Resolved metadata for `ann.image_id`.
- @returns {{
-   x: number, y: number, w: number, h: number,
-   cx: number, cy: number, area: number, diag: number,
-   imgW: number|null, imgH: number|null
- }} Parsed geometric quantities.
- @throws {Error} If `ann.bbox` is missing or malformed.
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
  const diag = Math.max(1, Math.hypot(w, h));

  let imgW = imgMeta?.width ?? null;
  let imgH = imgMeta?.height ?? null;
  if ((imgW === null || imgH === null) && ann.segmentation) {
    const shape = ann.segmentation.size || ann.segmentation.shape;
    if (Array.isArray(shape) && shape.length >= 2) {
      imgH = imgH ?? shape[0];
      imgW = imgW ?? shape[1];
    }
  }

  return { x, y, w, h, cx, cy, area, diag, imgW, imgH };
}

/**
- Computes the maximum plausible centroid speed (px/frame) between two
- observations using depth-invariant size scaling plus a pixel noise floor.
 *
- Design rationale:
- - Uses the symmetric average diagonal `0.5 * (obsA.diag + obsB.diag)` so a
-   single noisy/cropped frame does not dominate the denominator.
- - Combines `maxRelVelocity * avgDiag` (handles large slow foreground objects
-   whose mask-edge jitter can shift centroids by 40–60 px without moving far)
-   with `minVelocityFloorPx` (prevents 10–15 px distant fish from splitting on
-   normal 2–4 px detector jitter).
- - Used by both Stage 1 (`splitTracklets`) and Stage 2 (`computePairwiseLinkCost`)
-   with their respective velocity/floor thresholds.
 *
- @param {TrackObservation} obsA - Earlier observation.
- @param {TrackObservation} obsB - Later observation.
- @param {number} maxRelVelocity - Speed ceiling in bbox diagonals per frame.
- @param {number} minVelocityFloorPx - Minimum allowed speed in pixels per frame.
- @returns {number} Maximum allowed centroid speed in pixels per frame.
 */
function getAllowedSpeed(obsA, obsB, maxRelVelocity, minVelocityFloorPx) {
  const avgDiag = 0.5 * (obsA.diag + obsB.diag);
  return Math.max(maxRelVelocity * avgDiag, minVelocityFloorPx);
}

/**
- Fits a 2D linear velocity `(vx, vy)` in pixels/frame to a slice of
- observations using ordinary least squares (OLS) against frame index.
 *
- Design note:
- This is intentionally ONLY used to determine whether a tracklet is moving
- outward/inward near an image border. It is NOT used for re-linking
- extrapolation because fish in BRUV videos turn and mill too nonlinearly.
 *
- @param {Array<TrackObservation>} obsSlice - Chronologically sorted observations.
- @returns {{ vx: number, vy: number }} Estimated velocity vector (px/frame).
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
- Checks whether an observation's bounding box lies within `margin` pixels of
- any image edge.
 *
- Note: Returns all-false if `margin <= 0` or if image dimensions could not be
- resolved, cleanly disabling border rules when unavailable.
 *
- @param {TrackObservation} obs - Observation to test.
- @param {number} margin - Border proximity threshold in pixels.
- @returns {{
-   nearBorder: boolean,
-   nearLeft: boolean,
-   nearRight: boolean,
-   nearTop: boolean,
-   nearBottom: boolean
- }} Flags indicating proximity to each image edge.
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
- Evaluates whether a velocity vector `(vx, vy)` points outward across any
- image border that the observation is currently near.
 *
- @param {{ nearBorder: boolean, nearLeft: boolean, nearRight: boolean, nearTop: boolean, nearBottom: boolean }} borderInfo
- @param {number} vx - Horizontal velocity (px/frame, positive = right).
- @param {number} vy - Vertical velocity (px/frame, positive = down).
- @param {number} minOutwardSpeed - Minimum outward component (px/frame).
- @returns {boolean} True if moving outward across a nearby border.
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
- Evaluates whether a velocity vector `(vx, vy)` points inward from any
- image border that the observation is currently near.
 *
- @param {{ nearBorder: boolean, nearLeft: boolean, nearRight: boolean, nearTop: boolean, nearBottom: boolean }} borderInfo
- @param {number} vx - Horizontal velocity (px/frame, positive = right).
- @param {number} vy - Vertical velocity (px/frame, positive = down).
- @param {number} minInwardSpeed - Minimum inward component (px/frame).
- @returns {boolean} True if moving inward from a nearby border.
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
- Wraps a chronologically sorted list of observations into a {@link Tracklet}
- with precomputed temporal bounds, majority `category_id`, and border
- entry/exit flags.
 *
- @param {number} trackletId - Unique ID for this tracklet.
- @param {number|string} originalTrackId - Upstream `track_id`.
- @param {number|string} videoId - Video ID.
- @param {Array<TrackObservation>} observations - Non-empty sorted observations.
- @param {PostprocessParams} params - Active pipeline parameters.
- @returns {Tracklet} Finalized tracklet object.
 */
function finalizeTracklet(trackletId, originalTrackId, videoId, observations, params) {
  const n = observations.length;
  const first = observations[0];
  const last = observations[n - 1];

  const win = Math.max(2, Math.min(params.borderVelocityWindow, n));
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

  // Majority category_id across observations (handles occasional per-frame class flicker)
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
- Splits existing `kwcoco` tracks into clean, physically plausible tracklets.
 *
- Split triggers evaluated between consecutive observations (`prev -> curr`):
- 1. **Temporal gap:** `dt <= 0` (duplicate/overlapping frame) or `dt > maxGapFrames`.
- 2. **Size-normalized velocity:** `dist / dt > getAllowedSpeed(prev, curr, params)`,
-    catching cross-screen SAM teleports while staying scale-invariant across
-    foreground/background fish depths.
- 3. **Area continuity:** `max(a1, a2) / min(a1, a2) > maxAreaRatio`, catching
-    abrupt switches between differently sized individuals.
- 4. **Border-exit-to-interior jump:** `prev` was near an image border moving
-    outward, followed by a gap (`dt > 1`), and `curr` reappears in the interior.
 *
- If `params.splitEnabled` is `false`, no splits are performed, but upstream
- tracks are still converted into {@link Tracklet} objects so Stage 2 can run.
 *
- @param {Object} kwcoco - Loaded `kwcoco` dataset (not mutated).
- @param {Partial<PostprocessParams>} [userParams={}] - Partial overrides for {@link DEFAULT_PARAMS}.
- @param {KwcocoIndex|null} [index=null] - Optional precomputed result of {@link buildKwcocoIndex}.
- @returns {{
-   tracklets: Array<Tracklet>,
-   untrackedAnnotations: Array<Object>,
-   stats: {
-     inputTracks: number,
-     splitTracklets: number,
-     splitsPerformed: number,
-     borderExitSplits: number
-   }
- }} Split tracklets, passthrough untracked annotations, and diagnostic counts.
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

    if (!params.splitEnabled) {
      tracklets.push(
        finalizeTracklet(nextTrackletId++, group.originalTrackId, group.videoId, group.obs, params)
      );
      continue;
    }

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
        // 1. Size-normalized velocity gate with pixel noise floor
        const dist = Math.hypot(curr.cx - prev.cx, curr.cy - prev.cy);
        const speed = dist / dt;
        if (speed > getAllowedSpeed(prev, curr, params.maxRelVelocity, params.minVelocityFloorPx)) {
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
            const win = Math.min(current.length, params.borderVelocityWindow);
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
- or rectangular cost matrix using the exact `O(N^3)` Jonker–Volgenant /
- Kuhn–Munkres shortest-augmenting-path formulation.
 *
- Design notes:
- - Zero external dependencies so the module runs directly in the browser.
- - Rectangular matrices are implicitly padded to `N = max(numRows, numCols)`
-   with zero-cost dummy entries; only assignments within `[0..numRows-1] x
-   [0..numCols-1]` are returned.
- - All entries in `costMatrix` must be finite numbers (in Stage 2, disallowed
-   links are capped at `relinkMaxCost` rather than `Infinity`).
 *
- @param {Array<Float64Array|Array<number>>} costMatrix - `R x C` matrix of finite costs.
- @returns {Array<[number, number]>} Optimal `[row, col]` assignment pairs.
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
// 5. Stage 2: Proximity + Hungarian Re-linking
// ============================================================================

/**
- Computes the scale-free cost of linking `trackletA` (ending earlier) to
- `trackletB` (starting later), or returns `Infinity` if any hard constraint
- is violated.
 *
- Hard gates (return `Infinity`):
- - Temporal ordering & gap bound: `1 <= dt <= relinkMaxGap` (prevents linking
-   overlapping tracklets, enforcing a strict cannot-link constraint in time).
- - Category match (when `relinkCategoryStrict` is `true`).
- - Border re-entry rule (when `relinkAllowBorderReentry` is `false`, blocks
-   `exitedBorder -> !enteredBorder` links).
- - Physical speed ceiling: `rawDist / dt <= getAllowedSpeed(obsA, obsB, params.relinkMaxRelVelocity, params.relinkMinVelocityFloorPx)`.
- - Size continuity ceiling: `max(areaA, areaB) / min(areaA, areaB) <= relinkMaxAreaRatio`.
 *
- Soft cost breakdown (all scale-free):
- 1. **Diffusive spatial cost:** `(rawDist / avgDiag) / Math.sqrt(dt)`.
-    Models an isotropic 2D random walk (no constant-velocity assumption),
-    appropriate for BRUV scenes where fish mill, hover, and reverse direction.
-    Dividing by `sqrt(dt)` reflects that diffusive spread grows as `O(sqrt(dt))`.
- 2. **Time-gap penalty:** `relinkTimeWeight * dt`.
-    Breaks ties in favor of shorter temporal gaps when distances are similar.
- 3. **Size continuity cost:** `relinkAreaWeight * Math.abs(Math.log(obsB.area / obsA.area))`.
-    Symmetric log-ratio penalty separating large foreground fish from small
-    background fish occupying similar 2D image coordinates.
 *
- @param {Tracklet} trackletA - Candidate predecessor tracklet.
- @param {Tracklet} trackletB - Candidate successor tracklet.
- @param {PostprocessParams} params - Active pipeline parameters.
- @returns {number} Non-negative finite link cost, or `Infinity` if disallowed.
 */
function computePairwiseLinkCost(trackletA, trackletB, params) {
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

  // Hard size-normalized velocity & area plausibility checks across the gap
  const rawDist = Math.hypot(obsB.cx - obsA.cx, obsB.cy - obsA.cy);
  if (rawDist / dt > getAllowedSpeed(obsA, obsB, params.relinkMaxRelVelocity, params.relinkMinVelocityFloorPx)) {
    return Infinity;
  }

  const areaRatio = Math.max(obsA.area, obsB.area) / Math.min(obsA.area, obsB.area);
  if (areaRatio > params.relinkMaxAreaRatio) return Infinity;
  const avgDiag = 0.5 * (obsA.diag + obsB.diag);
  const normDist = rawDist / Math.max(avgDiag, 1);
  const spatialCost = normDist / Math.sqrt(dt);

  // Per-frame gap penalty + symmetric log-area dissimilarity
  const timeCost = params.relinkTimeWeight * dt;
  const areaCost = params.relinkAreaWeight * Math.abs(Math.log(obsB.area / obsA.area));

  return spatialCost + timeCost + areaCost;
}

/**
- Globally re-links fragmented tracklets per video using an isotropic diffusive
- proximity cost and the exact Hungarian algorithm.
 *
- Mathematical formulation (DAG path cover via assignment):
- - Because every valid link strictly increases in time (`endFrame_A < startFrame_B`),
-   the candidate graph is a Directed Acyclic Graph (DAG).
- - Filling an `N x N` cost matrix with a ceiling of `cap = relinkMaxCost` and
-   only writing pairwise costs strictly below `cap` is mathematically equivalent
-   to minimum-cost path cover with an explicit "leave unmatched" cost of `cap`.
- - Each tracklet gets at most one predecessor and at most one successor, so
-   following accepted links (`cost < cap`) directly yields disjoint merged
-   chains (`A -> B -> C`).
 *
- If `params.relinkEnabled` is `false`, returns the input tracklets untouched.
 *
- @param {Array<Tracklet>} tracklets - Tracklets from {@link splitTracklets}.
- @param {Partial<PostprocessParams>} [userParams={}] - Partial overrides for {@link DEFAULT_PARAMS}.
- @returns {{
-   tracklets: Array<Tracklet>,
-   stats: {
-     inputTracklets: number,
-     linksMade: number,
-     outputTracks: number
-   }
- }} Merged tracklets and linking statistics.
 */
export function relinkTracklets(tracklets, userParams = {}) {
  const params = { ...DEFAULT_PARAMS, ...userParams };

  if (!params.relinkEnabled) {
    return {
      tracklets,
      stats: {
        inputTracklets: tracklets.length,
        linksMade: 0,
        outputTracks: tracklets.length
      }
    };
  }

  // Group tracklets by videoId so cross-video links are impossible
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
- Runs the complete offline post-processing pipeline on a loaded `kwcoco` object:
- 1. {@link splitTracklets} (skipped internally if `splitEnabled === false`).
- 2. {@link relinkTracklets} (skipped internally if `relinkEnabled === false`).
- 3. Drops short orphan tracks with fewer than `minTrackletLength` observations
-    (applied *after* re-linking so valid short fragments can merge first).
- 4. Reassembles a fresh `kwcoco` object with clean, contiguous `track_id`s
-    (`1..K`), a rebuilt `tracks` table, and shallow-copied annotations sorted
-    by `(image_id, id)`.
 *
- Immutability guarantee:
- Original annotation objects in `kwcoco.annotations` are never mutated;
- untracked annotations (missing `track_id` or unresolvable `image_id`) are
- preserved as shallow copies in the output.
 *
- @param {Object} kwcoco - Original `kwcoco` dataset (not mutated).
- @param {Partial<PostprocessParams>} [userParams={}] - Partial overrides for {@link DEFAULT_PARAMS}.
- @returns {{
-   kwcoco: Object,
-   tracklets: Array<Tracklet>,
-   stats: {
-     inputTracks: number,
-     splitTracklets: number,
-     splitsPerformed: number,
-     borderExitSplits: number,
-     linksMade: number,
-     droppedTracklets: number,
-     finalTracks: number
-   }
- }} Fresh `kwcoco` dataset, surviving tracklets, and end-to-end statistics.
 */
export function postprocessKwcocoTracks(kwcoco, userParams = {}) {
  const params = { ...DEFAULT_PARAMS, ...userParams };
  const index = buildKwcocoIndex(kwcoco);

  // Stage 1: Split corrupted tracks
  const splitResult = splitTracklets(kwcoco, params, index);

  // Stage 2: Re-link fragmented tracklets
  const relinkResult = relinkTracklets(splitResult.tracklets, params);

  // Filter short orphan tracks after re-linking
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
