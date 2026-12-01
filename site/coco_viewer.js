import { DatasetManager, DEFAULT_PALETTE, decodeCompressedRLE } from './dataset_manager.js';

const dataset = new DatasetManager();
let currentIndex = 0;
let annotationsVisible = true;
let labelsVisible = false; // Toggle for text labels
let imageScaled = true;
let hierarchyExpandMode = 'best'; // 'collapsed', 'expanded', 'best'
let globalLineOptions = {};

// Video & View State
let videoFPS = 30;
let fpsDetected = false;
let colorByTrack = false;
let showSegmentation = false;
let showBbox = false;
let showKeypoints = false;
let showTails = false;

// Track selection
let selectedAnnotation = null;

// Bootstrap offcanvas instance
let detailsPanel = null;

const lineOptions = {}; 

function generateCategoryColors(categories, overrides = {}) {
  const options = {};
  categories.forEach((cat, idx) => {
    const defaultColor = DEFAULT_PALETTE[idx % DEFAULT_PALETTE.length];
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

async function loadCOCO(url, hierUrl = null, overrideLineOptions = {}) {
  let rawJson;
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
    rawJson = await response.json();
  } catch (e) {
    console.error("Failed to load JSON: " + e.message); // Modified from alert() due to environment constraint
    return;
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

  dataset.load(rawJson, hMap);
  console.log("Hierarchy Roots:", dataset.hierarchyRoots);
  console.log(dataset.isVideoMode ? "Video dataset detected." : "Image sequence dataset detected.");

  const categories = dataset.getCategories();
  globalLineOptions = generateCategoryColors(categories, overrideLineOptions);
  generateLegend(categories, globalLineOptions);

  // Detect available annotation layers and enable/check all present types
  const { hasSegmentation, hasBbox, hasKeypoints, hasTracks } = dataset.getCapabilities();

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
  dataset.setSegmentationEnabled(showSegmentation);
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
  
  if (dataset.isVideoMode) {
    setupVideo();
  } else {
    showImage(0);
    updateTimelineUI(0, Math.max(0, dataset.getImageCount() - 1));
  }
}

// ---- Video Playback & Sync Logic ----

function setupVideo() {
  const video = document.getElementById('coco-video');
  const imgElement = document.getElementById('coco-image');
  const videoData = dataset.getVideos()[0]; // Assuming single video per your spec
  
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
  if (!dataset.isLoaded()) return;
  const targetFrame = Math.round(timeInSeconds * videoFPS);
  const idx = dataset.findImageIndexByFrame(targetFrame);
  
  if (idx !== -1) {
    currentIndex = idx;
    drawAnnotations(globalLineOptions);
  } else {
    // Clear canvas if no frame data exists here
    const canvas = document.getElementById('annotation-canvas');
    if (canvas) canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
  }
}

window.togglePlayPause = function() {
  if (!dataset.isVideoMode) return;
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
  
  if (dataset.isVideoMode) {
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
    if (dataset.isVideoMode) {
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

  dataset.setSegmentationEnabled(showSegmentation);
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
  if (!dataset.setMinRegionArea(val)) return;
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

window.updateFilters = function() {
  const confSlider = document.getElementById('conf-slider');
  const nmsSlider = document.getElementById('nms-slider');
  const confLabel = document.getElementById('conf-val');
  const nmsLabel = document.getElementById('nms-val');

  if (confSlider) {
    dataset.setMinConfidence(parseFloat(confSlider.value));
    confLabel.textContent = dataset.minConfidence.toFixed(2);
  }
  
  if (nmsSlider) {
    dataset.setNmsIoU(parseFloat(nmsSlider.value));
    nmsLabel.textContent = dataset.nmsIoU.toFixed(2);
  }

  // Deselect if the selected annotation was filtered out
  const filtered = dataset.getFilteredAnnotations(currentIndex);
  if (selectedAnnotation && !filtered.find(a => a.id === selectedAnnotation.id)) {
    selectedAnnotation = null;
    updateDetailsPanel(null);
  }

  drawAnnotations(globalLineOptions);
}

window.togglePooledScores = function() {
  const cb = document.getElementById('poolScoresSwitch');
  dataset.setUsePooledScores(cb ? cb.checked : false);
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
  if (!dataset.isLoaded()) return;
  
  const canvas = document.getElementById('annotation-canvas');
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / rect.width;
  const scaleY = canvas.height / rect.height;
  
  const clickX = (e.clientX - rect.left) * scaleX;
  const clickY = (e.clientY - rect.top) * scaleY;

  console.log(`Click Event: (${clickX.toFixed(1)}, ${clickY.toFixed(1)})`);

  // Use the Filtered List for hit-testing
  const visibleAnns = dataset.getFilteredAnnotations(currentIndex);

  const candidates = [];
  // Loop reverse to find top-most first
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

  const originalCategory = dataset.getCategory(ann.category_id);
  const effectiveProb = dataset.getEffectiveProb(ann);
  
  // --- DRILL DOWN LOGIC ---
  // Start with the Root and drill down as long as Marginal Score > minConfidence
  let displayCategoryName = originalCategory.name;
  let displayScore = (effectiveProb && effectiveProb[originalCategory.id] !== undefined) ? effectiveProb[originalCategory.id] : (ann.score !== undefined ? ann.score : null);
  
  if (effectiveProb && effectiveProb.length > 0) {
    // 1. Find Root Node
    const rootId = dataset.getRootId(ann);
    let currentNode = dataset.categoryNodeMap.get(rootId);
    let currentMarginal = effectiveProb[rootId] !== undefined ? effectiveProb[rootId] : 0;

    // If the root itself passes the threshold, we start tracking it
    if (currentMarginal >= dataset.minConfidence) {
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
        if (bestChild && bestChildMarginal >= dataset.minConfidence) {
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
    ${dataset.usePooledScores && dataset.hasPooledProbs(ann.track_id) ? '<span class="badge bg-primary ms-2 fs-6" title="Scores are averaged across the track">Pooled</span>' : ''}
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
  let trueNode = dataset.categoryNodeMap.get(ann.category_id);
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

    let currentCandidates = dataset.hierarchyRoots;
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

  if (dataset.hierarchyRoots) {
    html += dataset.hierarchyRoots.map(root => renderNode(root)).join('');
  }
  
  html += `</div>`;
  contentDiv.innerHTML = html;
}

window.copySelectedAnnotation = async function() {
  if (!selectedAnnotation) return;
  const rawAnn = dataset.getRawAnnotationById(selectedAnnotation.id) || selectedAnnotation;
  const jsonStr = JSON.stringify(rawAnn);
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
  const anns = dataset.getFilteredAnnotations(currentIndex);
  
  anns.forEach(ann => drawAnnotation(ctx, ann, lineOpts));
}

function drawAnnotation(ctx, ann, lineOpts) {
  const category = dataset.getCategory(ann.category_id);
  
  // Resolve Color (Category vs Track)
  let renderColor = lineOpts[category.id]?.color || 'blue';
  const trackColor = colorByTrack ? dataset.getTrackColor(ann.track_id) : null;
  if (trackColor) {
    renderColor = trackColor;
  }
  
  // Clone options and inject our resolved color
  const catOptions = { ...lineOpts[category.id], color: renderColor };
  const isSelected = (selectedAnnotation && selectedAnnotation.id === ann.id);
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
  if (!dataset.isLoaded()) return;
  const imgCount = dataset.getImageCount();
  
  if (index < 0) index = 0;
  if (index >= imgCount) index = imgCount - 1;

  currentIndex = index;
  
  selectedAnnotation = null;
  updateDetailsPanel(null);

  const imgData = dataset.getImageAt(index);
  const imageElement = document.getElementById('coco-image');
  const canvas = document.getElementById('annotation-canvas');
  
  imageElement.onload = () => {
    canvas.width = imageElement.naturalWidth;
    canvas.height = imageElement.naturalHeight;
    updateTimelineUI(index, imgCount - 1);
    drawAnnotations(globalLineOptions);
  };

  imageElement.src = imgData.coco_url;
}

window.navigate = function(delta, unit = 'step') {
  if (!dataset.isLoaded()) return;
  
  const stepInput = document.getElementById('nav-step-size');
  let step = parseInt(stepInput.value, 10) || 1;
  
  if (dataset.isVideoMode) {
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
      if (dataset.isVideoMode) window.togglePlayPause();
      break;
  }
});
