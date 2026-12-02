import { DatasetManager, DEFAULT_PALETTE } from './dataset_manager.js';
import { renderFrame, clearCanvas, hitTestAnnotations } from './canvas_renderer.js';
import { DEFAULT_PARAMS as DEFAULT_TRACK_PARAMS } from './track_postprocess.js';

const dataset = new DatasetManager();
const MAX_TRACKLETS_PER_VIDEO = 1500;
const TRACK_NUMERIC_KEYS = [
  // Shared (Borders & Cleanup)
  'borderMargin',
  'borderExitMinOutwardSpeed',
  'borderVelocityWindow',
  'minTrackletLength',
  // Stage 1: Splitting
  'maxRelVelocity',
  'minVelocityFloorPx',
  'maxAreaRatio',
  'maxGapFrames',
  // Stage 2: Re-linking
  'relinkMaxRelVelocity',
  'relinkMinVelocityFloorPx',
  'relinkMaxAreaRatio',
  'relinkMaxGap',
  'relinkMaxCost',
  'relinkTimeWeight',
  'relinkAreaWeight'
];
const TRACK_BOOLEAN_KEYS = [
  'splitEnabled',
  'relinkEnabled',
  'relinkCategoryStrict',
  'relinkAllowBorderReentry'
];
const TRACK_INTEGER_KEYS = new Set([
  'borderVelocityWindow',
  'minTrackletLength',
  'maxGapFrames',
  'relinkMaxGap'
]);

let currentIndex = 0;
let annotationsVisible = true;
let labelsVisible = false; // Toggle for text labels
let imageScaled = true;
let hierarchyExpandMode = 'best'; // 'collapsed', 'expanded', 'best'
let globalLineOptions = {};
const lineOptions = {};

// Video & View State
let videoFPS = 30;
let fpsDetected = false;
let colorByTrack = false;
let showSegmentation = false;
let showBbox = false;
let showKeypoints = false;
let showTails = false;
let selectedAnnotation = null;
let selectedTrackId = null;
let lastVideoFrameIndex = -1;
let detailsPanel = null;

// Track Post-Processing State
let trackPostProcessEnabled = false;
let trackParams = { ...DEFAULT_TRACK_PARAMS };

function generateCategoryColors(categories, overrides = {}) {
  const options = {};
  categories.forEach((cat, idx) => {
    const defaultColor = DEFAULT_PALETTE[idx % DEFAULT_PALETTE.length];
    const override = overrides[cat.id] || {};
    const endArrows = {};
    if (cat.skeleton) {
      cat.skeleton.forEach(([, j]) => {
        endArrows[j] = { lineEnd: 'circle' };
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

  // Reset and enable/disable Track Post-Processing section based on track availability
  trackPostProcessEnabled = false;
  trackParams = { ...DEFAULT_TRACK_PARAMS };
  syncTrackPostProcessControls(trackParams);
  updateTrackPostProcessSectionState(hasTracks);
  renderTrackPostProcessStatus(null, null);

  // Clear any prior selection when loading a new dataset
  selectedAnnotation = null;
  selectedTrackId = null;
  lastVideoFrameIndex = -1;
  updateDetailsPanel(null, { openDrawer: false });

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
    if (idx !== lastVideoFrameIndex) {
      lastVideoFrameIndex = idx;
      syncSelectionForCurrentFrame({ openDrawer: false });
    }
    drawAnnotations(globalLineOptions);
  } else {
    // Clear canvas if no frame data exists here
    clearCanvas(document.getElementById('annotation-canvas'));
    if (lastVideoFrameIndex !== -1) {
      lastVideoFrameIndex = -1;
      if (selectedAnnotation !== null || selectedTrackId !== null) {
        selectedAnnotation = null;
        updateDetailsPanel(null, { openDrawer: false });
      }
    }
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
  const raw = parseFloat(input.value);
  if (isNaN(raw)) return;
  const val = Math.max(0, Math.round(raw));
  if (slider) {
    const sMin = parseFloat(slider.min);
    const sMax = parseFloat(slider.max);
    slider.value = Math.min(Math.max(val, sMin), sMax);
  }
  applyMinRegionArea(val);
};

window.commitRegionAreaInput = function() {
  const slider = document.getElementById('region-area-slider');
  const input = document.getElementById('region-area-input');
  if (!input) return;
  const raw = parseFloat(input.value);
  const val = isNaN(raw) ? dataset.minRegionArea : Math.max(0, Math.round(raw));
  input.value = val;
  if (slider) {
    const sMin = parseFloat(slider.min);
    const sMax = parseFloat(slider.max);
    slider.value = Math.min(Math.max(val, sMin), sMax);
  }
  applyMinRegionArea(val);
};

function applyFilterRedraw() {
  // Re-sync selection against newly filtered annotations (preserves track lock across temporary filter gaps)
  syncSelectionForCurrentFrame({ openDrawer: false });
  drawAnnotations(globalLineOptions);
}

window.updateConfidenceFromSlider = function() {
  const slider = document.getElementById('conf-slider');
  const input = document.getElementById('conf-input');
  if (!slider) return;
  const val = parseFloat(slider.value);
  if (input) input.value = val;
  dataset.setMinConfidence(val);
  applyFilterRedraw();
};

window.updateConfidenceFromInput = function() {
  const slider = document.getElementById('conf-slider');
  const input = document.getElementById('conf-input');
  if (!input) return;
  const raw = parseFloat(input.value);
  if (isNaN(raw)) return;
  const val = Math.min(1, Math.max(0, raw));
  if (slider) slider.value = val;
  dataset.setMinConfidence(val);
  applyFilterRedraw();
};

window.commitConfidenceInput = function() {
  const slider = document.getElementById('conf-slider');
  const input = document.getElementById('conf-input');
  if (!input) return;
  const raw = parseFloat(input.value);
  const val = isNaN(raw) ? dataset.minConfidence : Math.min(1, Math.max(0, raw));
  input.value = val;
  if (slider) slider.value = val;
  dataset.setMinConfidence(val);
  applyFilterRedraw();
};

window.updateNmsFromSlider = function() {
  const slider = document.getElementById('nms-slider');
  const input = document.getElementById('nms-input');
  if (!slider) return;
  const val = parseFloat(slider.value);
  if (input) input.value = val;
  dataset.setNmsIoU(val);
  applyFilterRedraw();
};

window.updateNmsFromInput = function() {
  const slider = document.getElementById('nms-slider');
  const input = document.getElementById('nms-input');
  if (!input) return;
  const raw = parseFloat(input.value);
  if (isNaN(raw)) return;
  const val = Math.min(1, Math.max(0, raw));
  if (slider) slider.value = val;
  dataset.setNmsIoU(val);
  applyFilterRedraw();
};

window.commitNmsInput = function() {
  const slider = document.getElementById('nms-slider');
  const input = document.getElementById('nms-input');
  if (!input) return;
  const raw = parseFloat(input.value);
  const val = isNaN(raw) ? dataset.nmsIoU : Math.min(1, Math.max(0, raw));
  input.value = val;
  if (slider) slider.value = val;
  dataset.setNmsIoU(val);
  applyFilterRedraw();
};

window.togglePooledScores = function() {
  const cb = document.getElementById('poolScoresSwitch');
  dataset.setUsePooledScores(cb ? cb.checked : false);
  drawAnnotations(globalLineOptions);
  if (selectedAnnotation) {
    updateDetailsPanel(selectedAnnotation, { openDrawer: false });
  }
}

// ---- Track Post-Processing Controls & Safety Guard ----

function updateTrackPostProcessSectionState(hasTracks) {
  const section = document.getElementById('track-pp-section');
  const toggle = document.getElementById('trackPostProcessSwitch');
  const paramsPanel = document.getElementById('track-pp-params');

  if (section) section.classList.toggle('opacity-50', !hasTracks);
  if (toggle) {
    toggle.disabled = !hasTracks;
    toggle.checked = hasTracks && trackPostProcessEnabled;
  }
  if (paramsPanel) {
    paramsPanel.classList.toggle('d-none', !(hasTracks && trackPostProcessEnabled));
  }
}

function updateTrackStageControlStates(params) {
  const applyGroupState = (containerId, enabled) => {
    const container = document.getElementById(containerId);
    if (!container) return;
    container.classList.toggle('opacity-50', !enabled);
    container.querySelectorAll('input').forEach(el => {
      el.disabled = !enabled;
    });
  };

  applyGroupState('track-pp-split-controls', Boolean(params.splitEnabled));
  applyGroupState('track-pp-relink-controls', Boolean(params.relinkEnabled));
}

function syncTrackPostProcessControls(params) {
  for (const key of TRACK_NUMERIC_KEYS) {
    const val = params[key];
    const slider = document.getElementById(`tp-${key}-slider`);
    const input = document.getElementById(`tp-${key}-input`);
    if (input) input.value = val;
    if (slider) {
      const sMin = parseFloat(slider.min);
      const sMax = parseFloat(slider.max);
      slider.value = Math.min(Math.max(val, sMin), sMax);
    }
  }
  for (const key of TRACK_BOOLEAN_KEYS) {
    const cb = document.getElementById(`tp-${key}`);
    if (cb) cb.checked = Boolean(params[key]);
  }
  updateTrackStageControlStates(params);
}

function renderTrackPostProcessStatus(stats, warningMsg) {
  const statsEl = document.getElementById('track-pp-stats');
  const warnEl = document.getElementById('track-pp-warning');

  if (statsEl) {
    if (stats) {
      statsEl.textContent = `Tracks: ${stats.inputTracks} -> ${stats.finalTracks} | Splits: ${stats.splitsPerformed} | Links: ${stats.linksMade} | Dropped: ${stats.droppedTracklets}`;
      statsEl.classList.remove('d-none');
    } else {
      statsEl.textContent = '';
      statsEl.classList.add('d-none');
    }
  }

  if (warnEl) {
    if (warningMsg) {
      warnEl.textContent = warningMsg;
      warnEl.classList.remove('d-none');
    } else {
      warnEl.textContent = '';
      warnEl.classList.add('d-none');
    }
  }
}

function runTrackPostProcessing(nextEnabled, candidateParams) {
  if (!dataset.isLoaded()) return;

  const res = dataset.applyTrackPostProcessing(nextEnabled, candidateParams, MAX_TRACKLETS_PER_VIDEO);

  if (!res.ok) {
    // Safety guard triggered: revert controls to last valid state and inform user
    syncTrackPostProcessControls(trackParams);
    const toggle = document.getElementById('trackPostProcessSwitch');
    if (toggle) toggle.checked = trackPostProcessEnabled;
    const paramsPanel = document.getElementById('track-pp-params');
    if (paramsPanel) paramsPanel.classList.toggle('d-none', !trackPostProcessEnabled);

    const msg = res.reason === 'limit_exceeded'
      ? `Reverted: split produced ${res.maxN} tracklets in a video (safety limit: ${res.limit}).`
      : 'Track post-processing could not be applied.';
    renderTrackPostProcessStatus(dataset.lastTrackStats, msg);
    return;
  }

  trackPostProcessEnabled = nextEnabled;
  trackParams = { ...candidateParams };
  updateTrackStageControlStates(trackParams);

  const paramsPanel = document.getElementById('track-pp-params');
  if (paramsPanel) paramsPanel.classList.toggle('d-none', !trackPostProcessEnabled);

  renderTrackPostProcessStatus(res.stats, null);

  // Re-sync selection against the updated active dataset (track_id may have been renumbered or dropped)
  if (selectedAnnotation) {
    const filtered = dataset.getFilteredAnnotations(currentIndex);
    const match = filtered.find(a => a.id === selectedAnnotation.id) || null;
    selectedAnnotation = match;
    selectedTrackId = (match && match.track_id !== undefined && match.track_id !== null)
      ? String(match.track_id)
      : null;
    updateDetailsPanel(selectedAnnotation, { openDrawer: false });
  } else if (selectedTrackId !== null) {
    if (!dataset.annotationsByTrack.has(selectedTrackId)) {
      selectedTrackId = null;
      updateDetailsPanel(null, { openDrawer: false });
    } else {
      syncSelectionForCurrentFrame({ openDrawer: false });
    }
  }

  drawAnnotations(globalLineOptions);
}

window.toggleTrackPostProcessing = function() {
  const toggle = document.getElementById('trackPostProcessSwitch');
  const nextEnabled = toggle ? toggle.checked : false;
  runTrackPostProcessing(nextEnabled, trackParams);
};

window.syncTrackParamInput = function(key) {
  const slider = document.getElementById(`tp-${key}-slider`);
  const input = document.getElementById(`tp-${key}-input`);
  if (slider && input) {
    input.value = slider.value;
  }
};

window.commitTrackParamFromSlider = function(key) {
  const slider = document.getElementById(`tp-${key}-slider`);
  const input = document.getElementById(`tp-${key}-input`);
  if (!slider) return;
  const val = parseFloat(slider.value);
  if (input) input.value = val;
  if (!trackPostProcessEnabled) {
    trackParams[key] = val;
    return;
  }
  runTrackPostProcessing(true, { ...trackParams, [key]: val });
};

window.commitTrackParamFromSwitch = function(key) {
  const cb = document.getElementById(`tp-${key}`);
  if (!cb) return;
  const val = Boolean(cb.checked);
  if (!trackPostProcessEnabled) {
    trackParams[key] = val;
    updateTrackStageControlStates(trackParams);
    return;
  }
  runTrackPostProcessing(true, { ...trackParams, [key]: val });
};

window.resetTrackPostProcessDefaults = function() {
  const defaults = { ...DEFAULT_TRACK_PARAMS };
  syncTrackPostProcessControls(defaults);
  if (!trackPostProcessEnabled) {
    trackParams = defaults;
    return;
  }
  runTrackPostProcessing(true, defaults);
};

function syncSelectionForCurrentFrame({ openDrawer = false } = {}) {
  if (!dataset.isLoaded()) return;

  const filtered = dataset.getFilteredAnnotations(currentIndex);
  if (selectedTrackId !== null) {
    selectedAnnotation = filtered.find(
      a => a.track_id !== undefined && a.track_id !== null && String(a.track_id) === selectedTrackId
    ) || null;
    updateDetailsPanel(selectedAnnotation, { openDrawer });
  } else if (selectedAnnotation !== null) {
    const match = filtered.find(a => a.id === selectedAnnotation.id) || null;
    if (!match) {
      selectedAnnotation = null;
      updateDetailsPanel(null, { openDrawer: false });
    }
  }
}

window.clearSelection = function() {
  selectedAnnotation = null;
  selectedTrackId = null;
  drawAnnotations(globalLineOptions);
  updateDetailsPanel(null, { openDrawer: false });
};

function handleCanvasClick(e) {
  if (!dataset.isLoaded()) return;
  
  const canvas = document.getElementById('annotation-canvas');
  const visibleAnns = dataset.getFilteredAnnotations(currentIndex);
  const { clickX, clickY, candidates } = hitTestAnnotations(
    canvas,
    e.clientX,
    e.clientY,
    visibleAnns,
    dataset
  );

  console.log(`Click Event: (${clickX.toFixed(1)}, ${clickY.toFixed(1)})`);
  console.log(`Candidates found: ${candidates.length}`, candidates.map(c => c.id));

  if (candidates.length === 0) {
    selectedAnnotation = null;
    selectedTrackId = null;
    console.log("No candidates. Deselecting.");
  } else {
    const currentSelIdx = selectedAnnotation ? candidates.findIndex(c => c.id === selectedAnnotation.id) : -1;
    console.log(`Current Selection ID: ${selectedAnnotation ? selectedAnnotation.id : 'null'} | Index in candidates: ${currentSelIdx}`);

    if (currentSelIdx !== -1) {
      const nextIndex = (currentSelIdx + 1) % candidates.length;
      selectedAnnotation = candidates[nextIndex];
      console.log(`Cycling to next index: ${nextIndex} (ID: ${selectedAnnotation.id})`);
    } else {
      selectedAnnotation = candidates[0];
      console.log(`Selecting top-most: (ID: ${selectedAnnotation.id})`);
    }

    selectedTrackId = (selectedAnnotation.track_id !== undefined && selectedAnnotation.track_id !== null)
      ? String(selectedAnnotation.track_id)
      : null;
  }

  drawAnnotations(globalLineOptions);
  updateDetailsPanel(selectedAnnotation, { openDrawer: Boolean(selectedAnnotation) });
}

function updateDetailsPanel(ann, { openDrawer = false } = {}) {
  if (!detailsPanel) {
    const el = document.getElementById('sidebarDetails');
    if (window.bootstrap) {
      detailsPanel = new bootstrap.Offcanvas(el);
    }
  }

  const contentDiv = document.getElementById('details-content');
  
  if (!ann) {
    if (selectedTrackId !== null) {
      contentDiv.innerHTML = `
        <div class="mb-3 p-3 bg-secondary bg-opacity-10 rounded border border-secondary">
          <div class="d-flex justify-content-between align-items-center mb-1">
            <h6 class="text-info text-uppercase small fw-bold mb-0">Following Track</h6>
            <button type="button" class="btn btn-outline-secondary btn-sm py-0 px-2" onclick="clearSelection()" title="Stop following this track (Esc)">
              <i class="bi bi-x-lg"></i> Stop
            </button>
          </div>
          <div class="fs-5 text-light">Track #${selectedTrackId}</div>
          <div class="small text-secondary mt-1 fst-italic">Not visible on this frame (gap, ended, or filtered out).</div>
        </div>`;
    } else {
      contentDiv.innerHTML = `
        <div class="text-center text-secondary mt-5">
          <i class="bi bi-hand-index fs-1"></i>
          <p class="mt-2">Select an annotation on the image to view detailed probability scores.</p>
        </div>`;
    }
    return;
  }

  if (openDrawer && detailsPanel) detailsPanel.show();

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
      updateDetailsPanel(selectedAnnotation, { openDrawer: false });
    }
  }
}

function drawAnnotations(lineOpts = {}) {
  const canvas = document.getElementById('annotation-canvas');
  renderFrame(canvas, dataset, currentIndex, {
    lineOpts,
    annotationsVisible,
    colorByTrack,
    showSegmentation,
    showBbox,
    showKeypoints,
    showTails,
    labelsVisible,
    selectedAnnotation
  });
}

function showImage(index) {
  if (!dataset.isLoaded()) return;
  const imgCount = dataset.getImageCount();
  
  if (index < 0) index = 0;
  if (index >= imgCount) index = imgCount - 1;

  currentIndex = index;
  syncSelectionForCurrentFrame({ openDrawer: false });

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
    case 'escape': window.clearSelection(); break;
    case ' ': 
      e.preventDefault(); // stop page scroll
      if (dataset.isVideoMode) window.togglePlayPause();
      break;
  }
});

function initViewer() {
  const canvas = document.getElementById('annotation-canvas');
  if (canvas) {
    canvas.addEventListener('click', handleCanvasClick);
  }

  const savedUrl = localStorage.getItem('coco_json_url');
  const savedHierUrl = localStorage.getItem('coco_hierarchy_url');
  const urlInput = document.getElementById('json-url');
  const hierInput = document.getElementById('hierarchy-url');
  if (savedUrl && urlInput) urlInput.value = savedUrl;
  if (savedHierUrl !== null && hierInput) hierInput.value = savedHierUrl;
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', initViewer);
} else {
  initViewer();
}
