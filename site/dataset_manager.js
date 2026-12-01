import { removeSmallRegions, decodeCroppedRle, computeTightBbox } from './mask_postprocess.js';
import {
  DEFAULT_PARAMS as DEFAULT_TRACK_PARAMS,
  buildKwcocoIndex,
  splitTracklets,
  relinkTracklets
} from './track_postprocess.js';

export const DEFAULT_PALETTE = [
  '#E41A1C', '#377EB8', '#4DAF4A', '#984EA3',
  '#FF7F00', '#FFFF33', '#A65628', '#F781BF',
  '#66C2A5', '#FC8D62', '#8DA0CB', '#E78AC3',
  '#A6D854', '#FFD92F', '#E5C494',
  '#1B9E77', '#D95F02', '#7570B3', '#E7298A',
  '#66A61E', '#E6AB02', '#A6761D',
  '#A6CEE3', '#1F78B4', '#B2DF8A', '#33A02C',
  '#FB9A99', '#E31A1C', '#FDBF6F', '#CAB2D6', '#6A3D9A'
];

/**
 * Checks whether an annotation's segmentation field contains drawable data
 * (RLE counts, MSCOCO polygon arrays, or KWCOCO exterior/interiors polygons).
 */
export function isValidSegmentation(seg) {
  if (!seg) return false;
  if (Array.isArray(seg)) return seg.length > 0;
  if (typeof seg === 'object') {
    if (seg.counts !== undefined) {
      return Array.isArray(seg.counts) ? seg.counts.length > 0 : String(seg.counts).length > 0;
    }
    if (Array.isArray(seg.exterior)) return seg.exterior.length > 0;
  }
  return false;
}

/**
 * Decodes a COCO compressed RLE string (LEB128) into an array of run lengths.
 */
export function decodeCompressedRLE(rleString) {
  const counts = [];
  let p = 0;
  const len = rleString.length;
  while (p < len) {
    let x = 0;
    let k = 0;
    let more = 1;
    while (more && p < len) {
      const c = rleString.charCodeAt(p) - 48;
      x |= (c & 0x1f) << (5 * k);
      more = c & 0x20;
      p++;
      k++;
      if (!more && (c & 0x10)) {
        x |= -1 << (5 * k);
      }
    }
    if (counts.length > 2) {
      x += counts[counts.length - 2];
    }
    counts.push(x);
  }
  return counts;
}

/**
 * Calculates IoU (Intersection over Union) between two COCO boxes [x, y, w, h].
 */
export function calculateIoU(boxA, boxB) {
  const [xA, yA, wA, hA] = boxA;
  const [xB, yB, wB, hB] = boxB;

  const interX1 = Math.max(xA, xB);
  const interY1 = Math.max(yA, yB);
  const interX2 = Math.min(xA + wA, xB + wB);
  const interY2 = Math.min(yA + hA, yB + hB);

  const interW = Math.max(0, interX2 - interX1);
  const interH = Math.max(0, interY2 - interY1);

  const intersectionArea = interW * interH;
  const areaA = wA * hA;
  const areaB = wB * hB;

  const unionArea = areaA + areaB - intersectionArea;

  if (unionArea <= 0) return 0;
  return intersectionArea / unionArea;
}

/**
 * DOM-free Data Manager for COCO / KWCOCO datasets.
 * Owns raw vs. active dataset state, relational indices, hierarchy tree,
 * confidence/NMS filtering, cached mask post-processing, and track post-processing.
 */
export class DatasetManager {
  constructor() {
    this.rawCocoData = null;
    this.activeCocoData = null;
    this.rawAnnotationsById = new Map();

    // Hierarchy & Category lookups
    this.hierarchyRoots = null;
    this.categoryNodeMap = new Map();
    this.categoryById = new Map();

    // Relational indices built from activeCocoData
    this.imageMap = new Map();
    this.imageIndexById = new Map();
    this.annotationsByImage = new Map();
    this.annotationsByTrack = new Map();
    this.trackColors = new Map();
    this.trackPooledProbs = new Map();

    this.isVideoMode = false;

    // Filtering & Post-processing state
    this.minConfidence = 0.0;
    this.nmsIoU = 1.0;
    this.usePooledScores = false;
    this.minRegionArea = 0;
    this.segmentationEnabled = false;
    this.processedMaskCache = new Map();

    // Track post-processing state
    this.trackPostProcessEnabled = false;
    this.trackParams = { ...DEFAULT_TRACK_PARAMS };
    this.lastTrackStats = null;
  }

  /**
   * Loads and sanitizes a raw COCO/KWCOCO object and optional hierarchy map.
   */
  load(rawJson, hierarchyMap = {}) {
    this.rawCocoData = rawJson;
    this.rawAnnotationsById.clear();

    // Sanitize annotations once on load
    if (Array.isArray(this.rawCocoData.annotations)) {
      this.rawCocoData.annotations.forEach(ann => {
        // Backwards compatibility: map legacy 'scores' to standard KWCOCO 'prob'
        if (ann.scores && Array.isArray(ann.scores) && !ann.prob) {
          ann.prob = ann.scores;
        }
        if (ann.prob && Array.isArray(ann.prob)) {
          ann.prob = ann.prob.map(x => {
            const n = Number(x);
            return isNaN(n) ? 0 : n;
          });
        }
        if (ann.score !== undefined) {
          const n = Number(ann.score);
          ann.score = isNaN(n) ? 0 : n;
        }
        this.rawAnnotationsById.set(ann.id, ann);
      });
    }

    // Category lookup & hierarchy tree
    this.categoryById.clear();
    const categories = this.rawCocoData.categories || [];
    categories.forEach(cat => this.categoryById.set(cat.id, cat));
    this.hierarchyRoots = this.buildHierarchyTree(categories, hierarchyMap);

    // Detect video vs image-sequence mode
    this.isVideoMode = Boolean(this.rawCocoData.videos && this.rawCocoData.videos.length > 0);

    // Reset active dataset & caches
    this.processedMaskCache.clear();
    this.trackPostProcessEnabled = false;
    this.lastTrackStats = null;
    this.activeCocoData = this.rawCocoData;

    this.indexActiveDataset();
  }

  /**
   * Builds a tree structure from COCO categories and a flat child->parent map.
   */
  buildHierarchyTree(categories, hierarchyMap) {
    this.categoryNodeMap.clear();
    const nodeMap = new Map();

    const getNode = (name) => {
      if (!nodeMap.has(name)) {
        nodeMap.set(name, { name, children: [], categoryId: null, parent: null, hasParent: false });
      }
      return nodeMap.get(name);
    };

    categories.forEach(cat => {
      const node = getNode(cat.name);
      node.categoryId = cat.id;
      this.categoryNodeMap.set(cat.id, node);
    });

    if (hierarchyMap) {
      Object.entries(hierarchyMap).forEach(([childName, parentName]) => {
        const childNode = getNode(childName);
        const parentNode = getNode(parentName);
        if (!parentNode.children.includes(childNode)) {
          parentNode.children.push(childNode);
          childNode.parent = parentNode;
        }
        childNode.hasParent = true;
      });
    }

    const roots = [];
    for (const node of nodeMap.values()) {
      if (!node.hasParent) {
        roots.push(node);
      }
    }
    return roots;
  }

  /**
   * Rebuilds relational lookup tables, track colors, and track-pooled probabilities
   * from `this.activeCocoData`. Called on initial load and whenever track post-processing changes.
   */
  indexActiveDataset() {
    this.imageMap.clear();
    this.imageIndexById.clear();
    this.annotationsByImage.clear();
    this.annotationsByTrack.clear();
    this.trackColors.clear();
    this.trackPooledProbs.clear();

    if (!this.activeCocoData) return;

    const images = this.activeCocoData.images || [];
    images.forEach((img, idx) => {
      this.imageMap.set(img.id, img);
      this.imageIndexById.set(img.id, idx);
      this.annotationsByImage.set(img.id, []);
    });

    const annotations = this.activeCocoData.annotations || [];
    annotations.forEach(ann => {
      const imgList = this.annotationsByImage.get(ann.image_id);
      if (imgList) {
        imgList.push(ann);
      }
      if (ann.track_id !== undefined && ann.track_id !== null) {
        const tId = String(ann.track_id);
        if (!this.annotationsByTrack.has(tId)) {
          this.annotationsByTrack.set(tId, []);
          const colorIdx = this.trackColors.size % DEFAULT_PALETTE.length;
          this.trackColors.set(tId, DEFAULT_PALETTE[colorIdx]);
        }
        this.annotationsByTrack.get(tId).push(ann);
      }
    });

    // Calculate track-pooled probability vectors
    for (const [tId, trackAnns] of this.annotationsByTrack.entries()) {
      let sumProb = null;
      let validCount = 0;
      trackAnns.forEach(a => {
        if (a.prob && a.prob.length > 0) {
          if (!sumProb) sumProb = new Array(a.prob.length).fill(0);
          for (let i = 0; i < a.prob.length; i++) {
            sumProb[i] += a.prob[i];
          }
          validCount++;
        }
      });
      if (validCount > 0) {
        this.trackPooledProbs.set(tId, sumProb.map(v => v / validCount));
      }
    }
  }

  /**
   * Runs or disables offline track post-processing against `rawCocoData`.
   * Checks Stage-1 per-video tracklet count against `maxTrackletsPerVideo` before
   * invoking the O(N^3) Hungarian solver so extreme slider values cannot freeze the UI.
   *
   * @param {boolean} enabled
   * @param {Object} [userParams]
   * @param {number} [maxTrackletsPerVideo=400]
   * @returns {{ ok: boolean, stats?: Object|null, reason?: string, maxN?: number, limit?: number }}
   */
  applyTrackPostProcessing(enabled, userParams = {}, maxTrackletsPerVideo = 400) {
    if (!this.rawCocoData) {
      return { ok: false, reason: 'no_dataset' };
    }

    if (!enabled) {
      this.trackPostProcessEnabled = false;
      this.activeCocoData = this.rawCocoData;
      this.lastTrackStats = null;
      this.indexActiveDataset();
      return { ok: true, stats: null };
    }

    const params = { ...DEFAULT_TRACK_PARAMS, ...this.trackParams, ...userParams };
    const index = buildKwcocoIndex(this.rawCocoData);

    // Stage 1: Tracklet Splitting
    const splitResult = splitTracklets(this.rawCocoData, params, index);

    // Safety guard: verify max tracklet count per video before O(N^3) relinking
    if (params.relinkEnabled) {
      const countsByVideo = new Map();
      let maxN = 0;
      for (let i = 0; i < splitResult.tracklets.length; i++) {
        const vId = splitResult.tracklets[i].videoId;
        const count = (countsByVideo.get(vId) || 0) + 1;
        countsByVideo.set(vId, count);
        if (count > maxN) maxN = count;
      }

      if (maxN > maxTrackletsPerVideo) {
        return {
          ok: false,
          reason: 'limit_exceeded',
          maxN,
          limit: maxTrackletsPerVideo
        };
      }
    }

    // Stage 2: Diffusive Proximity + Hungarian Re-linking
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

    // Reassemble clean contiguous track IDs
    const outAnnotations = splitResult.untrackedAnnotations.map(a => ({ ...a }));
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
        outAnnotations.push({
          ...t.observations[j].ann,
          track_id: finalTrackId
        });
      }
    }

    outAnnotations.sort((a, b) => (a.image_id - b.image_id) || (a.id - b.id));

    const stats = {
      inputTracks: splitResult.stats.inputTracks,
      splitTracklets: splitResult.stats.splitTracklets,
      splitsPerformed: splitResult.stats.splitsPerformed,
      borderExitSplits: splitResult.stats.borderExitSplits,
      linksMade: relinkResult.stats.linksMade,
      droppedTracklets,
      finalTracks: keptTracklets.length
    };

    this.trackPostProcessEnabled = true;
    this.trackParams = params;
    this.lastTrackStats = stats;
    this.activeCocoData = {
      ...this.rawCocoData,
      annotations: outAnnotations,
      tracks: outTracks
    };

    this.indexActiveDataset();
    return { ok: true, stats };
  }

  // ---- Core Queries ----

  isLoaded() {
    return Boolean(this.activeCocoData && Array.isArray(this.activeCocoData.images));
  }

  getImages() {
    return this.activeCocoData?.images || [];
  }

  getImageCount() {
    return this.getImages().length;
  }

  getImageAt(index) {
    const imgs = this.getImages();
    return (index >= 0 && index < imgs.length) ? imgs[index] : null;
  }

  findImageIndexByFrame(targetFrame) {
    const imgs = this.getImages();
    const exactIdx = imgs.findIndex(i => i.frame_index === targetFrame);
    if (exactIdx !== -1) return exactIdx;
    if (targetFrame >= 0 && targetFrame < imgs.length) return targetFrame;
    return -1;
  }

  getVideos() {
    return this.activeCocoData?.videos || [];
  }

  getCategories() {
    return this.activeCocoData?.categories || [];
  }

  getCategory(categoryId) {
    return this.categoryById.get(categoryId) || null;
  }

  /**
   * Always returns the original untouched annotation from `rawCocoData` (for debugging exports).
   */
  getRawAnnotationById(annId) {
    return this.rawAnnotationsById.get(annId) || null;
  }

  getTrackColor(trackId) {
    if (trackId === undefined || trackId === null) return null;
    return this.trackColors.get(String(trackId)) || null;
  }

  hasPooledProbs(trackId) {
    if (trackId === undefined || trackId === null) return false;
    return this.trackPooledProbs.has(String(trackId));
  }

  /**
   * Detects which annotation layers are present in the dataset.
   */
  getCapabilities() {
    const anns = this.activeCocoData?.annotations || [];
    return {
      hasSegmentation: anns.some(a => isValidSegmentation(a.segmentation)),
      hasBbox: anns.some(a => Array.isArray(a.bbox) && a.bbox.length === 4),
      hasKeypoints: anns.some(a => Array.isArray(a.keypoints) && a.keypoints.length > 0),
      hasTracks: this.annotationsByTrack.size > 0
    };
  }

  /**
   * Returns chronologically sorted annotations for a track over the last `windowFrames` frames.
   */
  getTrackTail(trackId, currentImageIndex, windowFrames = 15) {
    const tId = String(trackId);
    const trackAnns = this.annotationsByTrack.get(tId);
    if (!trackAnns) return [];

    const currentImg = this.getImageAt(currentImageIndex);
    if (!currentImg) return [];

    const currentFrameIdx = currentImg.frame_index !== undefined ? currentImg.frame_index : currentImageIndex;

    const getFrameIdx = (ann) => {
      const img = this.imageMap.get(ann.image_id);
      if (!img) return -Infinity;
      return img.frame_index !== undefined ? img.frame_index : this.imageIndexById.get(ann.image_id);
    };

    return trackAnns
      .filter(a => {
        const frameIdx = getFrameIdx(a);
        return frameIdx <= currentFrameIdx && frameIdx >= currentFrameIdx - windowFrames;
      })
      .sort((a, b) => getFrameIdx(a) - getFrameIdx(b));
  }

  // ---- Filter & Mask Post-Processing Controls ----

  setMinConfidence(val) {
    this.minConfidence = Number(val) || 0;
  }

  setNmsIoU(val) {
    this.nmsIoU = Number(val);
    if (isNaN(this.nmsIoU)) this.nmsIoU = 1.0;
  }

  setUsePooledScores(flag) {
    this.usePooledScores = Boolean(flag);
  }

  setSegmentationEnabled(flag) {
    this.segmentationEnabled = Boolean(flag);
  }

  setMinRegionArea(val) {
    const parsed = Math.max(0, Math.floor(Number(val) || 0));
    if (parsed === this.minRegionArea) return false;
    this.minRegionArea = parsed;
    this.processedMaskCache.clear();
    return true;
  }

  /**
   * Non-destructive, cached mask post-processing (SAM remove_small_regions).
   * Completely bypassed when minRegionArea === 0 or segmentation mode is off.
   */
  getProcessedMask(ann) {
    if (!this.segmentationEnabled || this.minRegionArea <= 0 || !ann || !ann.segmentation) {
      return null;
    }
    if (!Array.isArray(ann.bbox) || ann.bbox.length !== 4) {
      return null;
    }

    if (this.processedMaskCache.has(ann.id)) {
      return this.processedMaskCache.get(ann.id);
    }

    const seg = ann.segmentation;
    if (Array.isArray(seg) || typeof seg !== 'object' || seg.counts === undefined) {
      this.processedMaskCache.set(ann.id, null);
      return null;
    }

    const dims = seg.size || seg.shape;
    const order = seg.order || 'F';
    if (!dims || dims.length < 2 || order !== 'F') {
      this.processedMaskCache.set(ann.id, null);
      return null;
    }

    const counts = typeof seg.counts === 'string'
      ? decodeCompressedRLE(seg.counts)
      : seg.counts;

    const { mask, x0, y0, w, h } = decodeCroppedRle({ size: dims, counts }, ann.bbox);
    const holesRes = removeSmallRegions(mask, w, h, this.minRegionArea, 'holes');
    const islandsRes = removeSmallRegions(holesRes.mask, w, h, this.minRegionArea, 'islands');

    const changed = holesRes.changed || islandsRes.changed;
    const result = changed
      ? {
          changed: true,
          mask: islandsRes.mask,
          x0,
          y0,
          w,
          h,
          bbox: computeTightBbox(islandsRes.mask, w, h, x0, y0) || ann.bbox
        }
      : {
          changed: false,
          bbox: ann.bbox
        };

    this.processedMaskCache.set(ann.id, result);
    return result;
  }

  /**
   * Returns the tightened bbox when mask post-processing modified the mask,
   * or the original ann.bbox otherwise.
   */
  getEffectiveBbox(ann) {
    if (!ann || !ann.bbox) return null;
    const processed = this.getProcessedMask(ann);
    return (processed && processed.bbox) ? processed.bbox : ann.bbox;
  }

  /**
   * Non-destructive interceptor to get either the local or track-pooled probability array.
   */
  getEffectiveProb(ann) {
    if (!ann) return null;
    if (this.usePooledScores && ann.track_id !== undefined && ann.track_id !== null) {
      const tId = String(ann.track_id);
      if (this.trackPooledProbs.has(tId)) {
        return this.trackPooledProbs.get(tId);
      }
    }
    return ann.prob;
  }

  /**
   * Gets the Root Category ID for an annotation.
   * If flat/no hierarchy, returns the category_id itself.
   */
  getRootId(ann) {
    let node = this.categoryNodeMap.get(ann.category_id);
    while (node && node.parent) {
      node = node.parent;
    }
    return node ? node.categoryId : ann.category_id;
  }

  /**
   * Gets the score used for confidence filtering and NMS sorting.
   */
  getFilterScore(ann) {
    const effProb = this.getEffectiveProb(ann);
    if (!effProb || effProb.length === 0) {
      return ann.score !== undefined ? ann.score : 1.0;
    }
    const rootId = this.getRootId(ann);
    if (effProb[rootId] !== undefined) {
      return effProb[rootId];
    }
    return 0.0;
  }

  /**
   * Per-frame filtering pipeline:
   * Stage 1: Confidence Filter
   * Stage 2: Root-specific NMS
   */
  getFilteredAnnotations(imageIndex) {
    const imgData = this.getImageAt(imageIndex);
    if (!imgData) return [];
    const rawAnns = this.annotationsByImage.get(imgData.id) || [];

    // Stage 1: Confidence Filter
    const survivors = rawAnns.filter(ann => this.getFilterScore(ann) >= this.minConfidence);

    // Stage 2: NMS (skip entirely when IoU threshold >= 1.0)
    if (this.nmsIoU >= 1.0) {
      return survivors;
    }

    const candidates = survivors.map(ann => {
      const bbox = this.getEffectiveBbox(ann);
      return {
        ann,
        bbox,
        score: this.getFilterScore(ann),
        rootId: this.getRootId(ann),
        hasBox: Boolean(bbox && bbox.length === 4)
      };
    });

    candidates.sort((a, b) => b.score - a.score);

    const finalSet = [];
    const suppressedIndices = new Set();

    for (let i = 0; i < candidates.length; i++) {
      if (suppressedIndices.has(i)) continue;

      const current = candidates[i];
      finalSet.push(current.ann);

      if (!current.hasBox) continue;

      for (let j = i + 1; j < candidates.length; j++) {
        if (suppressedIndices.has(j)) continue;

        const other = candidates[j];
        if (!other.hasBox) continue;
        if (current.rootId !== other.rootId) continue;

        const iou = calculateIoU(current.bbox, other.bbox);
        if (iou > this.nmsIoU) {
          suppressedIndices.add(j);
        }
      }
    }

    return finalSet;
  }
}
