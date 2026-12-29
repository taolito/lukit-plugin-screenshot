import type { DesktopWindowInfo, ElementRectInfo } from "@taolito/lukit-plugin-sdk";
import {
  isHostUiProbeSupported,
  uiProbeClearSnapshot,
  uiProbeInspectAt,
} from "./ui-probe";
import {
  getLukit,
  getSelfLabel as getWindowSelfLabel,
  syncTheme,
  loadSettings,
  type CaptureSessionPayload,
  type ColorFormat,
  type PluginSettings,
} from "./sdk";
import { ICONS } from "./icons";
import {
  loadWasmCore,
  warmupRegionWorker,
  wasmRegionInitAsync,
  wasmRegionFreeAsync,
} from "./wasm-bridge";
import { UiTreeSpatialIndex } from "./ui-tree-index";
import {
  COLORS,
  CURSOR_ROTATE,
  IGNORED_PROCESS_NAMES,
  IGNORED_WINDOW_TITLES,
  MAX_HISTORY,
  type Annotation,
  type OverlayPhase,
  type Rect,
  type ToolKind,
} from "./overlay/types";
import {
  clampRectToBounds,
  computeMonitorUiScaleAt,
  findMonitorForPoint,
  findMonitorForRect,
  formatColor as formatRgbColor,
  getHandles,
  hitHandle,
  normalizeRect,
  pointInRect,
} from "./overlay/geometry";
import {
  cloneAnnotations,
  cursorForResizeHandle,
  drawAnnotation,
  drawAnnotationSelection,
  findTopAnnotationAt as findTopInteractiveAnnotationAt,
  getAnnotationBounds,
  hasFilteredAnnotations,
  hitAnnotationHandle,
  hitTestAnnotation,
  isAnnotationInteractive as checkAnnotationInteractive,
  localToWorld,
  measureTextBox,
  nextAnnoId,
  rebuildFilteredLayer as rebuildFilteredLayerCanvas,
  worldToLocal,
} from "./overlay/annotations";
import { createOverlayExporter } from "./overlay/export";
import { createSmartSnapController } from "./overlay/snap";
import { createMagnifierController } from "./overlay/magnifier";
import { createOcrUiController } from "./overlay/ocr-ui";
import {
  captureSelfSession,
  decodeFreshCachedSession,
  extractSessionFromParams,
  parseHashMode,
  waitTwoAnimationFrames,
} from "./overlay/session";

const lukit = getLukit({ bindEscapeKey: false });
function getSelfLabel(): string | undefined {
  return getWindowSelfLabel(lukit);
}

let settings: PluginSettings;
let session: CaptureSessionPayload | null = null;
let lastLoadedSessionId: string | null = null;
let inFlightSessionId: string | null = null;
let sessionLoadSeq = 0;
let rawRgba: Uint8ClampedArray | null = null;

// Dual-layer canvas: static background + lightweight transparent interactive overlay
let bgCanvas: HTMLCanvasElement;
let bgCtx: CanvasRenderingContext2D;
let origImageData: ImageData | null = null;
let screenCanvas: HTMLCanvasElement;
let screenCtx: CanvasRenderingContext2D;
let uiRoot: HTMLElement;

// Multi-monitor & smart region sources
let monitorRectsCss: Rect[] = [];
let monitorScales: number[] = [];
let windowsList: DesktopWindowInfo[] = [];
let uiTreeIndex: UiTreeSpatialIndex | null = null;
let wasmRegionReady = false;
let hostUiSnapshotActive = false;

// Selection & interaction state
let selection: Rect | null = null;
let phase: OverlayPhase = "idle";
let resizeHandle = "";
let dragStart = { x: 0, y: 0 };
let origSel: Rect = { x: 0, y: 0, w: 0, h: 0 };
let cursorPos = { x: 0, y: 0 };
let colorFmt: ColorFormat = "HEX";

// Annotation state
let activeTool: ToolKind = "select";
let activeColor = COLORS[0];
let activeStroke = 3;
let activeFontSize = 20;
let activeStepSize = 14;
let activeMosaicSize = 12;
let stepCounter = 1;
let annotations: Annotation[] = [];
let undoStack: Annotation[][] = [];
let redoStack: Annotation[][] = [];
let draftAnno: Annotation | null = null;
let selectedAnnoId: string | null = null;
let annoDragHandle = "";
let annoDragOrig: Annotation | null = null;
let annoDragOrigBounds: { x: number; y: number; w: number; h: number; cx: number; cy: number } | null = null;
let annoDragBeforeSnapshot: Annotation[] | null = null;
let annoDragChanged = false;

// Persistent DOM elements (created ONCE, zero innerHTML thrash)
let scrimFullEl: HTMLDivElement;
let scrimTopEl: HTMLDivElement;
let scrimBottomEl: HTMLDivElement;
let scrimLeftEl: HTMLDivElement;
let scrimRightEl: HTMLDivElement;
let selectionFrameEl: HTMLDivElement;
let selectionHandlesEl: HTMLDivElement[] = [];
let lastHandlesVisible: boolean | null = null;
let lastFrameKey = "";
let lastAnnoDirtyRect: Rect | null = null;
let subSizeSliderEl: HTMLInputElement | null = null;
let subSizeNumEl: HTMLInputElement | null = null;
let selectionFrameWasHidden = true;
let tooltipEl: HTMLDivElement;
let sizeBadgeEl: HTMLDivElement;
let toolbarEl: HTMLDivElement;
let subToolbarEl: HTMLDivElement;
let toastEl: HTMLDivElement;
let toastTimer: number | null = null;

// Cached UI dimensions (avoid forced layout reflow during mousemove/drag)
let cachedBarW = 0;
let cachedBarH = 36;
let cachedSubW = 0;
let cachedSubH = 34;
let cachedBadgeW = 104;
let cachedBadgeH = 22;
let annoCanvasHasPixels = false;

const toolBtnMap = new Map<ToolKind, HTMLButtonElement>();
let undoBtnEl: HTMLButtonElement;
let redoBtnEl: HTMLButtonElement;

// rAF render scheduler
let rafId: number | null = null;
let dirtySnap = false;
let dirtySelection = false;
let dirtyCanvas = false;
let dirtyMag = false;
let dirtyBadge = false;
let dirtyToolbar = false;

function pushUndoSnapshot(snapshot?: Annotation[]): void {
  undoStack.push(snapshot ?? cloneAnnotations(annotations));
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack = [];
  updateUndoRedoButtons();
}

function isAnnotationInteractive(a: Annotation): boolean {
  return checkAnnotationInteractive(a, activeTool);
}

function findTopAnnotationAt(wx: number, wy: number): Annotation | null {
  return findTopInteractiveAnnotationAt(annotations, activeTool, wx, wy);
}

function formatColor(r: number, g: number, b: number): string {
  return formatRgbColor(r, g, b, colorFmt);
}

function getSelectedAnnotation(): Annotation | null {
  if (!selectedAnnoId) return null;
  return annotations.find((a) => a.id === selectedAnnoId) ?? null;
}

async function rebuildFilteredLayer(): Promise<void> {
  await rebuildFilteredLayerCanvas(origImageData, bgCtx, annotations, rectCssToPhys);
}

function scheduleFrame(opts?: {
  snap?: boolean;
  selection?: boolean;
  canvas?: boolean;
  mag?: boolean;
  badge?: boolean;
  toolbar?: boolean;
}): void {
  if (opts?.snap) dirtySnap = true;
  if (!opts || opts.selection || opts.canvas) dirtySelection = true;
  if (!opts || opts.canvas) dirtyCanvas = true;
  if (opts?.mag) dirtyMag = true;
  if (opts?.badge) dirtyBadge = true;
  if (opts?.toolbar) dirtyToolbar = true;
  if (rafId !== null) return;
  rafId = window.requestAnimationFrame(flushFrame);
}

function flushFrame(): void {
  rafId = null;
  if (dirtySnap) {
    dirtySnap = false;
    if (phase === "idle") {
      snap.updateSmartSnap(cursorPos.x, cursorPos.y);
    }
  }
  if (dirtySelection) {
    dirtySelection = false;
    updateSelectionFrameDOM();
  }
  if (dirtyCanvas) {
    dirtyCanvas = false;
    renderCanvas();
  }
  if (dirtyBadge) {
    dirtyBadge = false;
    updateSizeBadge();
  }
  if (dirtyMag) {
    dirtyMag = false;
    magnifier.update();
  }
  if (dirtyToolbar) {
    dirtyToolbar = false;
    updateToolbarVisibilityAndPosition();
  }
}

function scaleX(): number {
  return bgCanvas.width / Math.max(1, window.innerWidth);
}
function scaleY(): number {
  return bgCanvas.height / Math.max(1, window.innerHeight);
}

function cssToPhys(x: number, y: number): { x: number; y: number } {
  return { x: Math.round(x * scaleX()), y: Math.round(y * scaleY()) };
}

function rectCssToPhys(r: Rect): Rect {
  const sx = scaleX();
  const sy = scaleY();
  const x = Math.max(0, Math.min(bgCanvas.width - 1, Math.round(r.x * sx)));
  const y = Math.max(0, Math.min(bgCanvas.height - 1, Math.round(r.y * sy)));
  const w = Math.max(1, Math.min(bgCanvas.width - x, Math.round(r.w * sx)));
  const h = Math.max(1, Math.min(bgCanvas.height - y, Math.round(r.h * sy)));
  return { x, y, w, h };
}

function rectPhysToCss(x: number, y: number, w: number, h: number): Rect {
  const vx = session?.virtualX ?? 0;
  const vy = session?.virtualY ?? 0;
  const sx = scaleX();
  const sy = scaleY();
  return {
    x: (x - vx) / sx,
    y: (y - vy) / sy,
    w: w / sx,
    h: h / sy,
  };
}


function refreshMonitorRectsCss(): void {
  if (!session) return;
  if (window.innerWidth < 200 || window.innerHeight < 120) return;
  if (session.displays && session.displays.length > 0) {
    monitorRectsCss = session.displays.map((d) => rectPhysToCss(d.x, d.y, d.width, d.height));
    monitorScales = session.displays.map((d) => (d.scaleFactor && d.scaleFactor > 0 ? d.scaleFactor : 1));
  } else {
    monitorRectsCss = [{ x: 0, y: 0, w: window.innerWidth, h: window.innerHeight }];
    monitorScales = [window.devicePixelRatio || 1];
  }
}

function getMonitorUiScaleAt(x: number, y: number): number {
  return computeMonitorUiScaleAt(monitorRectsCss, monitorScales, scaleX(), x, y);
}

function getMonitorUiScaleForRect(r: Rect): number {
  return getMonitorUiScaleAt(r.x + r.w / 2, r.y + r.h / 2);
}

function getMonitorForPoint(x: number, y: number): Rect {
  return findMonitorForPoint(monitorRectsCss, x, y);
}

function getMonitorForRect(r: Rect): Rect {
  return findMonitorForRect(monitorRectsCss, r);
}

// O(1) memory pixel lookup — ZERO GPU readback stall
function samplePixelFast(cssX: number, cssY: number): [number, number, number] {
  if (!rawRgba || !session) return [0, 0, 0];
  const p = cssToPhys(cssX, cssY);
  const px = Math.min(session.width - 1, Math.max(0, p.x));
  const py = Math.min(session.height - 1, Math.max(0, p.y));
  const idx = (py * session.width + px) * 4;
  return [rawRgba[idx], rawRgba[idx + 1], rawRgba[idx + 2]];
}

function showToast(msg: string, ms = 1600): void {
  if (!toastEl) return;
  toastEl.textContent = msg;
  const mon = selection ? getMonitorForRect(selection) : getMonitorForPoint(cursorPos.x, cursorPos.y);
  const toastScale = getMonitorUiScaleAt(mon.x + mon.w / 2, mon.y + 24);
  toastEl.style.setProperty("--ui-scale", String(toastScale));
  toastEl.style.left = `${Math.round(mon.x + mon.w / 2)}px`;
  toastEl.style.top = `${Math.round(mon.y + 24 * toastScale)}px`;
  toastEl.classList.add("visible");
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove("visible"), ms);
}


const snap = createSmartSnapController({
  lukit,
  getPhase: () => phase,
  getSettings: () => settings,
  getSession: () => session,
  getSessionLoadSeq: () => sessionLoadSeq,
  getCursorPos: () => cursorPos,
  getUiTreeIndex: () => uiTreeIndex,
  getWindowsList: () => windowsList,
  isWasmRegionReady: () => wasmRegionReady,
  isHostUiSnapshotActive: () => hostUiSnapshotActive,
  scaleX,
  scaleY,
  cssToPhys,
  rectCssToPhys,
  rectPhysToCss,
  getMonitorForPoint,
  scheduleFrame,
});

const exporter = createOverlayExporter({
  lukit,
  getSelfLabel,
  getSession: () => session,
  getSettings: () => settings,
  setSettings: (next) => {
    settings = next;
  },
  getSelection: () => selection,
  getAnnotations: () => annotations,
  getBgCanvas: () => bgCanvas,
  scaleX,
  scaleY,
  rectCssToPhys,
  clearSelectedAnnotation: () => {
    selectedAnnoId = null;
  },
  closeOverlay,
  showToast,
  onOcrStateChange: (st) => {
    ocrUi.applyState(st);
  },
});

const magnifier = createMagnifierController({
  getPhase: () => phase,
  getCursorPos: () => cursorPos,
  getRawRgba: () => rawRgba,
  getSession: () => session,
  samplePixelFast,
  cssToPhys,
  getMonitorForPoint,
  getMonitorUiScaleAt,
  formatColor,
});

const ocrUi = createOcrUiController({
  lukit,
  getSettings: () => settings,
  setSettings: (next) => {
    settings = next;
  },
  getSelection: () => selection,
  getCursorPos: () => cursorPos,
  rectCssToPhys,
  getMonitorForPoint,
  getMonitorForRect,
  getMonitorUiScaleAt,
  getMonitorUiScaleForRect,
  bindTooltip,
  showToast,
  closeOverlay,
  scheduleFrame,
});

function updateHoverCursor(x: number, y: number): void {
  if (!screenCanvas) return;
  if (phase === "anno-rotate") {
    screenCanvas.style.cursor = "grabbing";
    return;
  }
  if (phase === "anno-move" || phase === "moving") {
    screenCanvas.style.cursor = "move";
    return;
  }
  if (phase !== "selected" || !selection) {
    screenCanvas.style.cursor = "crosshair";
    return;
  }

  // 1. Check selected annotation handles first (only if editable in current tool)
  const selAnno = getSelectedAnnotation();
  if (selAnno && isAnnotationInteractive(selAnno)) {
    const ah = hitAnnotationHandle(selAnno, x, y);
    if (ah === "rotate") {
      screenCanvas.style.cursor = CURSOR_ROTATE;
      return;
    }
    if (ah === "p1" || ah === "p2") {
      screenCanvas.style.cursor = "grab";
      return;
    }
    if (ah) {
      screenCanvas.style.cursor = cursorForResizeHandle(ah, selAnno.rotation);
      return;
    }
    if (hitTestAnnotation(selAnno, x, y)) {
      screenCanvas.style.cursor = "move";
      return;
    }
  }

  // 2. Check selection box 8 resize handles
  const sh = hitHandle(selection, x, y);
  if (sh) {
    screenCanvas.style.cursor = cursorForResizeHandle(sh, 0);
    return;
  }

  // 3. Check hover over any existing annotation
  if (findTopAnnotationAt(x, y)) {
    screenCanvas.style.cursor = "move";
    return;
  }

  // 4. Inside selection
  if (pointInRect(selection, x, y)) {
    if (activeTool === "select") {
      screenCanvas.style.cursor = "move";
    } else if (activeTool === "text") {
      screenCanvas.style.cursor = "text";
    } else {
      screenCanvas.style.cursor = "crosshair";
    }
    return;
  }

  screenCanvas.style.cursor = "crosshair";
}

async function deleteSelectedAnnotation(): Promise<void> {
  if (!selectedAnnoId) return;
  const idx = annotations.findIndex((a) => a.id === selectedAnnoId);
  if (idx < 0) return;
  pushUndoSnapshot();
  const [removed] = annotations.splice(idx, 1);
  selectedAnnoId = null;
  if (removed.kind === "mosaic" || removed.kind === "blur") {
    await rebuildFilteredLayer();
  }
  updateUndoRedoButtons();
  rebuildSubToolbarContent();
  scheduleFrame({ canvas: true, toolbar: true });
}

function setScrimEdgesVisible(visible: boolean): void {
  if (!scrimTopEl) return;
  scrimTopEl.classList.toggle("hidden", !visible);
  scrimBottomEl.classList.toggle("hidden", !visible);
  scrimLeftEl.classList.toggle("hidden", !visible);
  scrimRightEl.classList.toggle("hidden", !visible);
}

function setSelectionAnimEnabled(enabled: boolean): void {
  if (selectionFrameEl) selectionFrameEl.classList.toggle("is-anim", enabled);
  if (scrimTopEl) {
    scrimTopEl.classList.toggle("is-anim", enabled);
    scrimBottomEl.classList.toggle("is-anim", enabled);
    scrimLeftEl.classList.toggle("is-anim", enabled);
    scrimRightEl.classList.toggle("is-anim", enabled);
  }
}

function updateSelectionFrameDOM(): void {
  if (!selectionFrameEl || !scrimFullEl) return;

  if (bgCanvas.style.visibility !== "visible") {
    bgCanvas.style.visibility = "visible";
  }

  const activeRect = selection ?? snap.getHoverSnapRect();
  if (activeRect && activeRect.w > 1 && activeRect.h > 1) {
    const rx = Math.round(activeRect.x);
    const ry = Math.round(activeRect.y);
    const rw = Math.max(1, Math.round(activeRect.w));
    const rh = Math.max(1, Math.round(activeRect.h));
    const uiScale = getMonitorUiScaleForRect(activeRect);
    const isHover = !selection;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const frameKey = `${rx},${ry},${rw},${rh},${uiScale},${isHover ? 1 : 0},${vw},${vh}`;

    if (selectionFrameWasHidden || frameKey !== lastFrameKey) {
      lastFrameKey = frameKey;
      const shouldAnim = isHover && !selectionFrameWasHidden;
      setSelectionAnimEnabled(shouldAnim);
      scrimFullEl.classList.add("hidden");
      setScrimEdgesVisible(true);

      const x1 = Math.max(0, Math.min(vw, rx));
      const y1 = Math.max(0, Math.min(vh, ry));
      const x2 = Math.max(x1, Math.min(vw, rx + rw));
      const y2 = Math.max(y1, Math.min(vh, ry + rh));
      const midH = Math.max(0, y2 - y1);

      scrimTopEl.style.transform = `translate3d(0px,0px,0px) scale(${vw},${y1})`;
      scrimBottomEl.style.transform = `translate3d(0px,${y2}px,0px) scale(${vw},${Math.max(0, vh - y2)})`;
      scrimLeftEl.style.transform = `translate3d(0px,${y1}px,0px) scale(${x1},${midH})`;
      scrimRightEl.style.transform = `translate3d(${x2}px,${y1}px,0px) scale(${Math.max(0, vw - x2)},${midH})`;

      selectionFrameEl.style.setProperty("--ui-scale", String(uiScale));
      selectionFrameEl.classList.remove("hidden", "is-live", "is-live-gif");
      selectionFrameEl.classList.toggle("is-hover", isHover);
      selectionFrameEl.style.transform = `translate3d(${rx}px,${ry}px,0px)`;
      selectionFrameEl.style.width = `${rw}px`;
      selectionFrameEl.style.height = `${rh}px`;
      selectionFrameWasHidden = false;
    }

    const showHandles = Boolean(selection);
    if (lastHandlesVisible !== showHandles) {
      lastHandlesVisible = showHandles;
      for (const h of selectionHandlesEl) {
        h.classList.toggle("hidden", !showHandles);
      }
    }

    ocrUi.syncLayerToSelection(selection);
  } else {
    if (!selectionFrameWasHidden) {
      setSelectionAnimEnabled(false);
      selectionFrameEl.classList.add("hidden");
      selectionFrameWasHidden = true;
      lastFrameKey = "";
    }
    setScrimEdgesVisible(false);
    scrimFullEl.classList.remove("hidden");
    ocrUi.syncLayerToSelection(null);
  }
}

function ensureAnnotationCanvasSized(): void {
  if (!session || !screenCanvas) return;
  if (screenCanvas.width !== session.width || screenCanvas.height !== session.height) {
    screenCanvas.width = session.width;
    screenCanvas.height = session.height;
    lastAnnoDirtyRect = null;
  }
}

function clearAnnotationDirtyRect(): void {
  if (!annoCanvasHasPixels) return;
  if (lastAnnoDirtyRect) {
    const pad = 32;
    const cx = Math.max(0, lastAnnoDirtyRect.x - pad);
    const cy = Math.max(0, lastAnnoDirtyRect.y - pad);
    const cw = Math.min(screenCanvas.width - cx, lastAnnoDirtyRect.w + pad * 2);
    const ch = Math.min(screenCanvas.height - cy, lastAnnoDirtyRect.h + pad * 2);
    if (cw > 0 && ch > 0) {
      screenCtx.clearRect(cx, cy, cw, ch);
    }
  } else {
    screenCtx.clearRect(0, 0, screenCanvas.width, screenCanvas.height);
  }
}

// Lightweight annotation-only canvas render (lazy GPU allocation + local dirty-rect clear!)
function renderCanvas(): void {
  const hasAnnos = annotations.length > 0 || draftAnno !== null;
  if (!hasAnnos) {
    if (annoCanvasHasPixels) {
      clearAnnotationDirtyRect();
      lastAnnoDirtyRect = null;
      annoCanvasHasPixels = false;
    }
    return;
  }

  ensureAnnotationCanvasSized();
  const sx = scaleX();
  const sy = scaleY();
  clearAnnotationDirtyRect();
  annoCanvasHasPixels = true;

  if (selection && selection.w > 1 && selection.h > 1) {
    const pr = rectCssToPhys(selection);
    lastAnnoDirtyRect = pr;
    screenCtx.save();
    screenCtx.beginPath();
    screenCtx.rect(pr.x, pr.y, pr.w, pr.h);
    screenCtx.clip();
    for (const a of annotations) {
      drawAnnotation(screenCtx, a, sx, sy);
    }
    const selAnno = getSelectedAnnotation();
    if (selAnno && isAnnotationInteractive(selAnno)) {
      drawAnnotationSelection(screenCtx, selAnno, sx, sy);
    }
    if (draftAnno) {
      if (draftAnno.kind === "mosaic" || draftAnno.kind === "blur") {
        const dr = rectCssToPhys(normalizeRect(draftAnno.x1, draftAnno.y1, draftAnno.x2, draftAnno.y2));
        screenCtx.strokeStyle = "#3aa0ff";
        screenCtx.setLineDash([6, 4]);
        screenCtx.lineWidth = Math.max(1.5, Math.round(1.5 * sx));
        screenCtx.strokeRect(dr.x, dr.y, dr.w, dr.h);
      } else {
        drawAnnotation(screenCtx, draftAnno, sx, sy);
      }
    }
    screenCtx.restore();
  } else {
    lastAnnoDirtyRect = null;
  }
}

function showTooltipFor(target: HTMLElement, text: string): void {
  if (!tooltipEl || !text) return;
  tooltipEl.textContent = text;
  tooltipEl.classList.remove("hidden");
  const rect = target.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const mon = getMonitorForPoint(cx, cy);
  const s = getMonitorUiScaleAt(cx, cy);
  const tw = (tooltipEl.offsetWidth || 80) * s;
  const th = (tooltipEl.offsetHeight || 22) * s;
  const gap = 6 * s;
  const left = Math.max(mon.x + gap, Math.min(mon.x + mon.w - tw - gap, cx - tw / 2));
  const above = rect.top - th - gap;
  const top = above >= mon.y + gap ? above : Math.min(mon.y + mon.h - th - gap, rect.bottom + gap);
  tooltipEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0) scale(${s})`;
}

function hideTooltip(): void {
  if (tooltipEl) tooltipEl.classList.add("hidden");
}

function bindTooltip(el: HTMLElement, text: string): void {
  el.dataset.tip = text;
  el.addEventListener("mouseenter", () => showTooltipFor(el, el.dataset.tip || ""));
  el.addEventListener("mouseleave", hideTooltip);
  el.addEventListener("mousedown", hideTooltip);
}

function buildPersistentUI(): void {
  uiRoot.innerHTML = "";

  // 0. Pure GPU-Composited 4-Panel Scrim & Crisp Selection Frame (8 handles)
  scrimFullEl = document.createElement("div");
  scrimFullEl.className = "selection-scrim-full";
  uiRoot.appendChild(scrimFullEl);

  const makeScrimEdge = () => {
    const el = document.createElement("div");
    el.className = "selection-scrim-edge hidden";
    uiRoot.appendChild(el);
    return el;
  };
  scrimTopEl = makeScrimEdge();
  scrimBottomEl = makeScrimEdge();
  scrimLeftEl = makeScrimEdge();
  scrimRightEl = makeScrimEdge();

  selectionFrameEl = document.createElement("div");
  selectionFrameEl.className = "selection-frame hidden";
  selectionHandlesEl = [];
  const handlePositions: Array<[string, string, string]> = [
    ["nw", "0%", "0%"],
    ["n", "50%", "0%"],
    ["ne", "100%", "0%"],
    ["e", "100%", "50%"],
    ["se", "100%", "100%"],
    ["s", "50%", "100%"],
    ["sw", "0%", "100%"],
    ["w", "0%", "50%"],
  ];
  for (const [, lx, ly] of handlePositions) {
    const hEl = document.createElement("div");
    hEl.className = "selection-handle hidden";
    hEl.style.left = lx;
    hEl.style.top = ly;
    selectionFrameEl.appendChild(hEl);
    selectionHandlesEl.push(hEl);
  }
  uiRoot.appendChild(selectionFrameEl);

  // 0.5 Direct OCR Text Selection Overlay
  ocrUi.mountLayer(uiRoot);

  // 0.6 Custom Multi-Monitor Safe Tooltip
  tooltipEl = document.createElement("div");
  tooltipEl.className = "overlay-tooltip hidden";
  uiRoot.appendChild(tooltipEl);

  // 1. Size Badge
  sizeBadgeEl = document.createElement("div");
  sizeBadgeEl.className = "overlay-size-badge hidden";
  uiRoot.appendChild(sizeBadgeEl);

  // 2. 15x10 Pixel Magnifier
  magnifier.mount(uiRoot);

  // 3. Compact Icon-Only Floating Toolbar (NO text clutter, auto-fit width)
  toolbarEl = document.createElement("div");
  toolbarEl.className = "floating-toolbar hidden";

  const tools: Array<{ id: ToolKind; icon: string; title: string }> = [
    { id: "rect", icon: ICONS.rect, title: "矩形 (1)" },
    { id: "ellipse", icon: ICONS.ellipse, title: "椭圆 (2)" },
    { id: "arrow", icon: ICONS.arrow, title: "箭头 (3)" },
    { id: "line", icon: ICONS.line, title: "直线 (4)" },
    { id: "pen", icon: ICONS.pen, title: "画笔 (5)" },
    { id: "highlighter", icon: ICONS.highlighter, title: "荧光笔 (6)" },
    { id: "text", icon: ICONS.text, title: "文字 (7)" },
    { id: "step", icon: ICONS.step, title: "序号 (8)" },
    { id: "mosaic", icon: ICONS.mosaic, title: "马赛克 (9)" },
    { id: "blur", icon: ICONS.blur, title: "高斯模糊 (0)" },
  ];

  for (const t of tools) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tool-btn";
    btn.innerHTML = t.icon;
    bindTooltip(btn, t.title);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      setActiveTool(activeTool === t.id ? "select" : t.id);
    });
    toolBtnMap.set(t.id, btn);
    toolbarEl.appendChild(btn);
  }

  const addSep = () => {
    const s = document.createElement("div");
    s.className = "tool-sep";
    toolbarEl.appendChild(s);
  };

  const addAct = (icon: string, title: string, cls: string, fn: () => void): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `tool-btn ${cls}`.trim();
    b.innerHTML = icon;
    bindTooltip(b, title);
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      fn();
    });
    toolbarEl.appendChild(b);
    return b;
  };

  addSep();
  undoBtnEl = addAct(ICONS.undo, "撤销 (Ctrl+Z)", "", () => void undo());
  redoBtnEl = addAct(ICONS.redo, "重做 (Ctrl+Y)", "", () => void redo());

  addSep();
  addAct(ICONS.pin, "置顶贴图 (Ctrl+T)", "", () => void exporter.pinSelection());
  addAct(ICONS.ocr, "离线文字识别 OCR (O)", "", () => void exporter.runOcrOnSelection());
  addAct(ICONS.long, "滚动长截图 (L)", "", () => void exporter.startLongCapture());
  addAct(ICONS.gif, "录制 (G)", "", () => void exporter.startGifRecord());

  addSep();
  addAct(ICONS.copyFile, "复制为文件 (Ctrl+Shift+C)", "", () => void exporter.copySelectionAsFile());
  addAct(ICONS.save, "另存为 (Ctrl+S)", "", () => void exporter.saveSelectionAs());
  addAct(ICONS.cancel, "取消 (Esc)", "danger", () => void closeOverlay());
  addAct(ICONS.confirm, "复制位图并完成 (Enter)", "confirm", () => void exporter.copySelectionBitmap());

  uiRoot.appendChild(toolbarEl);

  // 4. Compact Sub-toolbar for stroke width & color
  subToolbarEl = document.createElement("div");
  subToolbarEl.className = "sub-toolbar hidden";
  rebuildSubToolbarContent();
  uiRoot.appendChild(subToolbarEl);

  // 5. OCR Drawer (positioned inside active monitor, next to selection)
  ocrUi.mountDrawer(uiRoot);

  // 7. Lightweight Toast
  toastEl = document.createElement("div");
  toastEl.className = "overlay-toast";
  uiRoot.appendChild(toastEl);
}

function getToolSizeSpec(kind: ToolKind): { label: string; min: number; max: number; value: number } {
  if (kind === "text") return { label: "字号", min: 10, max: 96, value: activeFontSize };
  if (kind === "step") return { label: "大小", min: 10, max: 40, value: activeStepSize };
  if (kind === "mosaic" || kind === "blur") return { label: "强度", min: 4, max: 48, value: activeMosaicSize };
  return { label: "粗细", min: 1, max: 32, value: activeStroke };
}

function applySizeValue(kind: ToolKind, val: number, selAnno: Annotation | null): void {
  const spec = getToolSizeSpec(kind);
  const clamped = Math.max(spec.min, Math.min(spec.max, Math.round(val)));
  if (kind === "text") activeFontSize = clamped;
  else if (kind === "step") activeStepSize = clamped;
  else if (kind === "mosaic" || kind === "blur") activeMosaicSize = clamped;
  else activeStroke = clamped;

  if (selAnno) {
    if (selAnno.kind === "text") {
      selAnno.fontSize = clamped;
      const sz = measureTextBox(selAnno.text ?? "", clamped);
      selAnno.textW = sz.w;
      selAnno.textH = sz.h;
    } else {
      selAnno.strokeWidth = clamped;
      if (selAnno.kind === "mosaic" || selAnno.kind === "blur") {
        void rebuildFilteredLayer().then(() => scheduleFrame({ canvas: true }));
        return;
      }
    }
    scheduleFrame({ canvas: true });
  }
}

function syncSubToolbarSizeValue(val: number): void {
  const s = String(val);
  if (subSizeSliderEl && subSizeSliderEl.value !== s) subSizeSliderEl.value = s;
  if (subSizeNumEl && subSizeNumEl.value !== s) subSizeNumEl.value = s;
}

function rebuildSubToolbarContent(): void {
  cachedSubW = 0;
  subSizeSliderEl = null;
  subSizeNumEl = null;
  subToolbarEl.innerHTML = "";
  const selAnno = getSelectedAnnotation();
  const effectiveKind: ToolKind = selAnno ? selAnno.kind : activeTool;
  if (effectiveKind === "select") return;

  const spec = getToolSizeSpec(effectiveKind);
  const curVal = selAnno
    ? selAnno.kind === "text"
      ? selAnno.fontSize ?? activeFontSize
      : selAnno.strokeWidth
    : spec.value;
  const curColor = selAnno ? selAnno.color : activeColor;

  const ctrl = document.createElement("div");
  ctrl.className = "size-control";
  ctrl.addEventListener("mousedown", (e) => e.stopPropagation());

  const lbl = document.createElement("span");
  lbl.className = "size-label";
  lbl.textContent = spec.label;

  const slider = document.createElement("input");
  slider.type = "range";
  slider.className = "size-slider";
  slider.min = String(spec.min);
  slider.max = String(spec.max);
  slider.step = "1";
  slider.value = String(curVal);

  const num = document.createElement("input");
  num.type = "number";
  num.className = "size-num-input";
  num.min = String(spec.min);
  num.max = String(spec.max);
  num.value = String(curVal);

  const unit = document.createElement("span");
  unit.className = "size-unit";
  unit.textContent = "px";

  let sliderSnapRecorded = false;
  slider.addEventListener("pointerdown", () => {
    sliderSnapRecorded = false;
  });
  slider.addEventListener("input", (e) => {
    e.stopPropagation();
    const sa = getSelectedAnnotation();
    if (sa && !sliderSnapRecorded) {
      pushUndoSnapshot();
      sliderSnapRecorded = true;
    }
    const v = Number(slider.value);
    num.value = String(v);
    applySizeValue(effectiveKind, v, sa);
  });
  let numSnapRecorded = false;
  num.addEventListener("focus", () => {
    numSnapRecorded = false;
  });
  num.addEventListener("input", (e) => {
    e.stopPropagation();
    const v = Number(num.value);
    if (!Number.isFinite(v) || v < spec.min) return;
    const sa = getSelectedAnnotation();
    if (sa && !numSnapRecorded) {
      pushUndoSnapshot();
      numSnapRecorded = true;
    }
    const clamped = Math.min(spec.max, Math.round(v));
    slider.value = String(clamped);
    applySizeValue(effectiveKind, clamped, sa);
  });
  num.addEventListener("change", () => {
    const sa = getSelectedAnnotation();
    if (sa && !numSnapRecorded) {
      pushUndoSnapshot();
      numSnapRecorded = true;
    }
    const v = Math.max(spec.min, Math.min(spec.max, Math.round(Number(num.value) || spec.value)));
    num.value = String(v);
    slider.value = String(v);
    applySizeValue(effectiveKind, v, sa);
  });
  num.addEventListener("keydown", (e) => e.stopPropagation());

  subSizeSliderEl = slider;
  subSizeNumEl = num;
  ctrl.appendChild(lbl);
  ctrl.appendChild(slider);
  ctrl.appendChild(num);
  ctrl.appendChild(unit);
  subToolbarEl.appendChild(ctrl);

  if (effectiveKind !== "mosaic" && effectiveKind !== "blur") {
    const sep = document.createElement("div");
    sep.className = "tool-sep";
    subToolbarEl.appendChild(sep);
    for (const c of COLORS) {
      const cb = document.createElement("button");
      cb.type = "button";
      cb.className = `swatch-btn ${curColor === c ? "active" : ""}`;
      cb.style.background = c;
      cb.addEventListener("click", (e) => {
        e.stopPropagation();
        activeColor = c;
        const sa = getSelectedAnnotation();
        if (sa && sa.color !== c) {
          pushUndoSnapshot();
          sa.color = c;
          scheduleFrame({ canvas: true });
        }
        rebuildSubToolbarContent();
      });
      subToolbarEl.appendChild(cb);
    }
  }

  if (selAnno) {
    const sep2 = document.createElement("div");
    sep2.className = "tool-sep";
    subToolbarEl.appendChild(sep2);
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "tool-btn danger";
    delBtn.innerHTML = ICONS.trash;
    bindTooltip(delBtn, "删除选中标注 (Delete)");
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void deleteSelectedAnnotation();
    });
    subToolbarEl.appendChild(delBtn);
  }
}

function setActiveTool(tool: ToolKind): void {
  activeTool = tool;
  const selAnno = getSelectedAnnotation();
  if (selAnno && !isAnnotationInteractive(selAnno)) {
    selectedAnnoId = null;
  }
  toolBtnMap.forEach((btn, id) => {
    btn.classList.toggle("active", id === activeTool);
  });
  rebuildSubToolbarContent();
  scheduleFrame({ canvas: true, toolbar: true });
}

function updateUndoRedoButtons(): void {
  if (undoBtnEl) undoBtnEl.disabled = undoStack.length === 0;
  if (redoBtnEl) redoBtnEl.disabled = redoStack.length === 0;
}

function updateSizeBadge(): void {
  const rect = selection ?? snap.getHoverSnapRect();
  if (!rect || rect.w <= 2 || rect.h <= 2) {
    sizeBadgeEl.classList.add("hidden");
    return;
  }
  const pr = rectCssToPhys(rect);
  const mon = getMonitorForRect(rect);
  const levelInfo =
    !selection && snap.getHoverSnapLabel()
      ? snap.getRegionStackLength() > 1
        ? `${snap.getHoverSnapLabel()} ${snap.getRegionLevelIdx() + 1}/${snap.getRegionStackLength()}`
        : snap.getHoverSnapLabel()
      : "";
  const nextText = levelInfo ? `${pr.w} × ${pr.h} · ${levelInfo}` : `${pr.w} × ${pr.h}`;
  const wasHidden = sizeBadgeEl.classList.contains("hidden");
  if (sizeBadgeEl.textContent !== nextText) {
    sizeBadgeEl.textContent = nextText;
    if (!wasHidden) cachedBadgeW = Math.max(88, Math.round(nextText.length * 6.8 + 16));
  }
  if (wasHidden) {
    sizeBadgeEl.classList.remove("hidden");
    cachedBadgeW = sizeBadgeEl.offsetWidth || 104;
    cachedBadgeH = sizeBadgeEl.offsetHeight || 22;
  }
  const s = getMonitorUiScaleForRect(rect);
  const bw = cachedBadgeW * s;
  const bh = cachedBadgeH * s;
  const pad = 8 * s;
  const gap = 6 * s;
  const left = Math.max(mon.x + pad, Math.min(mon.x + mon.w - bw - pad, rect.x));
  const top = rect.y - bh - gap >= mon.y + gap ? rect.y - bh - gap : rect.y + gap;
  sizeBadgeEl.classList.toggle("is-anim", !selection && !wasHidden);
  sizeBadgeEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0px) scale(${s})`;
}

function updateToolbarVisibilityAndPosition(): void {
  const show =
    Boolean(selection) &&
    (phase === "selected" ||
      phase === "drawing" ||
      phase === "moving" ||
      phase === "resizing" ||
      phase === "anno-move" ||
      phase === "anno-resize" ||
      phase === "anno-rotate");

  if (!show || !selection) {
    toolbarEl.classList.add("hidden");
    subToolbarEl.classList.add("hidden");
    return;
  }

  const wasBarHidden = toolbarEl.classList.contains("hidden");
  toolbarEl.classList.remove("hidden");
  updateUndoRedoButtons();

  // Strictly clamp toolbar inside the CURRENT monitor with per-monitor DPI scale compensation
  const mon = getMonitorForRect(selection);
  const s = getMonitorUiScaleForRect(selection);
  const margin = 8 * s;
  const maxAllowedUnscaledW = Math.max(240, (mon.w - margin * 2) / s);
  toolbarEl.style.maxWidth = `${Math.floor(maxAllowedUnscaledW)}px`;

  if (wasBarHidden || cachedBarW === 0) {
    cachedBarW = toolbarEl.offsetWidth || 500;
    cachedBarH = toolbarEl.offsetHeight || 36;
  }
  const barW = Math.min(cachedBarW, maxAllowedUnscaledW) * s;
  const barH = cachedBarH * s;
  const gap = 8 * s;

  // Prefer right-aligned to selection right edge (like PixPin), clamped strictly inside current monitor
  let barLeft = selection.x + selection.w - barW;
  barLeft = Math.max(mon.x + margin, Math.min(mon.x + mon.w - barW - margin, barLeft));

  let barTop: number;
  const belowTop = selection.y + selection.h + gap;
  const aboveTop = selection.y - barH - gap;
  if (belowTop + barH <= mon.y + mon.h - margin) {
    barTop = belowTop;
  } else if (aboveTop >= mon.y + margin) {
    barTop = aboveTop;
  } else {
    // Selection fills full height: place cleanly inside bottom-right of selection
    barTop = Math.min(mon.y + mon.h - barH - margin, selection.y + selection.h - barH - 10 * s);
  }

  toolbarEl.style.transform = `translate3d(${Math.round(barLeft)}px, ${Math.round(barTop)}px, 0) scale(${s})`;

  if (activeTool !== "select" || selectedAnnoId !== null) {
    const wasSubHidden = subToolbarEl.classList.contains("hidden");
    subToolbarEl.classList.remove("hidden");
    if (wasSubHidden || cachedSubW === 0) {
      cachedSubW = subToolbarEl.offsetWidth || 240;
      cachedSubH = subToolbarEl.offsetHeight || 34;
    }
    const subW = cachedSubW * s;
    const subH = cachedSubH * s;
    const subGap = 6 * s;
    const subLeft = Math.max(mon.x + margin, Math.min(mon.x + mon.w - subW - margin, barLeft));
    const belowSub = barTop + barH + subGap;
    const aboveSub = barTop - subH - subGap;
    const subTop =
      belowSub + subH <= mon.y + mon.h - margin
        ? belowSub
        : Math.max(mon.y + margin, aboveSub);
    subToolbarEl.style.transform = `translate3d(${Math.round(subLeft)}px, ${Math.round(subTop)}px, 0) scale(${s})`;
  } else {
    subToolbarEl.classList.add("hidden");
  }
}

async function applyHistoryStep(fromStack: Annotation[][], toStack: Annotation[][]): Promise<void> {
  const target = fromStack.pop();
  if (!target) return;
  const needFilter = hasFilteredAnnotations(annotations) || hasFilteredAnnotations(target);
  toStack.push(cloneAnnotations(annotations));
  annotations = target;
  const curSel = getSelectedAnnotation();
  if (!curSel || !isAnnotationInteractive(curSel)) {
    selectedAnnoId = null;
  }
  if (needFilter) {
    await rebuildFilteredLayer();
  }
  updateUndoRedoButtons();
  rebuildSubToolbarContent();
  scheduleFrame({ canvas: true, toolbar: true });
}

async function undo(): Promise<void> {
  await applyHistoryStep(undoStack, redoStack);
}

async function redo(): Promise<void> {
  await applyHistoryStep(redoStack, undoStack);
}

function resetInteractiveState(): void {
  if (activeTextInput) {
    activeTextInput.remove();
    activeTextInput = null;
  }
  snap.reset();
  exporter.resetOcrLoading();
  if (rafId !== null) {
    window.cancelAnimationFrame(rafId);
    rafId = null;
  }
  dirtySnap = dirtySelection = dirtyCanvas = dirtyMag = dirtyBadge = dirtyToolbar = false;

  selection = null;
  phase = "idle";
  resizeHandle = "";
  activeTool = "select";
  toolBtnMap.forEach((b) => b.classList.remove("active"));
  stepCounter = 1;
  annotations = [];
  undoStack = [];
  redoStack = [];
  draftAnno = null;
  selectedAnnoId = null;
  annoDragHandle = "";
  annoDragOrig = null;
  annoDragOrigBounds = null;
  annoDragBeforeSnapshot = null;
  annoDragChanged = false;

  ocrUi.clear();

  uiTreeIndex = null;
  windowsList = [];
  wasmRegionReady = false;

  if (screenCtx && screenCanvas) {
    screenCtx.clearRect(0, 0, screenCanvas.width, screenCanvas.height);
    annoCanvasHasPixels = false;
    screenCanvas.style.visibility = "visible";
    screenCanvas.style.cursor = "crosshair";
  }
  setSelectionAnimEnabled(false);
  if (selectionFrameEl) {
    selectionFrameEl.classList.add("hidden");
  }
  selectionFrameWasHidden = true;
  lastFrameKey = "";
  lastHandlesVisible = null;
  lastAnnoDirtyRect = null;
  setScrimEdgesVisible(false);
  if (scrimFullEl) scrimFullEl.classList.add("hidden");
  ocrUi.hideAll();
  if (sizeBadgeEl) {
    sizeBadgeEl.classList.remove("is-anim");
    sizeBadgeEl.classList.add("hidden");
  }
  magnifier.hide();
  if (toolbarEl) toolbarEl.classList.add("hidden");
  if (subToolbarEl) subToolbarEl.classList.add("hidden");
  hideTooltip();
  updateUndoRedoButtons();
}

function clearCanvasBackbuffersImmediate(): void {
  // 保持画布物理尺寸复用 GPU 纹理后备存储，仅清透明 + 隐藏，杜绝每次重开重建 2K/4K 纹理且零旧帧闪现
  if (bgCanvas) {
    if (bgCtx && bgCanvas.width > 0 && bgCanvas.height > 0) {
      bgCtx.clearRect(0, 0, bgCanvas.width, bgCanvas.height);
    }
    bgCanvas.style.visibility = "hidden";
  }
  if (screenCanvas) {
    if (screenCanvas.width > 1 || screenCanvas.height > 1) {
      screenCanvas.width = 1;
      screenCanvas.height = 1;
    }
    lastAnnoDirtyRect = null;
    annoCanvasHasPixels = false;
  }
}

async function releaseSessionResources(opts?: { keepFrameId?: string }): Promise<void> {
  sessionLoadSeq++;
  clearCanvasBackbuffersImmediate();
  resetInteractiveState();
  hostUiSnapshotActive = false;
  wasmRegionFreeAsync();
  void uiProbeClearSnapshot(lukit).catch(() => {});
  rawRgba = null;
  origImageData = null;
  const oldFrameId = session?.frameId;
  session = null;
  lastLoadedSessionId = null;
  inFlightSessionId = null;
  if (oldFrameId && oldFrameId !== opts?.keepFrameId) {
    void lukit.screen.releaseFrame({ frameId: oldFrameId }).catch(() => {});
  }
}

async function closeOverlay(opts?: { keepFrameId?: string }): Promise<void> {
  const selfLabel = getSelfLabel();
  await lukit.window.setIgnoreCursorEvents(false, selfLabel).catch(() => {});
  await releaseSessionResources(opts);
  // 等待 WebView2 将清空后的全透明帧提交给 Windows DWM 交换链，再隐藏复用窗口，杜绝下次唤醒闪现旧图
  await waitTwoAnimationFrames();
  try {
    // 复用模式：退出时仅隐藏窗口，下次唤醒时由宿主 window.open 统一恢复全屏虚拟桌面物理边界，避免隐藏态 setBounds 与 WebView2 竞态
    await lukit.window.hide(selfLabel ? { target: "plugin", label: selfLabel } : { target: "plugin" });
  } catch {
    await lukit.window.close(selfLabel).catch(() => {});
  }
}

let activeTextInput: HTMLInputElement | null = null;

function openInlineTextInput(cssX: number, cssY: number, editingAnno?: Annotation): void {
  if (activeTextInput) {
    activeTextInput.blur();
  }

  const input = document.createElement("input");
  input.type = "text";
  input.className = "inline-text-input";
  input.placeholder = "输入文字，回车确认";
  const fontSize = editingAnno?.fontSize ?? activeFontSize;
  if (editingAnno?.text) input.value = editingAnno.text;
  const mon = selection ? getMonitorForRect(selection) : getMonitorForPoint(cssX, cssY);
  const clampedX = Math.max(mon.x + 6, Math.min(mon.x + mon.w - 140, cssX));
  const clampedY = Math.max(mon.y + 6, Math.min(mon.y + mon.h - fontSize - 18, cssY));
  input.style.left = `${Math.round(clampedX)}px`;
  input.style.top = `${Math.round(clampedY)}px`;
  input.style.color = editingAnno?.color ?? activeColor;
  input.style.fontSize = `${fontSize}px`;
  uiRoot.appendChild(input);
  activeTextInput = input;

  const createdAt = performance.now();
  let isComposing = false;
  let done = false;

  const commit = () => {
    if (done) return;
    done = true;
    if (activeTextInput === input) activeTextInput = null;
    const val = input.value.trim();
    input.remove();
    if (val) {
      const sz = measureTextBox(val, fontSize);
      if (editingAnno) {
        if (editingAnno.text !== val) {
          pushUndoSnapshot();
          editingAnno.text = val;
          editingAnno.textW = sz.w;
          editingAnno.textH = sz.h;
        }
        selectedAnnoId = editingAnno.id;
      } else {
        pushUndoSnapshot();
        const newAnno: Annotation = {
          id: nextAnnoId(),
          kind: "text",
          color: activeColor,
          strokeWidth: activeStroke,
          fontSize,
          rotation: 0,
          x1: clampedX,
          y1: clampedY,
          x2: clampedX + sz.w,
          y2: clampedY + sz.h,
          text: val,
          textW: sz.w,
          textH: sz.h,
        };
        annotations.push(newAnno);
        selectedAnnoId = newAnno.id;
      }
      updateUndoRedoButtons();
      rebuildSubToolbarContent();
      scheduleFrame({ canvas: true, toolbar: true });
    }
  };

  input.addEventListener("mousedown", (e) => e.stopPropagation());
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("compositionstart", () => {
    isComposing = true;
  });
  input.addEventListener("compositionend", () => {
    isComposing = false;
  });
  input.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter" && !isComposing) {
      e.preventDefault();
      commit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      done = true;
      if (activeTextInput === input) activeTextInput = null;
      input.remove();
    }
  });
  input.addEventListener("blur", () => {
    // Guard against browser mousedown default stealing focus on the very click that created the input
    if (!done && performance.now() - createdAt < 180) {
      window.requestAnimationFrame(() => {
        if (!done && input.isConnected) input.focus();
      });
      return;
    }
    commit();
  });

  window.requestAnimationFrame(() => {
    if (!done && input.isConnected) {
      input.focus();
    }
  });
}

function bindEvents(): void {
  window.addEventListener("resize", () => {
    if (session) {
      refreshMonitorRectsCss();
    }
  });
  screenCanvas.addEventListener("mousedown", (e) => {
    if (e.button === 2) {
      if (selection) {
        selection = null;
        selectedAnnoId = null;
        annotations = [];
        undoStack = [];
        redoStack = [];
        updateUndoRedoButtons();
        ocrUi.clear({ redrawDrawer: true });
        activeTool = "select";
        toolBtnMap.forEach((b) => b.classList.remove("active"));
        phase = "idle";
        void rebuildFilteredLayer().then(() => {
          scheduleFrame({ selection: true, canvas: true, badge: true, mag: true, toolbar: true });
        });
      } else {
        void closeOverlay();
      }
      return;
    }
    if (e.button !== 0) return;

    const x = e.clientX;
    const y = e.clientY;
    dragStart = { x, y };

    if (selection && phase === "selected") {
      // 1. Check selected annotation's handles (rotate / resize / endpoint) FIRST (only if editable in current tool)
      const selAnno = getSelectedAnnotation();
      if (selAnno && isAnnotationInteractive(selAnno)) {
        const ah = hitAnnotationHandle(selAnno, x, y);
        if (ah) {
          annoDragHandle = ah;
          annoDragBeforeSnapshot = cloneAnnotations(annotations);
          annoDragChanged = false;
          annoDragOrig = {
            ...selAnno,
            points: selAnno.points ? selAnno.points.map((pt) => ({ ...pt })) : undefined,
          };
          annoDragOrigBounds = getAnnotationBounds(selAnno);
          phase = ah === "rotate" ? "anno-rotate" : "anno-resize";
          updateHoverCursor(x, y);
          return;
        }
        if (hitTestAnnotation(selAnno, x, y)) {
          annoDragBeforeSnapshot = cloneAnnotations(annotations);
          annoDragChanged = false;
          annoDragOrig = {
            ...selAnno,
            points: selAnno.points ? selAnno.points.map((pt) => ({ ...pt })) : undefined,
          };
          annoDragOrigBounds = getAnnotationBounds(selAnno);
          phase = "anno-move";
          updateHoverCursor(x, y);
          return;
        }
      }

      // 2. Check clicking any existing annotation matching current tool to select & drag it!
      const hitAnno = findTopAnnotationAt(x, y);
      if (hitAnno) {
        selectedAnnoId = hitAnno.id;
        annoDragBeforeSnapshot = cloneAnnotations(annotations);
        annoDragChanged = false;
        annoDragOrig = {
          ...hitAnno,
          points: hitAnno.points ? hitAnno.points.map((pt) => ({ ...pt })) : undefined,
        };
        annoDragOrigBounds = getAnnotationBounds(hitAnno);
        phase = "anno-move";
        rebuildSubToolbarContent();
        scheduleFrame({ canvas: true, toolbar: true });
        updateHoverCursor(x, y);
        return;
      }

      // Clicked empty space: deselect any previously selected annotation
      if (selectedAnnoId !== null) {
        selectedAnnoId = null;
        rebuildSubToolbarContent();
        scheduleFrame({ canvas: true, toolbar: true });
      }

      // 3. Active drawing tool inside selection
      if (activeTool !== "select" && pointInRect(selection, x, y)) {
        if (activeTool === "text") {
          e.preventDefault();
          e.stopPropagation();
          openInlineTextInput(x, y);
          return;
        }
        if (activeTool === "step") {
          pushUndoSnapshot();
          const newStep: Annotation = {
            id: nextAnnoId(),
            kind: "step",
            color: activeColor,
            strokeWidth: activeStepSize,
            rotation: 0,
            x1: x,
            y1: y,
            x2: x,
            y2: y,
            stepNum: stepCounter++,
          };
          annotations.push(newStep);
          selectedAnnoId = newStep.id;
          updateUndoRedoButtons();
          rebuildSubToolbarContent();
          scheduleFrame({ canvas: true, toolbar: true });
          return;
        }
        phase = "drawing";
        draftAnno = {
          id: nextAnnoId(),
          kind: activeTool,
          color: activeColor,
          strokeWidth: activeTool === "mosaic" || activeTool === "blur" ? activeMosaicSize : activeStroke,
          rotation: 0,
          x1: x,
          y1: y,
          x2: x,
          y2: y,
          points: [{ x, y }],
        };
        return;
      }

      // 4. Selection box resize handles or move selection
      const hd = hitHandle(selection, x, y);
      if (hd) {
        phase = "resizing";
        resizeHandle = hd;
        origSel = { ...selection };
        return;
      }
      if (pointInRect(selection, x, y)) {
        phase = "moving";
        origSel = { ...selection };
        return;
      }
    }

    phase = "selecting";
    selectedAnnoId = null;
    selection = { x, y, w: 0, h: 0 };
    ocrUi.clear({ redrawDrawer: true });
    scheduleFrame({ selection: true, canvas: true, badge: true, mag: true, toolbar: true });
  });

  window.addEventListener("mousemove", (e) => {
    cursorPos = { x: e.clientX, y: e.clientY };

    if (phase === "idle") {
      scheduleFrame({ snap: true, mag: true });
    } else if (phase === "selecting") {
      selection = normalizeRect(dragStart.x, dragStart.y, e.clientX, e.clientY);
      scheduleFrame({ selection: true, badge: true, mag: true });
    } else if (phase === "moving" && selection) {
      const dx = e.clientX - dragStart.x;
      const dy = e.clientY - dragStart.y;
      selection = {
        x: Math.max(0, Math.min(window.innerWidth - origSel.w, origSel.x + dx)),
        y: Math.max(0, Math.min(window.innerHeight - origSel.h, origSel.y + dy)),
        w: origSel.w,
        h: origSel.h,
      };
      scheduleFrame({ selection: true, badge: true, toolbar: true, canvas: annotations.length > 0 });
    } else if (phase === "resizing" && selection) {
      let { x, y, w, h } = origSel;
      const dx = e.clientX - dragStart.x;
      const dy = e.clientY - dragStart.y;
      if (resizeHandle.includes("e")) w = Math.max(12, origSel.w + dx);
      if (resizeHandle.includes("s")) h = Math.max(12, origSel.h + dy);
      if (resizeHandle.includes("w")) {
        const nw = Math.max(12, origSel.w - dx);
        x = origSel.x + (origSel.w - nw);
        w = nw;
      }
      if (resizeHandle.includes("n")) {
        const nh = Math.max(12, origSel.h - dy);
        y = origSel.y + (origSel.h - nh);
        h = nh;
      }
      selection = { x, y, w, h };
      scheduleFrame({ selection: true, badge: true, toolbar: true, canvas: annotations.length > 0 });
    } else if (phase === "drawing" && draftAnno) {
      if (e.shiftKey && (draftAnno.kind === "ellipse" || draftAnno.kind === "rect")) {
        const dx = e.clientX - draftAnno.x1;
        const dy = e.clientY - draftAnno.y1;
        const side = Math.max(Math.abs(dx), Math.abs(dy));
        draftAnno.x2 = draftAnno.x1 + (dx >= 0 ? side : -side);
        draftAnno.y2 = draftAnno.y1 + (dy >= 0 ? side : -side);
      } else {
        draftAnno.x2 = e.clientX;
        draftAnno.y2 = e.clientY;
      }
      draftAnno.points?.push({ x: e.clientX, y: e.clientY });
      scheduleFrame({ canvas: true });
    } else if (phase === "anno-move" && annoDragOrig) {
      const target = getSelectedAnnotation();
      if (target) {
        const dx = e.clientX - dragStart.x;
        const dy = e.clientY - dragStart.y;
        if (Math.abs(dx) >= 1 || Math.abs(dy) >= 1) annoDragChanged = true;
        target.x1 = annoDragOrig.x1 + dx;
        target.y1 = annoDragOrig.y1 + dy;
        target.x2 = annoDragOrig.x2 + dx;
        target.y2 = annoDragOrig.y2 + dy;
        if (annoDragOrig.points) {
          target.points = annoDragOrig.points.map((pt) => ({ x: pt.x + dx, y: pt.y + dy }));
        }
        scheduleFrame({ canvas: true });
      }
    } else if (phase === "anno-rotate" && annoDragOrigBounds) {
      const target = getSelectedAnnotation();
      if (target) {
        let ang = Math.atan2(e.clientY - annoDragOrigBounds.cy, e.clientX - annoDragOrigBounds.cx) + Math.PI / 2;
        if (e.shiftKey) {
          const snap = Math.PI / 12; // 15-degree snap
          ang = Math.round(ang / snap) * snap;
        }
        if (Math.abs(ang - target.rotation) > 1e-3) annoDragChanged = true;
        target.rotation = ang;
        scheduleFrame({ canvas: true });
      }
    } else if (phase === "anno-resize" && annoDragOrig && annoDragOrigBounds) {
      const target = getSelectedAnnotation();
      if (target) {
        annoDragChanged = true;
        const lp = worldToLocal(annoDragOrig, e.clientX, e.clientY);
        if ((target.kind === "arrow" || target.kind === "line") && (annoDragHandle === "p1" || annoDragHandle === "p2")) {
          if (annoDragHandle === "p1") {
            target.x1 = lp.x;
            target.y1 = lp.y;
          } else {
            target.x2 = lp.x;
            target.y2 = lp.y;
          }
        } else if (target.kind === "text") {
          const ob = annoDragOrigBounds;
          const distOrig = Math.max(12, Math.hypot(ob.w / 2, ob.h / 2));
          const distNow = Math.max(10, Math.hypot(lp.x - ob.cx, lp.y - ob.cy));
          const ratio = distNow / distOrig;
          const nextFs = Math.max(10, Math.min(96, Math.round((annoDragOrig.fontSize ?? activeFontSize) * ratio)));
          target.fontSize = nextFs;
          activeFontSize = nextFs;
          const sz = measureTextBox(target.text ?? "", nextFs);
          target.textW = sz.w;
          target.textH = sz.h;
          target.x1 = ob.cx - sz.w / 2;
          target.y1 = ob.cy - sz.h / 2;
          target.x2 = target.x1 + sz.w;
          target.y2 = target.y1 + sz.h;
          syncSubToolbarSizeValue(nextFs);
        } else if (target.kind === "step") {
          const ob = annoDragOrigBounds;
          const nextR = Math.max(10, Math.min(40, Math.round(Math.hypot(lp.x - ob.cx, lp.y - ob.cy))));
          target.strokeWidth = nextR;
          activeStepSize = nextR;
          syncSubToolbarSizeValue(nextR);
        } else if (target.kind === "pen" || target.kind === "highlighter") {
          const ob = annoDragOrigBounds;
          const sxR = Math.max(0.2, Math.abs(lp.x - ob.cx) / Math.max(8, ob.w / 2));
          const syR = Math.max(0.2, Math.abs(lp.y - ob.cy) / Math.max(8, ob.h / 2));
          if (annoDragOrig.points) {
            target.points = annoDragOrig.points.map((pt) => ({
              x: ob.cx + (pt.x - ob.cx) * sxR,
              y: ob.cy + (pt.y - ob.cy) * syR,
            }));
          }
        } else {
          const ob = annoDragOrigBounds;
          let x1 = ob.x;
          let y1 = ob.y;
          let x2 = ob.x + ob.w;
          let y2 = ob.y + ob.h;
          if (annoDragHandle.includes("w")) x1 = Math.min(x2 - 10, lp.x);
          if (annoDragHandle.includes("e")) x2 = Math.max(x1 + 10, lp.x);
          if (annoDragHandle.includes("n")) y1 = Math.min(y2 - 10, lp.y);
          if (annoDragHandle.includes("s")) y2 = Math.max(y1 + 10, lp.y);
          if (e.shiftKey && (target.kind === "ellipse" || target.kind === "rect")) {
            const side = Math.max(10, Math.max(x2 - x1, y2 - y1));
            if (annoDragHandle.includes("w")) x1 = x2 - side;
            else x2 = x1 + side;
            if (annoDragHandle.includes("n")) y1 = y2 - side;
            else y2 = y1 + side;
          }
          target.x1 = x1;
          target.y1 = y1;
          target.x2 = x2;
          target.y2 = y2;
        }
        scheduleFrame({ canvas: true });
      }
    } else if (phase === "selected") {
      updateHoverCursor(e.clientX, e.clientY);
    }
  });

  window.addEventListener("mouseup", async () => {
    if (phase === "selecting") {
      const curHoverSnap = snap.getHoverSnapRect();
      if (selection && selection.w < 5 && selection.h < 5 && curHoverSnap) {
        selection = { ...curHoverSnap };
      }
      if (selection && selection.w >= 5 && selection.h >= 5) {
        phase = "selected";
        scheduleFrame({ selection: true, canvas: true, badge: true, mag: true, toolbar: true });
        if (session?.mode === "ocr") {
          void exporter.runOcrOnSelection();
          return;
        }
        if (session?.mode === "long") {
          void exporter.startLongCapture();
          return;
        }
        if (session?.mode === "gif") {
          void exporter.startGifRecord();
          return;
        }
      } else {
        selection = null;
        phase = "idle";
        scheduleFrame({ selection: true, canvas: true, badge: true, mag: true, toolbar: true });
      }
    } else if (phase === "moving" || phase === "resizing") {
      phase = "selected";
      scheduleFrame({ selection: true, canvas: true, badge: true, toolbar: true });
    } else if (phase === "anno-move" || phase === "anno-resize" || phase === "anno-rotate") {
      const target = getSelectedAnnotation();
      phase = "selected";
      if (annoDragChanged && annoDragBeforeSnapshot) {
        pushUndoSnapshot(annoDragBeforeSnapshot);
      }
      annoDragBeforeSnapshot = null;
      annoDragChanged = false;
      annoDragOrig = null;
      annoDragOrigBounds = null;
      annoDragHandle = "";
      if (target && (target.kind === "mosaic" || target.kind === "blur")) {
        await rebuildFilteredLayer();
      }
      scheduleFrame({ canvas: true, toolbar: true });
      updateHoverCursor(cursorPos.x, cursorPos.y);
    } else if (phase === "drawing" && draftAnno) {
      const committed = draftAnno;
      draftAnno = null;
      phase = "selected";
      const moved = Math.hypot(committed.x2 - committed.x1, committed.y2 - committed.y1);
      if (moved >= 4 || (committed.points && committed.points.length > 2)) {
        pushUndoSnapshot();
        annotations.push(committed);
        selectedAnnoId = isAnnotationInteractive(committed) ? committed.id : null;
        updateUndoRedoButtons();
        rebuildSubToolbarContent();
        if (committed.kind === "mosaic" || committed.kind === "blur") {
          await rebuildFilteredLayer();
        }
      }
      scheduleFrame({ canvas: true, toolbar: true });
    }
  });

  screenCanvas.addEventListener("dblclick", (e) => {
    if (selection && phase === "selected") {
      const hitAnno = findTopAnnotationAt(e.clientX, e.clientY);
      if (hitAnno && hitAnno.kind === "text") {
        e.preventDefault();
        e.stopPropagation();
        openInlineTextInput(hitAnno.x1, hitAnno.y1, hitAnno);
        return;
      }
      if (activeTool === "select") {
        void exporter.copySelectionBitmap();
      }
    }
  });

  window.addEventListener("contextmenu", (e) => e.preventDefault());

  // Wheel in idle mode -> cycle smart regions (long screenshot shrinks overlay to HUD bar so native scrolling works directly!)
  window.addEventListener(
    "wheel",
    (e) => {
      if (phase === "idle" && snap.getRegionStackLength() > 1) {
        e.preventDefault();
        snap.stepRegionLevel(e.deltaY < 0 ? 1 : -1);
      }
    },
    { passive: false }
  );

  window.addEventListener("keydown", (e) => {
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;

    if (e.key === "Escape") {
      if (selectedAnnoId) {
        selectedAnnoId = null;
        rebuildSubToolbarContent();
        scheduleFrame({ canvas: true, toolbar: true });
        return;
      }
      void closeOverlay();
    } else if ((e.key === "Delete" || e.key === "Backspace") && selectedAnnoId && phase === "selected") {
      e.preventDefault();
      void deleteSelectedAnnotation();
    } else if (e.key === "Tab" && phase === "idle") {
      e.preventDefault();
      snap.stepRegionLevel(e.shiftKey ? -1 : 1);
      const lbl = snap.getHoverSnapLabel();
      if (lbl) {
        showToast(`${lbl} (${snap.getRegionLevelIdx() + 1}/${snap.getRegionStackLength()})`);
      }
    } else if (e.key === "Shift" && (phase === "idle" || phase === "selecting")) {
      const order: ColorFormat[] = ["HEX", "RGB", "HSL"];
      colorFmt = order[(order.indexOf(colorFmt) + 1) % order.length];
      scheduleFrame({ mag: true });
    } else if (e.key.toLowerCase() === "c" && !e.ctrlKey && (phase === "idle" || phase === "selecting")) {
      const [r, g, b] = samplePixelFast(cursorPos.x, cursorPos.y);
      const str = formatColor(r, g, b);
      void lukit.clipboard.write(str).then(() => {
        showToast(`已复制色值 ${str}`);
      });
    } else if (e.key === "Enter" && selection && phase === "selected") {
      void exporter.copySelectionBitmap();
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c" && selection) {
      e.preventDefault();
      void exporter.copySelectionAsFile();
    } else if (e.ctrlKey && e.key.toLowerCase() === "c" && selection) {
      const selText = window.getSelection()?.toString().trim();
      if (selText) {
        e.preventDefault();
        void lukit.clipboard.write(selText).then(() => showToast("已复制划选文字"));
        return;
      }
      e.preventDefault();
      void exporter.copySelectionBitmap();
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "s" && selection) {
      e.preventDefault();
      void exporter.quickSaveSelection();
    } else if (e.ctrlKey && e.key.toLowerCase() === "s" && selection) {
      e.preventDefault();
      void exporter.saveSelectionAs();
    } else if (e.ctrlKey && e.key.toLowerCase() === "t" && selection) {
      e.preventDefault();
      void exporter.pinSelection();
    } else if (e.ctrlKey && e.key.toLowerCase() === "z") {
      e.preventDefault();
      void undo();
    } else if (e.ctrlKey && e.key.toLowerCase() === "y") {
      e.preventDefault();
      void redo();
    } else if (e.key.toLowerCase() === "o" && selection && phase === "selected") {
      void exporter.runOcrOnSelection();
    } else if (e.key.toLowerCase() === "l" && selection && phase === "selected") {
      void exporter.startLongCapture();
    } else if (e.key.toLowerCase() === "g" && selection && phase === "selected") {
      void exporter.startGifRecord();
    } else if (selection && phase === "selected" && !e.ctrlKey && !e.altKey) {
      const toolHotkeys: Record<string, ToolKind> = {
        "1": "rect",
        "2": "ellipse",
        "3": "arrow",
        "4": "line",
        "5": "pen",
        "6": "highlighter",
        "7": "text",
        "8": "step",
        "9": "mosaic",
        "0": "blur",
      };
      if (toolHotkeys[e.key]) {
        setActiveTool(activeTool === toolHotkeys[e.key] ? "select" : toolHotkeys[e.key]);
        return;
      }
      const step = e.shiftKey ? 10 : 1;
      if (e.key === "ArrowUp") selection.y = Math.max(0, selection.y - step);
      else if (e.key === "ArrowDown") selection.y = Math.min(window.innerHeight - selection.h, selection.y + step);
      else if (e.key === "ArrowLeft") selection.x = Math.max(0, selection.x - step);
      else if (e.key === "ArrowRight") selection.x = Math.min(window.innerWidth - selection.w, selection.x + step);
      else return;
      scheduleFrame({ selection: true, canvas: annotations.length > 0, badge: true, toolbar: true });
    }
  });
}

function getWindowContextParams(): unknown {
  return lukit.getWindowContext().params;
}

let shownFallbackTimer: number | null = null;

async function activateSession(directParams?: unknown): Promise<void> {
  // 1. 优先消费宿主随 lukit:enter / window.open({ params }) / postMessage 内存直传的会话
  const fastSession =
    extractSessionFromParams(directParams) ?? extractSessionFromParams(getWindowContextParams());

  if (fastSession) {
    if (shownFallbackTimer !== null) {
      window.clearTimeout(shownFallbackTimer);
      shownFallbackTimer = null;
    }
    if (fastSession.sessionId === inFlightSessionId) return;
    if (fastSession.sessionId === lastLoadedSessionId && rawRgba !== null) {
      bgCanvas.style.visibility = "visible";
      return;
    }
  } else {
    // 已有有效会话在加载中或已展示时，绝不因空参数的 shown 事件中断或关闭当前截图！
    if (inFlightSessionId !== null || (session !== null && rawRgba !== null)) {
      return;
    }
  }

  const seq = ++sessionLoadSeq;
  inFlightSessionId = fastSession?.sessionId ?? "__fallback__";
  clearCanvasBackbuffersImmediate();
  // t=0 全并行起跑：不再串行等待 setIgnoreCursorEvents / syncTheme / 抓屏后再问鼠标和窗口位置
  void lukit.window.setIgnoreCursorEvents(false, getSelfLabel()).catch(() => {});
  void syncTheme(lukit).catch(() => {});

  const filterVisibleWindows = (list: DesktopWindowInfo[]): DesktopWindowInfo[] =>
    list.filter((w) => {
      const titleLower = (w.title || "").trim().toLowerCase();
      const procLower = (w.processName || "").trim().toLowerCase();
      if (IGNORED_WINDOW_TITLES.has(titleLower)) return false;
      if (IGNORED_PROCESS_NAMES.has(procLower)) return false;
      return w.bounds.width >= 24 && w.bounds.height >= 24;
    });

  const prefetch: {
    cursor: { x: number; y: number } | null;
    windows: DesktopWindowInfo[] | null;
    element: ElementRectInfo | null;
  } = {
    cursor: fastSession?.cursor ?? null,
    windows: null,
    element: fastSession?.initialElement ?? null,
  };

  const hashModeInitial = fastSession ? null : parseHashMode();
  const willSelfCapture = Boolean(!fastSession && hashModeInitial);

  // P0-1：若抓屏会话已自带 cursor / initialElement（或即将通过 captureSelfSession 并行返回），跳过冗余 IPC
  let cursorPromise: Promise<{ x: number; y: number } | null> = prefetch.cursor
    ? Promise.resolve(prefetch.cursor)
    : willSelfCapture
      ? Promise.resolve(null)
      : lukit.screen
          .getCursor()
          .then((cur) => {
            if (seq !== sessionLoadSeq || !cur?.cursor) return null;
            prefetch.cursor = { x: cur.cursor.x, y: cur.cursor.y };
            return prefetch.cursor;
          })
          .catch(() => null);

  let initialInspectDone =
    fastSession?.initialElement !== undefined || fastSession?.uiSnapshotPreloading === true;
  let initialInspectPromise: Promise<void> = Promise.resolve();

  const startFallbackInspect = (targetCursorPromise: Promise<{ x: number; y: number } | null>) => {
    initialInspectDone = false;
    initialInspectPromise = targetCursorPromise
      .then(async (cur) => {
        if (seq !== sessionLoadSeq || !cur) return;
        if (settings && !settings.smartSnapElements) return;
        const res = await uiProbeInspectAt(lukit, cur.x, cur.y, {
          includeAncestors: true,
          includeSiblings: true,
          maxAncestors: 24,
          maxSiblings: 48,
          maxDepth: 32,
          timeBudgetMs: 45,
          latestWins: true,
        }).catch(() => null);
        if (seq !== sessionLoadSeq) return;
        const elem = res?.element;
        const b = elem?.bounds;
        if (!elem || !b || b.width < 8 || b.height < 8) return;
        prefetch.element = elem;
        if (session && phase === "idle") {
          snap.setInitialElement(elem);
          if (uiTreeIndex?.hasWindows) {
            uiTreeIndex.ingestInspectElementResult(cur.x, cur.y, elem, true);
          }
          snap.onBackgroundSourceReady(cursorPos.x, cursorPos.y);
        }
      })
      .finally(() => {
        initialInspectDone = true;
      });
  };

  // 仅旧宿主（fastSession 未返回 P0-1 initialElement 且非自采模式）在 t=0 启动兜底单点探测
  if (!initialInspectDone && !willSelfCapture) {
    startFallbackInspect(cursorPromise);
  }

  const windowsPromise = lukit.screen
    .listWindows({ includeMinimized: false })
    .then((res) => {
      if (seq !== sessionLoadSeq) return null;
      prefetch.windows = filterVisibleWindows(res.windows ?? []);
      return prefetch.windows;
    })
    .catch(() => null);

  const settingsPromise = settings ? Promise.resolve(settings) : loadSettings(lukit);

  let nextSession: CaptureSessionPayload | null = fastSession;

  try {
    if (nextSession) {
      const loadedSettings = await settingsPromise;
      if (seq !== sessionLoadSeq) return;
      settings = loadedSettings;
      colorFmt = settings.colorFormat;
      void loadSettings(lukit)
        .then((fresh) => {
          if (seq === sessionLoadSeq) {
            settings = fresh;
            colorFmt = fresh.colorFormat;
          }
        })
        .catch(() => {});
    } else {
      if (hashModeInitial) {
        // 快捷键直开 overlay（带 #mode=...）：跳过旧缓存读取，t=0 立刻原地抓屏并与 settings 并行（含 P0-1 初始元素与预热）
        const [loadedSettings, captured] = await Promise.all([
          settingsPromise,
          captureSelfSession(lukit, hashModeInitial, {
            includeInitialElement: settings ? settings.smartSnapElements : true,
            preloadUiSnapshot: settings ? settings.smartSnapWindows : true,
          }),
        ]);
        if (seq !== sessionLoadSeq) {
          void lukit.screen.releaseFrame({ frameId: captured.frameId }).catch(() => {});
          return;
        }
        settings = loadedSettings;
        colorFmt = settings.colorFormat;
        nextSession = captured;
      } else {
        const [loadedSettings, blob] = await Promise.all([
          settingsPromise,
          lukit.storage.readBlob("active-capture-session").catch(() => ({ exists: false, base64: "" })),
        ]);
        if (seq !== sessionLoadSeq) return;
        settings = loadedSettings;
        colorFmt = settings.colorFormat;
        nextSession = decodeFreshCachedSession(blob);
        if (!nextSession) {
          nextSession = await captureSelfSession(lukit, "capture", {
            includeInitialElement: settings.smartSnapElements,
            preloadUiSnapshot: settings.smartSnapWindows,
          });
          if (seq !== sessionLoadSeq) {
            void lukit.screen.releaseFrame({ frameId: nextSession.frameId }).catch(() => {});
            return;
          }
        }
      }

      if (nextSession.sessionId === lastLoadedSessionId && rawRgba !== null) {
        bgCanvas.style.visibility = "visible";
        return;
      }
      inFlightSessionId = nextSession.sessionId;
    }

    // 吸收 P0-1 抓屏会话自带的 cursor 与 initialElement（零额外 IPC、零遮罩干扰）
    if (nextSession.cursor && !prefetch.cursor) {
      prefetch.cursor = nextSession.cursor;
      cursorPromise = Promise.resolve(prefetch.cursor);
    }
    if (nextSession.initialElement && !prefetch.element) {
      prefetch.element = nextSession.initialElement;
    }
    const hostHandledInitialProbe =
      nextSession.initialElement !== undefined || nextSession.uiSnapshotPreloading === true;
    if (hostHandledInitialProbe) {
      initialInspectDone = true;
    } else if (willSelfCapture && settings.smartSnapElements && !prefetch.element) {
      // 旧宿主自采模式下未返回 initialElement：回退一次单点探测
      if (!prefetch.cursor) {
        cursorPromise = lukit.screen
          .getCursor()
          .then((cur) => {
            if (seq !== sessionLoadSeq || !cur?.cursor) return null;
            prefetch.cursor = { x: cur.cursor.x, y: cur.cursor.y };
            return prefetch.cursor;
          })
          .catch(() => null);
      }
      startFallbackInspect(cursorPromise);
    }

    // Cleanly reset prior interactive state & release any previous frame before painting new session
    const prevFrameId = session?.frameId;
    resetInteractiveState();
    hostUiSnapshotActive = Boolean(
      settings.smartSnapWindows && nextSession.uiSnapshotPreloading && isHostUiProbeSupported()
    );
    wasmRegionFreeAsync();
    if (prevFrameId && prevFrameId !== nextSession.frameId) {
      void lukit.screen.releaseFrame({ frameId: prevFrameId }).catch(() => {});
    }
    session = nextSession;
    lastLoadedSessionId = nextSession.sessionId;

    // Fetch zero-copy raw RGBA buffer FIRST while bgCanvas is hidden (transparent overlay shows live desktop = ZERO black flash!)
    const resp = await fetch(session.frameUrl);
    if (seq !== sessionLoadSeq) return;
    const rawBuf = await resp.arrayBuffer();
    if (seq !== sessionLoadSeq) return;

    // ZERO-COPY ImageData directly wrapping rawRgba (no duplicate full-screen Uint8ClampedArray memcpy!)
    const rawView = new Uint8ClampedArray(rawBuf);
    rawRgba = rawView;
    origImageData = new ImageData(rawView, session.width, session.height);

    if (bgCanvas.width !== session.width || bgCanvas.height !== session.height) {
      bgCanvas.width = session.width;
      bgCanvas.height = session.height;
    }
    // 直接 putImageData 原子覆盖首帧，省去双屏大图 createImageBitmap 异步纹理往返与临时显存分配
    bgCtx.putImageData(origImageData, 0, 0);

    // 标注画布按需分配显存：无标注时保持 1×1，省去 30–60MB 无效显存与全屏清屏开销
    if (screenCanvas.width !== 1 || screenCanvas.height !== 1) {
      screenCanvas.width = 1;
      screenCanvas.height = 1;
    }

    // Build per-monitor CSS bounds for multi-monitor clamping
    refreshMonitorRectsCss();

    // PixPin 风格一步亮框：
    // P0-1 已在抓屏阶段并行拿回 initialElement（含 bounds/ancestors/siblings/windowBounds）时，0ms 直接亮框，无需再等 60ms！
    const hasInitialFrameData = Boolean(prefetch.element);
    if (!hasInitialFrameData) {
      const pendingInitialProbes: Promise<unknown>[] = [];
      if (settings.smartSnapElements && !initialInspectDone) {
        pendingInitialProbes.push(initialInspectPromise);
      }
      if (settings.smartSnapWindows && !prefetch.windows) {
        pendingInitialProbes.push(windowsPromise);
      }
      if (pendingInitialProbes.length > 0) {
        await Promise.race([
          Promise.all(pendingInitialProbes),
          new Promise<void>((resolve) => window.setTimeout(resolve, 45)),
        ]);
        if (seq !== sessionLoadSeq) return;
      }
    }

    // 消费已就绪的窗口列表、光标坐标与零遮罩初始元素，首帧直接亮出最终选框（不先画外层再收缩）
    windowsList =
      prefetch.windows && prefetch.windows.length > 0
        ? prefetch.windows
        : session.windows ?? [];
    if (prefetch.cursor) {
      const cssPt = rectPhysToCss(prefetch.cursor.x, prefetch.cursor.y, 1, 1);
      cursorPos = { x: cssPt.x, y: cssPt.y };
    }
    if (prefetch.element) {
      snap.setInitialElement(prefetch.element);
    }

    // Reveal painted desktop frame atomically with initial snap box
    bgCanvas.style.visibility = "visible";
    if (phase === "idle" && (windowsList.length > 0 || prefetch.element)) {
      snap.revealInitialSnap(cursorPos.x, cursorPos.y);
      updateSelectionFrameDOM();
    } else {
      scrimFullEl.classList.remove("hidden");
    }

    scheduleFrame({ selection: true, badge: true, mag: true, toolbar: true });
  } catch (err) {
    if (seq === sessionLoadSeq) {
      showToast(`截图初始化失败：${err instanceof Error ? err.message : String(err)}`, 2400);
    }
    return;
  } finally {
    if (seq === sessionLoadSeq) {
      inFlightSessionId = null;
    }
  }

  // P1 宿主内存空间索引模式：在本地仅建轻量空树缓存（0 节点 IPC 传输），增量写入 initialElement 与 ui.hitTest 命中节点
  const ensureHostBackedLocalIndex = (wins: DesktopWindowInfo[]) => {
    if (!hostUiSnapshotActive || !session || uiTreeIndex || wins.length === 0) return;
    const idx = new UiTreeSpatialIndex(
      {
        platform: "windows",
        source: "host-probe",
        elapsedMs: 0,
        truncated: false,
        viewport: {
          x: session.virtualX,
          y: session.virtualY,
          width: session.width,
          height: session.height,
        },
        windows: wins,
        nodes: [],
      },
      IGNORED_WINDOW_TITLES,
      IGNORED_PROCESS_NAMES
    );
    if (prefetch.element && prefetch.cursor) {
      idx.ingestInspectElementResult(prefetch.cursor.x, prefetch.cursor.y, prefetch.element, true);
    }
    uiTreeIndex = idx;
  };

  if (hostUiSnapshotActive && windowsList.length > 0) {
    ensureHostBackedLocalIndex(windowsList);
  }

  // 若 t=0 并行探测尚未返回，在其到达瞬间补刷一次
  if (!prefetch.cursor) {
    void cursorPromise.then((cur) => {
      if (seq !== sessionLoadSeq || !cur) return;
      const cssPt = rectPhysToCss(cur.x, cur.y, 1, 1);
      cursorPos = { x: cssPt.x, y: cssPt.y };
      if (phase === "idle") {
        snap.updateSmartSnap(cursorPos.x, cursorPos.y);
      }
      scheduleFrame({ selection: true, badge: true, mag: true });
    });
  }
  if (!prefetch.windows) {
    void windowsPromise.then((wins) => {
      if (seq !== sessionLoadSeq || !wins || wins.length === 0) return;
      if (windowsList.length === 0) {
        windowsList = wins;
      }
      if (hostUiSnapshotActive) {
        ensureHostBackedLocalIndex(wins);
      }
      if (phase === "idle") {
        snap.onBackgroundSourceReady(cursorPos.x, cursorPos.y);
      }
    });
  }

  // Non-blocking background task 2:
  // - 新宿主（P1 preloadUiSnapshot=true）：宿主已在 Rust 内存构建 IndexedUiSnapshot，跳过全量 3500 节点 JSON 传输与重复 UIA 遍历！
  // - 旧宿主兼容回退：继续走 screen.getUiTreeSnapshot 构建本地 UiTreeSpatialIndex。
  if (
    settings.smartSnapWindows &&
    !hostUiSnapshotActive &&
    typeof lukit.screen.getUiTreeSnapshot === "function"
  ) {
    const snapBounds = {
      x: session.virtualX,
      y: session.virtualY,
      width: session.width,
      height: session.height,
    };
    lukit.screen
      .getUiTreeSnapshot({
        bounds: snapBounds,
        maxWindows: 10,
        maxDepth: 20,
        maxNodes: 3500,
        timeoutMs: 220,
        includeNames: false,
        includeOffscreen: false,
        minSize: 8,
        includeTaskbar: true,
      })
      .then((snapshot) => {
        if (seq !== sessionLoadSeq) return;
        const idx = new UiTreeSpatialIndex(snapshot, IGNORED_WINDOW_TITLES, IGNORED_PROCESS_NAMES);
        if (prefetch.element && prefetch.cursor) {
          idx.ingestInspectElementResult(prefetch.cursor.x, prefetch.cursor.y, prefetch.element, true);
        }
        uiTreeIndex = idx;
        if (idx.windows.length > 0) {
          windowsList = idx.windows;
        }
        if (phase === "idle") {
          snap.onBackgroundSourceReady(cursorPos.x, cursorPos.y);
        }
      })
      .catch(() => {});
  }

  // Non-blocking background task 3: build Rust WASM visual/text region index in Worker (静默预热，不扰动静止首帧选框)
  const initW = session.width;
  const initH = session.height;
  const initFrameUrl = session.frameUrl;
  const rgbaRef = rawRgba;
  if (rgbaRef) {
    void wasmRegionInitAsync(rgbaRef, initW, initH, initFrameUrl)
      .then((ok) => {
        if (seq !== sessionLoadSeq) return;
        wasmRegionReady = ok;
        if (ok && phase === "idle") {
          snap.onBackgroundSourceReady(cursorPos.x, cursorPos.y);
        }
      })
      .catch(() => {});
  }
}

function bootOverlayOnce(): void {
  bgCanvas = document.getElementById("bg-canvas") as HTMLCanvasElement;
  bgCanvas.style.visibility = "hidden";
  bgCtx = bgCanvas.getContext("2d", { alpha: true })!;
  screenCanvas = document.getElementById("screen-canvas") as HTMLCanvasElement;
  screenCtx = screenCanvas.getContext("2d")!;
  uiRoot = document.getElementById("overlay-ui")!;

  buildPersistentUI();
  bindEvents();

  // 预热阶段提前预编译主线程与 Worker 线程的 Rust WASM、同步主题与配置，彻底消灭首次截图冷开销
  warmupRegionWorker();
  void loadWasmCore().catch(() => {});
  void syncTheme(lukit).catch(() => {});
  void loadSettings(lukit)
    .then((loaded) => {
      if (!settings) {
        settings = loaded;
        colorFmt = loaded.colorFormat;
      }
    })
    .catch(() => {});

  // 订阅宿主热唤醒 / 隐藏生命周期（防空参数 shown 事件误中断或误关正在使用的截图窗）
  lukit.onLifecycle((ev) => {
    if (ev.state === "shown") {
      void lukit.window.setIgnoreCursorEvents(false, getSelfLabel()).catch(() => {});
      const ctxSession = extractSessionFromParams(getWindowContextParams());
      if (ctxSession) {
        void activateSession(ctxSession);
        return;
      }
      // 若已有有效会话在加载或展示中，忽略冗余 shown 事件；否则短暂等待 60ms 让 postMessage/onEnter 到达后再兜底自采
      if (inFlightSessionId !== null || (session !== null && rawRgba !== null)) {
        return;
      }
      if (shownFallbackTimer !== null) {
        window.clearTimeout(shownFallbackTimer);
        shownFallbackTimer = null;
      }
      if (parseHashMode()) {
        // 快捷键直开带 #mode=...，无需等待 postMessage，0ms 立即激活
        void activateSession();
      } else {
        shownFallbackTimer = window.setTimeout(() => {
          shownFallbackTimer = null;
          if (inFlightSessionId === null && (session === null || rawRgba === null)) {
            void activateSession();
          }
        }, 60);
      }
    } else if (ev.state === "hidden") {
      if (shownFallbackTimer !== null) {
        window.clearTimeout(shownFallbackTimer);
        shownFallbackTimer = null;
      }
      void releaseSessionResources();
    }
  });

  lukit.onEnter((ev) => {
    const s = extractSessionFromParams(ev.params);
    if (s) void activateSession(s);
  });

  lukit.onRouteChange((ev) => {
    const s = extractSessionFromParams(ev.params);
    if (s) void activateSession(s);
  });

  lukit.onWindowMessage((ev) => {
    const s = extractSessionFromParams(ev.payload);
    if (s) void activateSession(s);
  });

  // 首次启动判定：若已有内存 params 直接激活；若处于预热隐藏态则静默驻留等待唤醒
  const initialParams = getWindowContextParams();
  if (extractSessionFromParams(initialParams)) {
    void activateSession(initialParams);
  } else if (document.visibilityState === "visible") {
    if (parseHashMode()) {
      void activateSession();
    } else {
      shownFallbackTimer = window.setTimeout(() => {
        shownFallbackTimer = null;
        if (inFlightSessionId === null && (session === null || rawRgba === null)) {
          void activateSession();
        }
      }, 60);
    }
  }
}

bootOverlayOnce();
