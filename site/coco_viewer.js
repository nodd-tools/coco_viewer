import { removeSmallRegions, decodeCroppedRle, computeTightBbox } from './mask_postprocess.js';

let cocoData;
let hierarchyRoots = null; // Will hold the root nodes of the hierarchy tree
let categoryNodeMap = new Map(); // Global lookup: categoryId -> Node
let currentIndex = 0;
let annotationsVisible = true;
let labelsVisible = false; // Toggle for text labels
let imageScaled = true;
let hierarchyExpandMode = 'best'; // 'collapsed', 'expanded', 'best'
let globalLineOptions = {};

// Video & Track State
let isVideoMode = false;
let videoFPS = 30;
let fpsDetected = false;
let colorByTrack = false;
let showSegmentation = false;
let showBbox = false;
let showKeypoints = false;
let showTails = false;
let trackColors = new Map();

// Filter State
let minConfidence = 0.0;
let nmsIoU = 1.0;
let minRegionArea = 0;
let usePooledScores = false;
let trackPooledProbs = new Map();
const processedMaskCache = new Map(); // ann.id -> { changed, mask, x0, y0, w, h, bbox }

// Track selection
let selectedAnnotation = null;

// Bootstrap offcanvas instance
let detailsPanel = null;

const defaultPalette = [
  '#E41A1C', '#377EB8', '#4DAF4A', '#984EA3',
  '#FF7F00', '#FFFF33', '#A65628', '#F781BF',
  '#66C2A5', '#FC8D62', '#8DA0CB', '#E78AC3',
  '#A6D854', '#FFD92F', '#E5C494',
  '#1B9E77', '#D95F02', '#7570B3', '#E7298A',
  '#66A61E', '#E6AB02', '#A6761D',
  '#A6CEE3', '#1F78B4', '#B2DF8A', '#33A02C',
  '#FB9A99', '#E31A1C', '#FDBF6F', '#CAB2D6', '#6A3D9A'
];

const lineOptions = {}; 

function generateCategoryColors(categories, overrides = {}) {
  const options = {};
  categories.forEach((cat, idx) => {
    const defaultColor = defaultPalette[idx % defaultPalette.length];
    const override = overrides[cat.id] || {};
    const endArrows = {};
    if (cat.skeleton) {
      cat.skeleton.forEach(([i, j]) => {
        endArrows[j] = { lineEnd: 'arrow' };
      });
    }
    options[cat.id] = {
      ...override,
      color: override.color || defaultColor,
      end: override.end || endArrows
    };
  });
  return options;
}

function generateLegend(categories, lineOpts) {
  const legend = document.getElementById('legend');
  legend.innerHTML = '';
  categories.forEach(cat => {
    const color = lineOpts[cat.id]?.color || 'blue';
    const div = document.createElement('div');
    div.style.display = 'flex';
    div.style.alignItems = 'center';
    div.style.marginBottom = '4px';
    div.innerHTML = `
      <div style="width: 16px; height: 16px; background: ${color}; margin-right: 8px; border-radius: 2px;"></div>
      <span class="small text-light">${cat.name}</span>
    `;
    legend.appendChild(div);
  });
}

/**
 * Builds a tree structure from COCO categories and a flat parent-child map.
 * Also populates the global categoryNodeMap.
 */
function buildHierarchyTree(categories, hierarchyMap) {
  categoryNodeMap.clear();
  const nodeMap = new Map();

  const getNode = (name) => {
    if (!nodeMap.has(name)) {
      // Node structure now includes 'parent' for upward traversal
      nodeMap.set(name, { name: name, children: [], categoryId: null, parent: null, hasParent: false });
    }
    return nodeMap.get(name);
  };

  // Add all COCO categories to registry
  categories.forEach(cat => {
    const node = getNode(cat.name);
    node.categoryId = cat.id;
    categoryNodeMap.set(cat.id, node);
  });

  // Process Hierarchy relationships
  if (hierarchyMap) {
    Object.entries(hierarchyMap).forEach(([childName, parentName]) => {
      const childNode = getNode(childName);
      const parentNode = getNode(parentName);
      
      // Avoid duplicates
      if (!parentNode.children.includes(childNode)) {
        parentNode.children.push(childNode);
        childNode.parent = parentNode; // Link parent
      }
      
      childNode.hasParent = true;
    });
  }

  // Identify Roots
  const roots = [];
  for (const node of nodeMap.values()) {
    if (!node.hasParent) {
      roots.push(node);
    }
  }

  return roots;
}

async function loadCOCO(url, hierUrl = null, overrideLineOptions = {}) {
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
    cocoData = await response.json();
  } catch (e) {
    console.error("Failed to load JSON: " + e.message); // Modified from alert() due to environment constraint
    return;
  }

  // --- DATA SANITIZATION ---
  if (cocoData.annotations) {
    cocoData.annotations.forEach(ann => {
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
      
      // Also sanitize scalar score if present (KWCOCO / MSCOCO standard)
      if (ann.score !== undefined) {
        const n = Number(ann.score);
        ann.score = isNaN(n) ? 0 : n;
      }
    });
  }

  // --- HIERARCHY LOADING ---
  // We ALWAYS build a tree. If no file is provided, we build a "flat" tree (map={}).
  let hMap = {};
  if (hierUrl && hierUrl.trim() !== '') {
    try {
      const hResp = await fetch(hierUrl);
      if (hResp.ok) {
        hMap = await hResp.json();
        console.log("Hierarchy file loaded.");
      } else {
        console.warn("Hierarchy file not found. Defaulting to flat list.");
      }
    } catch (e) {
      console.warn("Failed to load hierarchy:", e.message);
    }
  }
  
  hierarchyRoots = buildHierarchyTree(cocoData.categories, hMap);
  console.log("Hierarchy Roots:", hierarchyRoots);

  cocoData.imageMap = {};
  cocoData.annotationsByImage = {};
  cocoData.annotationsByTrack = {}; // NEW: Track indexing
  trackColors.clear(); // Prevent color state leaks across file loads
  processedMaskCache.clear();
  
  // Detect if this dataset relies on videos or standalone images
  if (cocoData.videos && cocoData.videos.length > 0) {
    isVideoMode = true;
    console.log("Video dataset detected.");
  } else {
    isVideoMode = false;
    console.log("Image sequence dataset detected.");
  }

  cocoData.images.forEach(img => {
    cocoData.imageMap[img.id] = img;
    cocoData.annotationsByImage[img.id] = [];
  });
  
  cocoData.annotations.forEach(ann => {
    if (cocoData.annotationsByImage[ann.image_id]) {
      cocoData.annotationsByImage[ann.image_id].push(ann);
    }
    // Index by track
    if (ann.track_id !== undefined && ann.track_id !== null) {
      const tId = String(ann.track_id);
      if (!cocoData.annotationsByTrack[tId]) {
        cocoData.annotationsByTrack[tId] = [];
        
        const colorIdx = trackColors.size % defaultPalette.length;
        trackColors.set(tId, defaultPalette[colorIdx]);
      }
      cocoData.annotationsByTrack[tId].push(ann);
    }
  });

  // --- CALCULATE TRACK POOLED SCORES ---
  trackPooledProbs.clear();
  for (const [tId, trackAnns] of Object.entries(cocoData.annotationsByTrack)) {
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
      trackPooledProbs.set(tId, sumProb.map(v => v / validCount));
    }
  }

  globalLineOptions = generateCategoryColors(cocoData.categories, overrideLineOptions);
  generateLegend(cocoData.categories, globalLineOptions);

  // Detect available annotation layers and enable/check all present types
  const hasSegmentation = cocoData.annotations.some(a => isValidSegmentation(a.segmentation));
  const hasBbox = cocoData.annotations.some(a => Array.isArray(a.bbox) && a.bbox.length === 4);
  const hasKeypoints = cocoData.annotations.some(a => Array.isArray(a.keypoints) && a.keypoints.length > 0);
  const hasTracks = Object.keys(cocoData.annotationsByTrack).length > 0;

  const configureLayerCheckbox = (id, available) => {
    const cb = document.getElementById(id);
    if (!cb) return false;
    cb.disabled = !available;
    cb.checked = available;
    return available;
  };

  showSegmentation = configureLayerCheckbox('layer-segmentation', hasSegmentation);
  showBbox = configureLayerCheckbox('layer-bbox', hasBbox);
  showKeypoints = configureLayerCheckbox('layer-keypoint', hasKeypoints);
  showTails = configureLayerCheckbox('layer-tracks', hasTracks);
  updateRegionAreaControlState();

  const colorTrackCb = document.getElementById('colorTrackSwitch');
  if (colorTrackCb) {
    colorTrackCb.disabled = !hasTracks;
    if (!hasTracks) {
      colorTrackCb.checked = false;
      colorByTrack = false;
    }
  }

  updateImageScale();
  
  if (isVideoMode) {
    setupVideo();
  } else {
    showImage(0);
    updateTimelineUI(0, cocoData.images.length - 1);
  }
}

// ---- Video Playback & Sync Logic ----

function setupVideo() {
  const video = document.getElementById('coco-video');
  const imgElement = document.getElementById('coco-image');
  const videoData = cocoData.videos[0]; // Assuming single video per your spec
  
  imgElement.style.display = 'none';
  video.style.display = 'block';
  
  // Use coco_url if available, fallback to name/file_name conventions
  video.src = videoData.coco_url || videoData.file_name || videoData.name;
  
  video.onloadedmetadata = () => {
    const canvas = document.getElementById('annotation-canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    updateTimelineUI(0, video.duration);
    
    // Start the render loop & FPS detector
    fpsDetected = false;
    let prevTime = null;
    let prevFrames = null;
    let isProbing = true;
    
    const loop = (now, metadata) => {
      // FPS Detection: only measure across consecutive frames during active playback
      if (!fpsDetected) {
        if (video.paused || video.seeking) {
          prevTime = null;
          prevFrames = null;
        } else {
          if (
            prevTime !== null &&
            metadata.mediaTime > prevTime &&
            metadata.presentedFrames - prevFrames === 1
          ) {
            const rawFPS = 1 / (metadata.mediaTime - prevTime);
            if (rawFPS > 0 && isFinite(rawFPS)) {
              videoFPS = Number(rawFPS.toFixed(3));
              document.getElementById('fps-input').value = videoFPS;
              fpsDetected = true;
            }
          }
          prevTime = metadata.mediaTime;
          prevFrames = metadata.presentedFrames;
        }

        // Stop the startup probe once FPS is locked (or after a 0.5s safety timeout)
        if (isProbing && (fpsDetected || metadata.mediaTime > 0.5)) {
          isProbing = false;
          video.pause();
          video.currentTime = 0;
        }
      }
      
      // Sync Canvas to Video Frame (skip intermediate probe frames to avoid flicker)
      if (!isProbing) {
        syncCanvasToVideo(metadata.mediaTime);
        updateTimelineUI(metadata.mediaTime, video.duration);
      }
      
      // Loop again
      video.requestVideoFrameCallback(loop);
    };
    video.requestVideoFrameCallback(loop);

    // Trigger silent 2-frame playback probe to detect true FPS before user seeks
    video.play().catch(err => {
      console.warn("Auto-play FPS probe blocked:", err);
      isProbing = false;
      syncCanvasToVideo(0);
    });
  };
}

function syncCanvasToVideo(timeInSeconds) {
  if (!cocoData || !cocoData.images) return;
  const targetFrame = Math.round(timeInSeconds * videoFPS);
  
  // Find closest image by frame_index (or fallback to assuming index = frame)
  let img = cocoData.images.find(i => i.frame_index === targetFrame);
  if (!img && targetFrame < cocoData.images.length) {
    img = cocoData.images[targetFrame]; 
  }
  
  if (img) {
    currentIndex = cocoData.images.indexOf(img);
    drawAnnotations(globalLineOptions);
  } else {
    // Clear canvas if no frame data exists here
    const canvas = document.getElementById('annotation-canvas');
    if (canvas) canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
  }
}

window.togglePlayPause = function() {
  if (!isVideoMode) return;
  const video = document.getElementById('coco-video');
  const btn = document.getElementById('playPauseBtn');
  
  if (video.paused) {
    video.play();
    btn.innerHTML = '<i class="bi bi-pause-fill"></i>';
  } else {
    video.pause();
    btn.innerHTML = '<i class="bi bi-play-fill"></i>';
  }
}

window.seekTimeline = function() {
  const timeline = document.getElementById('timeline');
  const val = parseFloat(timeline.value);
  
  if (isVideoMode) {
    const video = document.getElementById('coco-video');
    video.currentTime = val;
    // Let requestVideoFrameCallback sync the canvas once the frame is presented
  } else {
    showImage(Math.round(val));
  }
}

function updateTimelineUI(current, max) {
  const timeline = document.getElementById('timeline');
  const display = document.getElementById('time-display');
  
  if (timeline && !timeline.matches(':active')) { 
    timeline.max = max;
    timeline.value = current;
  }
  
  if (display) {
    if (isVideoMode) {
      const formatTime = (secs) => new Date(secs * 1000).toISOString().substring(14, 19);
      display.textContent = `${formatTime(current)} / ${formatTime(max)}`;
    } else {
      display.textContent = `Image: ${Math.round(current)} / ${Math.round(max)}`;
    }
  }
}

window.updateFPS = function() {
  const input = document.getElementById('fps-input');
  videoFPS = parseFloat(input.value) || 30;
  fpsDetected = true; // User override locks detection
}

window.toggleTrackColor = function() {
  const cb = document.getElementById('colorTrackSwitch');
  colorByTrack = cb ? cb.checked : false;
  drawAnnotations(globalLineOptions);
}

window.updateAnnotationLayers = function() {
  const segCb = document.getElementById('layer-segmentation');
  const bboxCb = document.getElementById('layer-bbox');
  const kpCb = document.getElementById('layer-keypoint');
  const trackCb = document.getElementById('layer-tracks');

  showSegmentation = segCb ? (segCb.checked && !segCb.disabled) : false;
  showBbox = bboxCb ? (bboxCb.checked && !bboxCb.disabled) : false;
  showKeypoints = kpCb ? (kpCb.checked && !kpCb.disabled) : false;
  showTails = trackCb ? (trackCb.checked && !trackCb.disabled) : false;

  updateRegionAreaControlState();
  drawAnnotations(globalLineOptions);
}

function updateRegionAreaControlState() {
  const slider = document.getElementById('region-area-slider');
  const input = document.getElementById('region-area-input');
  const group = document.getElementById('region-area-group');
  const enabled = showSegmentation;

  if (slider) slider.disabled = !enabled;
  if (input) input.disabled = !enabled;
  if (group) group.classList.toggle('opacity-50', !enabled);
}

function applyMinRegionArea(val) {
  const parsed = Math.max(0, Math.floor(Number(val) || 0));
  if (parsed === minRegionArea) return;
  minRegionArea = parsed;
  processedMaskCache.clear();
  drawAnnotations(globalLineOptions);
}

window.updateRegionAreaFromSlider = function() {
  const slider = document.getElementById('region-area-slider');
  const input = document.getElementById('region-area-input');
  if (!slider) return;
  const val = parseInt(slider.value, 10) || 0;
  if (input) input.value = val;
  applyMinRegionArea(val);
};

window.updateRegionAreaFromInput = function() {
  const slider = document.getElementById('region-area-slider');
  const input = document.getElementById('region-area-input');
  if (!input) return;
  const val = Math.max(0, parseInt(input.value, 10) || 0);
  if (slider) slider.value = Math.min(val, parseInt(slider.max, 10));
  applyMinRegionArea(val);
};

/**
 * Non-destructive, cached mask post-processing (SAM remove_small_regions).
 * Completely bypassed when minRegionArea === 0 or segmentation mode is off.
 */
function getProcessedMask(ann) {
  if (!showSegmentation || minRegionArea <= 0 || !ann || !ann.segmentation) {
    return null;
  }
  if (!Array.isArray(ann.bbox) || ann.bbox.length !== 4) {
    return null;
  }

  if (processedMaskCache.has(ann.id)) {
    return processedMaskCache.get(ann.id);
  }

  const seg = ann.segmentation;
  if (Array.isArray(seg) || typeof seg !== 'object' || seg.counts === undefined) {
    processedMaskCache.set(ann.id, null);
    return null;
  }

  const dims = seg.size || seg.shape;
  const order = seg.order || 'F';
  if (!dims || dims.length < 2 || order !== 'F') {
    processedMaskCache.set(ann.id, null);
    return null;
  }

  const counts = typeof seg.counts === 'string'
    ? decodeCompressedRLE(seg.counts)
    : seg.counts;

  const { mask, x0, y0, w, h } = decodeCroppedRle({ size: dims, counts }, ann.bbox);
  const holesRes = removeSmallRegions(mask, w, h, minRegionArea, 'holes');
  const islandsRes = removeSmallRegions(holesRes.mask, w, h, minRegionArea, 'islands');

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

  processedMaskCache.set(ann.id, result);
  return result;
}

/**
 * Returns the tightened bbox when mask post-processing modified the mask,
 * or the original ann.bbox otherwise.
 */
function getEffectiveBbox(ann) {
  if (!ann || !ann.bbox) return null;
  const processed = getProcessedMask(ann);
  return (processed && processed.bbox) ? processed.bbox : ann.bbox;
}


// ---- Helper Logic: Pipeline Filtering ----

/**
 * Non-destructive interceptor to get either the local or pooled probability array.
 */
function getEffectiveProb(ann) {
  if (!ann) return null;
  if (usePooledScores && ann.track_id !== undefined && ann.track_id !== null) {
    const tId = String(ann.track_id);
    if (trackPooledProbs.has(tId)) {
      return trackPooledProbs.get(tId);
    }
  }
  return ann.prob;
}

/**
 * Calculates IoU (Intersection over Union) between two annotations.
 * Expects ann.bbox = [x, y, w, h]
 */
function calculateIoU(boxA, boxB) {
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
 * Gets the Root Category ID for an annotation.
 * If flat/no hierarchy, returns the category_id itself.
 */
function getRootId(ann) {
  let node = categoryNodeMap.get(ann.category_id);
  // Traverse up to the root
  while (node && node.parent) {
    node = node.parent;
  }
  return node ? node.categoryId : ann.category_id;
}

/**
 * Gets the Score used for filtering.
 * Uses Root Node score if prob array exists, otherwise uses assigned category score.
 */
function getFilterScore(ann) {
  const effProb = getEffectiveProb(ann);
  // If no prob array, check for scalar score, otherwise treat as 100% confidence so it doesn't get filtered out
  if (!effProb || effProb.length === 0) {
    return ann.score !== undefined ? ann.score : 1.0;
  }

  const rootId = getRootId(ann);
  
  // Return score of the root (implicit hierarchy scope)
  if (effProb[rootId] !== undefined) {
    return effProb[rootId];
  }
  
  // Fallback
  return 0.0;
}

/**
 * The Filtering Pipeline.
 * Stage 1: Confidence Filter (Gatekeeper)
 * Stage 2: NMS (Strict suppression)
 */
function getFilteredAnnotations() {
  if (!cocoData || !cocoData.images) return [];
  const imgData = cocoData.images[currentIndex];
  if (!imgData) return [];
  const rawAnns = cocoData.annotationsByImage[imgData.id] || [];

  // --- STAGE 1: CONFIDENCE FILTER ---
  let survivors = rawAnns.filter(ann => {
    const score = getFilterScore(ann);
    return score >= minConfidence;
  });

  // --- STAGE 2: NMS ---
  // If IoU slider is at 1.0, we skip NMS entirely (optimization)
  if (nmsIoU >= 1.0) {
    return survivors;
  }

  // Pre-calculate effective scores for sorting
  // We need to keep the original objects, so we map wrapper objects
  let candidates = survivors.map(ann => {
    const bbox = getEffectiveBbox(ann);
    return {
      ann: ann,
      bbox: bbox,
      score: getFilterScore(ann),
      rootId: getRootId(ann),
      hasBox: (bbox && bbox.length === 4)
    };
  });

  // Sort by Score Descending
  candidates.sort((a, b) => b.score - a.score);

  const finalSet = [];
  const suppressedIndices = new Set();

  for (let i = 0; i < candidates.length; i++) {
    if (suppressedIndices.has(i)) continue;

    const current = candidates[i];
    finalSet.push(current.ann);

    // If this annotation has no box, it cannot suppress others (skip NMS logic for it)
    if (!current.hasBox) continue;

    for (let j = i + 1; j < candidates.length; j++) {
      if (suppressedIndices.has(j)) continue;
      
      const other = candidates[j];
      
      // Keypoint-only annotations (no box) are never suppressed
      if (!other.hasBox) continue;

      // NMS Scope: Root-Specific
      // Only suppress if they share the same Root
      if (current.rootId !== other.rootId) continue;

      const iou = calculateIoU(current.bbox, other.bbox);
      if (iou > nmsIoU) {
        suppressedIndices.add(j);
      }
    }
  }

  return finalSet;
}

window.updateFilters = function() {
  const confSlider = document.getElementById('conf-slider');
  const nmsSlider = document.getElementById('nms-slider');
  const confLabel = document.getElementById('conf-val');
  const nmsLabel = document.getElementById('nms-val');

  if (confSlider) {
    minConfidence = parseFloat(confSlider.value);
    confLabel.textContent = minConfidence.toFixed(2);
  }
  
  if (nmsSlider) {
    nmsIoU = parseFloat(nmsSlider.value);
    nmsLabel.textContent = nmsIoU.toFixed(2);
  }

  // Deselect if the selected annotation was filtered out
  const filtered = getFilteredAnnotations();
  if (selectedAnnotation && !filtered.find(a => a.id === selectedAnnotation.id)) {
    selectedAnnotation = null;
    updateDetailsPanel(null);
  }

  drawAnnotations(globalLineOptions);
}

window.togglePooledScores = function() {
  const cb = document.getElementById('poolScoresSwitch');
  usePooledScores = cb ? cb.checked : false;
  drawAnnotations(globalLineOptions);
  if (selectedAnnotation) {
    updateDetailsPanel(selectedAnnotation);
  }
}

// ---- Canvas Interaction Logic ----

window.addEventListener('load', () => {
  const canvas = document.getElementById('annotation-canvas');
  if (canvas) {
    canvas.addEventListener('mousedown', handleCanvasClick);
  }

  const storedJson = localStorage.getItem('coco_json_url');
  if (storedJson) {
    const el = document.getElementById('json-url');
    if (el) el.value = storedJson;
  }
  
  const storedHier = localStorage.getItem('coco_hierarchy_url');
  if (storedHier) {
    const el = document.getElementById('hierarchy-url');
    if (el) el.value = storedHier;
  }
});

function handleCanvasClick(e) {
  if (!cocoData || !cocoData.images) return;
  
  const canvas = document.getElementById('annotation-canvas');
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  
  const clickX = (e.clientX - rect.left) * scaleX;
  const clickY = (e.clientY - rect.top) * scaleY;

  console.log(`Click Event: (${clickX.toFixed(1)}, ${clickY.toFixed(1)})`);

  // Use the Filtered List for hit-testing
  const visibleAnns = getFilteredAnnotations();

  const candidates = [];
  // Loop reverse to find top-most first
  for (let i = visibleAnns.length - 1; i >= 0; i--) {
    const ann = visibleAnns[i];
    const bbox = getEffectiveBbox(ann);
    if (bbox) {
      const [x, y, w, h] = bbox;
      if (clickX >= x && clickX <= x + w && clickY >= y && clickY <= y + h) {
        candidates.push(ann);
      }
    }
  }

  console.log(`Candidates found: ${candidates.length}`, candidates.map(c => c.id));

  if (candidates.length === 0) {
    selectedAnnotation = null;
    console.log("No candidates. Deselecting.");
  } else {
    const currentIndex = selectedAnnotation ? candidates.findIndex(c => c.id === selectedAnnotation.id) : -1;
    console.log(`Current Selection ID: ${selectedAnnotation ? selectedAnnotation.id : 'null'} | Index in candidates: ${currentIndex}`);

    if (currentIndex !== -1) {
      const nextIndex = (currentIndex + 1) % candidates.length;
      selectedAnnotation = candidates[nextIndex];
      console.log(`Cycling to next index: ${nextIndex} (ID: ${selectedAnnotation.id})`);
    } else {
      selectedAnnotation = candidates[0];
      console.log(`Selecting top-most: (ID: ${selectedAnnotation.id})`);
    }
  }

  drawAnnotations(globalLineOptions);
  updateDetailsPanel(selectedAnnotation);
}

function updateDetailsPanel(ann) {
  if (!detailsPanel) {
    const el = document.getElementById('sidebarDetails');
    if (window.bootstrap) {
      detailsPanel = new bootstrap.Offcanvas(el);
    }
  }

  const contentDiv = document.getElementById('details-content');
  
  if (!ann) {
    contentDiv.innerHTML = `
      <div class="text-center text-secondary mt-5">
        <i class="bi bi-hand-index fs-1"></i>
        <p class="mt-2">Select an annotation on the image to view detailed probability scores.</p>
      </div>`;
    return;
  }

  if (detailsPanel) detailsPanel.show();

  const originalCategory = cocoData.categories.find(c => c.id === ann.category_id);
  const effectiveProb = getEffectiveProb(ann);
  
  // --- DRILL DOWN LOGIC ---
  // Start with the Root and drill down as long as Marginal Score > minConfidence
  let displayCategoryName = originalCategory.name;
  let displayScore = (effectiveProb && effectiveProb[originalCategory.id] !== undefined) ? effectiveProb[originalCategory.id] : (ann.score !== undefined ? ann.score : null);
  
  if (effectiveProb && effectiveProb.length > 0) {
    // 1. Find Root Node
    const rootId = getRootId(ann);
    let currentNode = categoryNodeMap.get(rootId);
    let currentMarginal = effectiveProb[rootId] !== undefined ? effectiveProb[rootId] : 0;

    // If the root itself passes the threshold, we start tracking it
    if (currentMarginal >= minConfidence) {
      displayCategoryName = currentNode.name;
      displayScore = currentMarginal;

      // 2. Drill Down
      while (true) {
        let bestChild = null;
        let bestChildMarginal = -1;

        // Find best child based on Marginal Prob directly
        for (const child of currentNode.children) {
          const childMarginal = effectiveProb[child.categoryId] !== undefined ? effectiveProb[child.categoryId] : 0;
          
          if (childMarginal > bestChildMarginal) {
            bestChildMarginal = childMarginal;
            bestChild = child;
          }
        }

        // 3. Gate Check
        // Continue ONLY if the marginal score is still above threshold
        if (bestChild && bestChildMarginal >= minConfidence) {
          currentNode = bestChild;
          currentMarginal = bestChildMarginal;
          
          // Update Display
      displayCategoryName = currentNode.name;
      displayScore = currentMarginal;
    } else {
      // Stop drilling
      break;
    }
  }
}
}

let html = `
<div class="mb-3 p-3 bg-secondary bg-opacity-10 rounded border border-secondary">
  <div class="d-flex justify-content-between align-items-center mb-1">
    <h6 class="text-info text-uppercase small fw-bold mb-0">Selected Annotation</h6>
    <button type="button" id="copy-ann-btn" class="btn btn-outline-secondary btn-sm py-0 px-2" onclick="copySelectedAnnotation()" title="Copy raw annotation JSON">
      <i class="bi bi-clipboard"></i> Copy JSON
    </button>
  </div>
  <div class="fs-4 d-flex align-items-center">
    ${displayCategoryName}
    ${usePooledScores && ann.track_id !== undefined && ann.track_id !== null && trackPooledProbs.has(String(ann.track_id)) ? '<span class="badge bg-primary ms-2 fs-6" title="Scores are averaged across the track">Pooled</span>' : ''}
  </div>
  ${displayScore !== null ? `<div class="text-light">Marginal Conf: <span class="fw-bold score-highlight">${displayScore.toFixed(4)}</span></div>` : ''}
  <div class="d-flex justify-content-between mt-2">
    <span class="small text-secondary">ID: ${ann.id}${ann.track_id !== undefined && ann.track_id !== null ? ` | Track: ${ann.track_id}` : ''}</span>
    ${originalCategory.name !== displayCategoryName ? `<span class="small text-secondary fst-italic">Labeled: ${originalCategory.name}</span>` : ''}
  </div>
</div>
`;

html += `<h6 class="text-secondary text-uppercase small fw-bold mb-3 border-bottom border-secondary pb-2">Class Distribution</h6>`;
html += `<div class="d-flex flex-column gap-2">`;

  // --- PATH CALCULATION ---
  const truePathNodes = new Set();
  const bestPathNodes = new Set();
  
  // 1. Identify True Path (Upward from Assigned Category)
  let trueNode = categoryNodeMap.get(ann.category_id);
  while(trueNode) {
    truePathNodes.add(trueNode);
    trueNode = trueNode.parent;
  }

  // 2. Identify Best Path (Downward from Roots using Scores)
  // Only if prob array exists
  const hasProbs = (effectiveProb && effectiveProb.length > 0);
  
  if (hasProbs) {
    const getScore = (n) => {
      if (n.categoryId === null) return -1;
      const val = effectiveProb[n.categoryId];
      return (typeof val === 'number') ? val : -1;
    };

    let currentCandidates = hierarchyRoots;
    while (currentCandidates && currentCandidates.length > 0) {
      let bestNode = null;
      let maxScore = -Infinity;
      
      for (const node of currentCandidates) {
        const s = getScore(node);
        if (s > maxScore) {
          maxScore = s;
          bestNode = node;
        }
      }
      
      if (bestNode && maxScore > -1) {
        bestPathNodes.add(bestNode);
        currentCandidates = bestNode.children;
      } else {
        break; 
      }
    }
  }

  // --- RECURSIVE RENDERER ---
  const renderNode = (node) => {
    let score = (hasProbs && node.categoryId !== null && effectiveProb[node.categoryId] !== undefined) 
                  ? effectiveProb[node.categoryId] 
                  : null;
    
    // Highlights
    const isTruePath = truePathNodes.has(node);
    const isBestPath = bestPathNodes.has(node);

    // Text Class Logic
    // Precedence: Best Path (Gold) > True Path (Cyan) > Default
    let textClass = '';
    if (isBestPath) {
      textClass = 'score-highlight'; 
    } else if (isTruePath) {
      textClass = 'text-info fw-bold';
    }

    // Score Class: Best Path gets 'score-highlight' (Gold), others 'score-normal'
    const scoreClass = isBestPath ? 'score-highlight' : 'score-normal';

    const scoreDisplay = score !== null 
      ? `<span class="${scoreClass} ms-2">${score.toFixed(4)}</span>` 
      : '';
      
    // Determine "Open" state
    let isOpen = false;
    if (hierarchyExpandMode === 'expanded') {
      isOpen = true;
    } else if (hierarchyExpandMode === 'best') {
      // Open if this node is on EITHER the True Path or Best Path
      if (isTruePath || isBestPath) isOpen = true;
    }

    // Leaf Node
    if (node.children.length === 0) {
      return `
        <div class="tree-leaf">
           <span class="${textClass}">${node.name}</span>${scoreDisplay}
        </div>
      `;
    } 
    
    // Parent Node
    const childrenHtml = node.children
      .sort((a,b) => a.name.localeCompare(b.name)) 
      .map(child => renderNode(child))
      .join('');

    return `
      <details ${isOpen ? 'open' : ''}>
        <summary class="${textClass}">
          ${node.name} ${scoreDisplay}
        </summary>
        <div class="tree-children">
          ${childrenHtml}
        </div>
      </details>
    `;
  };

  if (hierarchyRoots) {
    html += hierarchyRoots.map(root => renderNode(root)).join('');
  }
  
  html += `</div>`;
  contentDiv.innerHTML = html;
}

window.copySelectedAnnotation = async function() {
  if (!selectedAnnotation) return;
  const jsonStr = JSON.stringify(selectedAnnotation);
  const btn = document.getElementById('copy-ann-btn');

  let copied = false;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(jsonStr);
      copied = true;
    } catch (err) {
      console.warn('Clipboard API failed, falling back to legacy copy:', err);
    }
  }

  if (!copied) {
    const textarea = document.createElement('textarea');
    textarea.value = jsonStr;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    try {
      copied = document.execCommand('copy');
    } catch (err) {
      console.error('Legacy copy failed:', err);
    }
    document.body.removeChild(textarea);
  }

  if (btn && copied) {
    btn.innerHTML = '<i class="bi bi-check-lg"></i> Copied';
    btn.classList.remove('btn-outline-secondary');
    btn.classList.add('btn-success');
    setTimeout(() => {
      if (btn.isConnected) {
        btn.innerHTML = '<i class="bi bi-clipboard"></i> Copy JSON';
        btn.classList.remove('btn-success');
        btn.classList.add('btn-outline-secondary');
      }
    }, 1500);
  }
};

window.updateHierarchyExpandMode = function() {
  const el = document.getElementById('hierarchy-expand');
  if (el) {
    hierarchyExpandMode = el.value;
    if (selectedAnnotation) {
      updateDetailsPanel(selectedAnnotation);
    }
  }
}

function drawAnnotations(lineOpts = {}) {
  const canvas = document.getElementById('annotation-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  
  if (!annotationsVisible) return;

  // Use the Filtered List for drawing
  const anns = getFilteredAnnotations();
  
  anns.forEach(ann => drawAnnotation(ctx, ann, lineOpts));
}

function drawAnnotation(ctx, ann, lineOpts) {
  const category = cocoData.categories.find(c => c.id === ann.category_id);
  
  // Resolve Color (Category vs Track)
  let renderColor = lineOpts[category.id]?.color || 'blue';
  const tId = ann.track_id !== undefined && ann.track_id !== null ? String(ann.track_id) : null;
  
  if (colorByTrack && tId !== null && trackColors.has(tId)) {
    renderColor = trackColors.get(tId);
  }
  
  // Clone options and inject our resolved color
  const catOptions = { ...lineOpts[category.id], color: renderColor };
  const isSelected = (selectedAnnotation && selectedAnnotation.id === ann.id);
  const processedMask = getProcessedMask(ann);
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
    drawMotionTail(ctx, ann, renderColor);
  }

  if (isSelected) {
    if (effectiveBbox) {
      const [x, y, w, h] = effectiveBbox;
      ctx.save();
      ctx.strokeStyle = 'white';
      const baseLW = Math.max(3, ctx.canvas.width / 500);
      ctx.lineWidth = baseLW + 4; 
      ctx.strokeRect(x, y, w, h);
      ctx.restore();
    }
  }

  if (showBbox && effectiveBbox) {
    const [x, y, w, h] = effectiveBbox;
    ctx.strokeStyle = catOptions.color;
    const baseLW = Math.max(3, ctx.canvas.width / 500); 
    ctx.lineWidth = baseLW; 
    ctx.strokeRect(x, y, w, h);
  }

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

  if (labelsVisible && effectiveBbox) {
    const [x, y, w, h] = effectiveBbox;
    let labelText = category.name;
    
    if (ann.track_id !== undefined) {
      labelText += ` [Trk:${ann.track_id}]`;
    }
    
    const effectiveProb = getEffectiveProb(ann);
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
    ctx.fillText(labelText, x + padding, y - bgHeight + (padding/2));
    ctx.restore();
  }
}

function drawEdge(ctx, pt1, pt2, color = 'blue', lineEnd = 'circle') {
  ctx.strokeStyle = color;
  ctx.beginPath();
  ctx.moveTo(...pt1);
  ctx.lineTo(...pt2);
  ctx.stroke();

  const drawFn = pointDrawerMap[lineEnd] || pointDrawerMap['circle'];
  drawFn(ctx, pt1, pt2, color);
}

function drawCircle(ctx, pt1, pt2, color) {
  const r = Math.max(3, ctx.canvas.width / 500);
  ctx.beginPath();
  ctx.arc(...pt2, r, 0, 2 * Math.PI);
  ctx.fillStyle = color;
  ctx.fill();
}

function isValidSegmentation(seg) {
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
function decodeCompressedRLE(rleString) {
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

function drawMotionTail(ctx, ann, color) {
  const tId = String(ann.track_id);
  if (!cocoData.annotationsByTrack[tId]) return;
  
  const trackAnns = cocoData.annotationsByTrack[tId];
  const currentImg = cocoData.images[currentIndex];
  if (!currentImg) return;
  
  const currentFrameIdx = currentImg.frame_index !== undefined ? currentImg.frame_index : currentIndex;
  
  // Get annotations from the last 15 frames
  const tailAnns = trackAnns.filter(a => {
    const img = cocoData.imageMap[a.image_id];
    const frameIdx = img.frame_index !== undefined ? img.frame_index : cocoData.images.indexOf(img);
    return frameIdx <= currentFrameIdx && frameIdx >= currentFrameIdx - 15;
  }).sort((a, b) => {
    const imgA = cocoData.imageMap[a.image_id];
    const imgB = cocoData.imageMap[b.image_id];
    const fA = imgA.frame_index !== undefined ? imgA.frame_index : cocoData.images.indexOf(imgA);
    const fB = imgB.frame_index !== undefined ? imgB.frame_index : cocoData.images.indexOf(imgB);
    return fA - fB;
  });

  if (tailAnns.length < 2) return;

  ctx.save();
  ctx.beginPath();
  ctx.strokeStyle = color;
  const baseLW = Math.max(2, ctx.canvas.width / 600);
  ctx.lineWidth = baseLW;
  ctx.globalAlpha = 0.6; // Make tails slightly transparent

  for (let i = 0; i < tailAnns.length; i++) {
    const tAnn = tailAnns[i];
    const bbox = getEffectiveBbox(tAnn);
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

function showImage(index) {
  if (!cocoData || !cocoData.images) return;
  
  if (index < 0) index = 0;
  if (index >= cocoData.images.length) index = cocoData.images.length - 1;

  currentIndex = index;
  
  selectedAnnotation = null;
  updateDetailsPanel(null);

  const imgData = cocoData.images[index];
  const imageElement = document.getElementById('coco-image');
  const canvas = document.getElementById('annotation-canvas');
  
  imageElement.onload = () => {
    canvas.width = imageElement.naturalWidth;
    canvas.height = imageElement.naturalHeight;
    updateTimelineUI(index, cocoData.images.length - 1);
    drawAnnotations(globalLineOptions);
  };

  imageElement.src = imgData.coco_url;
}

window.navigate = function(delta, unit = 'step') {
  if (!cocoData) return;
  
  const stepInput = document.getElementById('nav-step-size');
  let step = parseInt(stepInput.value, 10) || 1;
  
  if (isVideoMode) {
    const video = document.getElementById('coco-video');
    let timeDelta = 0;
    
    if (unit === 'frame') timeDelta = (1 / videoFPS) * delta;
    else if (unit === 'sec') timeDelta = delta; // 1 second
    else if (unit === '10sec') timeDelta = delta * 10; // 10 seconds
    
    video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + timeDelta));
  } else {
    // Image sequence mode
    let indexDelta = 0;
    if (unit === 'frame') indexDelta = delta * step; // standard step
    else if (unit === 'sec') indexDelta = delta * 10;
    else if (unit === '10sec') indexDelta = delta * 100;
    
    const newIndex = currentIndex + indexDelta;
    showImage(newIndex);
  }
};

window.nextImage = function () { window.navigate(1, 'frame'); };
window.prevImage = function () { window.navigate(-1, 'frame'); };

window.toggleAnnotations = function () {
  annotationsVisible = !annotationsVisible;
  const switchEl = document.getElementById('toggleSwitch');
  if (switchEl) switchEl.checked = annotationsVisible;
  drawAnnotations(globalLineOptions);
};

window.toggleLabels = function () {
  labelsVisible = !labelsVisible;
  drawAnnotations(globalLineOptions);
}

window.toggleImageScale = function () {
  const checkbox = document.getElementById('scaleSwitch');
  imageScaled = checkbox ? checkbox.checked : true;
  updateImageScale();
}

function updateImageScale() {
  const container = document.getElementById('image-container');
  if (!container) return;
  if (imageScaled) {
    container.classList.add('fit-screen');
    container.classList.remove('original-size');
  } else {
    container.classList.remove('fit-screen');
    container.classList.add('original-size');
  }
}

window.main = function () {
  const url = document.getElementById('json-url').value;
  const hierUrl = document.getElementById('hierarchy-url').value;

  // Save to Local Storage
  localStorage.setItem('coco_json_url', url);
  localStorage.setItem('coco_hierarchy_url', hierUrl);

  loadCOCO(url, hierUrl, lineOptions);
};

window.addEventListener('keydown', (e) => {
  const tag = e.target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'select' || tag === 'textarea') {
    return;
  }

  const stepInput = document.getElementById('nav-step-size');
  if (!stepInput) return;

  const setStep = (val) => {
    stepInput.value = val;
  };

  switch (e.key.toLowerCase()) {
    case 'a': setStep(1); window.navigate(-1, 'frame'); break;
    case 'd': setStep(1); window.navigate(1, 'frame'); break;
    case 's': setStep(10); window.navigate(-1, 'sec'); break;
    case 'w': setStep(10); window.navigate(1, 'sec'); break;
    case 'q': setStep(100); window.navigate(-1, '10sec'); break;
    case 'e': setStep(100); window.navigate(1, '10sec'); break;
    case ' ': 
      e.preventDefault(); // stop page scroll
      if (isVideoMode) window.togglePlayPause();
      break;
  }
});
