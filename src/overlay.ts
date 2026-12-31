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
import { createLatestRunner } from "./async-queue";
import {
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
  computeMonitorUiScaleAt,
  findMonitorForPoint,
  findMonitorForRect,
  formatColor as formatRgbColor,
  hitHandle,
  normalizeRect,
  pointInRect,
} from "./overlay/geometry";
import {
  cloneAnnotation,
  cloneAnnotations,
  cursorForResizeHandle,
  findTopAnnotationAt as findTopInteractiveAnnotationAt,
  getAnnotationBounds,
  hasFilteredAnnotations,
  hitAnnotationHandle,
  hitTestAnnotation,
  isAnnotationInteractive as checkAnnotationInteractive,
  measureTextBox,
  nextAnnoId,
  rebuildFilteredLayer as rebuildFilteredLayerCanvas,
  worldToLocal,
} from "./overlay/annotations";
import { createOverlayExporter } from "./overlay/export";
import { createSmartSnapController } from "./overlay/snap";
import { createMagnifierController } from "./overlay/magnifier";
import { registerTrayMenuClickHandler, syncTrayMenu } from "./tray-menu";
import { createOcrUiController } from "./overlay/ocr-ui";
import { createSelectionFrameController } from "./overlay/selection-frame";
import { createOverlayToolbarController } from "./overlay/toolbar";
import { createTextEditorController } from "./overlay/text-editor";
import {
  createCaptureSession,
  extractSessionFromParams,
  filterVisibleWindows,
  parseHashMode,
  waitForCompositorCommit,
} from "./overlay/session";

const lukit = getLukit({ bindEscapeKey: false });
function getSelfLabel(): string | undefined {
  return getWindowSelfLabel(lukit);
}

let settings: PluginSettings;
let session: CaptureSessionPayload | null = null;
let lastConsumedSessionId: string | null = null;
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
let filterDirtyRect: Rect | null = null;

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
  toolbar.updateUndoRedoButtons();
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

// 单槽滤镜重建队列：拖拽马赛克/模糊强度滑块时自动合并高频更新，杜绝并发竞态与全屏纹理上传
const filterRebuildRunner = createLatestRunner<{ seq: number; repaintCanvas: boolean }>(
  async (job) => {
    if (job.seq !== sessionLoadSeq) return;
    filterDirtyRect = await rebuildFilteredLayerCanvas(
      origImageData,
      bgCtx,
      annotations,
      rectCssToPhys,
      filterDirtyRect
    );
    if (job.repaintCanvas && job.seq === sessionLoadSeq) {
      scheduleFrame({ canvas: true });
    }
  }
);

async function rebuildFilteredLayer(): Promise<void> {
  filterRebuildRunner.cancel();
  filterDirtyRect = await rebuildFilteredLayerCanvas(
    origImageData,
    bgCtx,
    annotations,
    rectCssToPhys,
    filterDirtyRect
  );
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
    selectionFrame.updateFrameDOM();
  }
  if (dirtyCanvas) {
    dirtyCanvas = false;
    selectionFrame.renderAnnotations();
  }
  if (dirtyBadge) {
    dirtyBadge = false;
    toolbar.updateSizeBadge();
  }
  if (dirtyMag) {
    dirtyMag = false;
    magnifier.update();
  }
  if (dirtyToolbar) {
    dirtyToolbar = false;
    toolbar.updateVisibilityAndPosition();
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

function setActiveTool(tool: ToolKind): void {
  activeTool = tool;
  const selAnno = getSelectedAnnotation();
  if (selAnno && !isAnnotationInteractive(selAnno)) {
    selectedAnnoId = null;
  }
  toolbar.syncActiveToolHighlight(activeTool);
  toolbar.rebuildSubToolbar();
  scheduleFrame({ canvas: true, toolbar: true });
}

function applySizeValue(kind: ToolKind, val: number, selAnno: Annotation | null): void {
  const spec = toolbar.getToolSizeSpec(kind);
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
        filterRebuildRunner.enqueue({ seq: sessionLoadSeq, repaintCanvas: true });
        return;
      }
    }
    scheduleFrame({ canvas: true });
  }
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
  toolbar.updateUndoRedoButtons();
  toolbar.rebuildSubToolbar();
  scheduleFrame({ canvas: true, toolbar: true });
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
  toolbar.updateUndoRedoButtons();
  toolbar.rebuildSubToolbar();
  scheduleFrame({ canvas: true, toolbar: true });
}

async function undo(): Promise<void> {
  await applyHistoryStep(undoStack, redoStack);
}

async function redo(): Promise<void> {
  await applyHistoryStep(redoStack, undoStack);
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
  showToast: (msg, ms) => toolbar.showToast(msg, ms),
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

const toolbar = createOverlayToolbarController({
  getPhase: () => phase,
  getSelection: () => selection,
  getHoverSnapRect: () => snap.getHoverSnapRect(),
  getHoverSnapLabel: () => snap.getHoverSnapLabel(),
  getRegionStackLength: () => snap.getRegionStackLength(),
  getRegionLevelIdx: () => snap.getRegionLevelIdx(),
  getCursorPos: () => cursorPos,
  getStyleState: () => ({
    activeTool,
    activeColor,
    activeStroke,
    activeFontSize,
    activeStepSize,
    activeMosaicSize,
  }),
  getSelectedAnnotation,
  getUndoCount: () => undoStack.length,
  getRedoCount: () => redoStack.length,
  rectCssToPhys,
  getMonitorForPoint,
  getMonitorForRect,
  getMonitorUiScaleAt,
  getMonitorUiScaleForRect,
  onSelectTool: setActiveTool,
  onChangeSize: applySizeValue,
  onChangeColor: (c) => {
    activeColor = c;
    const sa = getSelectedAnnotation();
    if (sa && sa.color !== c) {
      pushUndoSnapshot();
      sa.color = c;
      scheduleFrame({ canvas: true });
    }
  },
  onRecordUndoSnapshot: () => pushUndoSnapshot(),
  onDeleteSelectedAnnotation: deleteSelectedAnnotation,
  onUndo: undo,
  onRedo: redo,
  onPin: () => exporter.pinSelection(),
  onOcr: () => exporter.runOcrOnSelection(),
  onLongCapture: () => exporter.startLongCapture(),
  onGifRecord: () => exporter.startGifRecord(),
  onCopyAsFile: () => exporter.copySelectionAsFile(),
  onSaveAs: () => exporter.saveSelectionAs(),
  onCancel: () => closeOverlay(),
  onCopyBitmap: () => exporter.copySelectionBitmap(),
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
  bindTooltip: (el, text) => toolbar.bindTooltip(el, text),
  showToast: (msg, ms) => toolbar.showToast(msg, ms),
  closeOverlay,
  scheduleFrame,
});

const selectionFrame = createSelectionFrameController({
  getSession: () => session,
  getSelection: () => selection,
  getHoverSnapRect: () => snap.getHoverSnapRect(),
  getBgCanvas: () => bgCanvas,
  getBgCtx: () => bgCtx,
  getScreenCanvas: () => screenCanvas,
  getScreenCtx: () => screenCtx,
  getAnnotations: () => annotations,
  getDraftAnnotation: () => draftAnno,
  getSelectedAnnotation,
  isAnnotationInteractive,
  scaleX,
  scaleY,
  rectCssToPhys,
  getMonitorUiScaleForRect,
  syncOcrLayerToSelection: (sel) => ocrUi.syncLayerToSelection(sel),
});

const textEditor = createTextEditorController({
  getMountRoot: () => uiRoot,
  getSelection: () => selection,
  getMonitorForRect,
  getMonitorForPoint,
  getActiveFontSize: () => activeFontSize,
  getActiveColor: () => activeColor,
  getActiveStroke: () => activeStroke,
  onCommitNew: (newAnno) => {
    pushUndoSnapshot();
    annotations.push(newAnno);
    selectedAnnoId = newAnno.id;
    toolbar.updateUndoRedoButtons();
    toolbar.rebuildSubToolbar();
    scheduleFrame({ canvas: true, toolbar: true });
  },
  onCommitEdit: (editingAnno, val, w, h) => {
    if (editingAnno.text !== val) {
      pushUndoSnapshot();
      editingAnno.text = val;
      editingAnno.textW = w;
      editingAnno.textH = h;
    }
    selectedAnnoId = editingAnno.id;
    toolbar.updateUndoRedoButtons();
    toolbar.rebuildSubToolbar();
    scheduleFrame({ canvas: true, toolbar: true });
  },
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

  const sh = hitHandle(selection, x, y);
  if (sh) {
    screenCanvas.style.cursor = cursorForResizeHandle(sh, 0);
    return;
  }

  if (findTopAnnotationAt(x, y)) {
    screenCanvas.style.cursor = "move";
    return;
  }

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

function resetInteractiveState(): void {
  textEditor.cancel();
  filterRebuildRunner.cancel();
  filterDirtyRect = null;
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

  selectionFrame.resetVisuals();
  ocrUi.hideAll();
  magnifier.hide();
  toolbar.hideAll();
}

async function releaseSessionResources(opts?: { keepFrameId?: string }): Promise<void> {
  sessionLoadSeq++;
  selectionFrame.clearBackbuffers();
  resetInteractiveState();
  hostUiSnapshotActive = false;
  wasmRegionFreeAsync();
  void uiProbeClearSnapshot(lukit).catch(() => {});
  rawRgba = null;
  origImageData = null;
  const oldFrameId = session?.frameId;
  session = null;
  inFlightSessionId = null;
  if (oldFrameId && oldFrameId !== opts?.keepFrameId) {
    void lukit.screen.releaseFrame({ frameId: oldFrameId }).catch(() => {});
  }
}

async function closeOverlay(opts?: { keepFrameId?: string }): Promise<void> {
  const selfLabel = getSelfLabel();
  await lukit.window.setIgnoreCursorEvents(false, selfLabel).catch(() => {});
  await releaseSessionResources(opts);
  // 确定性等待清空帧提交至 DWM 交换链后再隐藏复用窗，杜绝下次唤醒闪现旧图
  await waitForCompositorCommit();
  try {
    await lukit.window.hide(selfLabel ? { target: "plugin", label: selfLabel } : { target: "plugin" });
  } catch {
    await lukit.window.close(selfLabel).catch(() => {});
  }
}

function buildPersistentUI(): void {
  uiRoot.innerHTML = "";
  selectionFrame.mount(uiRoot);
  ocrUi.mountLayer(uiRoot);
  magnifier.mount(uiRoot);
  toolbar.mount(uiRoot);
  ocrUi.mountDrawer(uiRoot);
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
        toolbar.updateUndoRedoButtons();
        ocrUi.clear({ redrawDrawer: true });
        activeTool = "select";
        toolbar.syncActiveToolHighlight("select");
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
      const selAnno = getSelectedAnnotation();
      if (selAnno && isAnnotationInteractive(selAnno)) {
        const ah = hitAnnotationHandle(selAnno, x, y);
        if (ah) {
          annoDragHandle = ah;
          annoDragBeforeSnapshot = cloneAnnotations(annotations);
          annoDragChanged = false;
          annoDragOrig = cloneAnnotation(selAnno);
          annoDragOrigBounds = getAnnotationBounds(selAnno);
          phase = ah === "rotate" ? "anno-rotate" : "anno-resize";
          updateHoverCursor(x, y);
          return;
        }
        if (hitTestAnnotation(selAnno, x, y)) {
          annoDragBeforeSnapshot = cloneAnnotations(annotations);
          annoDragChanged = false;
          annoDragOrig = cloneAnnotation(selAnno);
          annoDragOrigBounds = getAnnotationBounds(selAnno);
          phase = "anno-move";
          updateHoverCursor(x, y);
          return;
        }
      }

      const hitAnno = findTopAnnotationAt(x, y);
      if (hitAnno) {
        selectedAnnoId = hitAnno.id;
        annoDragBeforeSnapshot = cloneAnnotations(annotations);
        annoDragChanged = false;
        annoDragOrig = cloneAnnotation(hitAnno);
        annoDragOrigBounds = getAnnotationBounds(hitAnno);
        phase = "anno-move";
        toolbar.rebuildSubToolbar();
        scheduleFrame({ canvas: true, toolbar: true });
        updateHoverCursor(x, y);
        return;
      }

      if (selectedAnnoId !== null) {
        selectedAnnoId = null;
        toolbar.rebuildSubToolbar();
        scheduleFrame({ canvas: true, toolbar: true });
      }

      if (activeTool !== "select" && pointInRect(selection, x, y)) {
        if (activeTool === "text") {
          e.preventDefault();
          e.stopPropagation();
          textEditor.open(x, y);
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
          toolbar.updateUndoRedoButtons();
          toolbar.rebuildSubToolbar();
          scheduleFrame({ canvas: true, toolbar: true });
          return;
        }
        phase = "drawing";
        const isFreehand = activeTool === "pen" || activeTool === "highlighter";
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
          points: isFreehand ? [{ x, y }] : undefined,
        };
        return;
      }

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
      if (draftAnno.points) {
        const lastPt = draftAnno.points[draftAnno.points.length - 1];
        if (!lastPt || Math.hypot(e.clientX - lastPt.x, e.clientY - lastPt.y) >= 1.5) {
          draftAnno.points.push({ x: e.clientX, y: e.clientY });
        }
      }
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
          const snapAng = Math.PI / 12;
          ang = Math.round(ang / snapAng) * snapAng;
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
          toolbar.syncSubToolbarSizeValue(nextFs);
        } else if (target.kind === "step") {
          const ob = annoDragOrigBounds;
          const nextR = Math.max(10, Math.min(40, Math.round(Math.hypot(lp.x - ob.cx, lp.y - ob.cy))));
          target.strokeWidth = nextR;
          activeStepSize = nextR;
          toolbar.syncSubToolbarSizeValue(nextR);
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
        toolbar.updateUndoRedoButtons();
        toolbar.rebuildSubToolbar();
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
        textEditor.open(hitAnno.x1, hitAnno.y1, hitAnno);
        return;
      }
      if (activeTool === "select") {
        void exporter.copySelectionBitmap();
      }
    }
  });

  window.addEventListener("contextmenu", (e) => e.preventDefault());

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
        e.preventDefault();
        selectedAnnoId = null;
        toolbar.rebuildSubToolbar();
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
        toolbar.showToast(`${lbl} (${snap.getRegionLevelIdx() + 1}/${snap.getRegionStackLength()})`);
      }
    } else if (e.key === "Shift" && (phase === "idle" || phase === "selecting")) {
      const order: ColorFormat[] = ["HEX", "RGB", "HSL"];
      colorFmt = order[(order.indexOf(colorFmt) + 1) % order.length];
      scheduleFrame({ mag: true });
    } else if (e.key.toLowerCase() === "c" && !e.ctrlKey && (phase === "idle" || phase === "selecting")) {
      const [r, g, b] = samplePixelFast(cursorPos.x, cursorPos.y);
      const str = formatColor(r, g, b);
      void lukit.clipboard.write(str).then(() => {
        toolbar.showToast(`已复制色值 ${str}`);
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
        void lukit.clipboard.write(selText).then(() => toolbar.showToast("已复制划选文字"));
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

async function activateSession(directParams?: unknown): Promise<void> {
  // 1. 优先消费宿主随 lukit:enter / window.open({ params }) 内存直传的会话（跳过复用前已消费的旧 params）
  const rawFastSession =
    extractSessionFromParams(directParams) ?? extractSessionFromParams(getWindowContextParams());
  const isAlreadyActiveSame =
    rawFastSession !== null &&
    session !== null &&
    rawFastSession.sessionId === session.sessionId &&
    rawRgba !== null;
  if (isAlreadyActiveSame) {
    bgCanvas.style.visibility = "visible";
    return;
  }
  const fastSession =
    rawFastSession && rawFastSession.sessionId !== lastConsumedSessionId ? rawFastSession : null;

  if (fastSession) {
    if (fastSession.sessionId === inFlightSessionId) return;
  } else if (inFlightSessionId !== null || (session !== null && rawRgba !== null)) {
    // 已有有效会话在加载中或已展示时，忽略空参数或已消费参数的 shown 事件
    return;
  }

  const seq = ++sessionLoadSeq;
  inFlightSessionId = fastSession?.sessionId ?? "__self__";
  selectionFrame.clearBackbuffers();
  void lukit.window.setIgnoreCursorEvents(false, getSelfLabel()).catch(() => {});
  void syncTheme(lukit).catch(() => {});

  const hadCachedSettings = Boolean(settings);
  const settingsPromise = hadCachedSettings ? Promise.resolve(settings) : loadSettings(lukit);
  let nextSession: CaptureSessionPayload;

  try {
    if (fastSession) {
      const loadedSettings = await settingsPromise;
      if (seq !== sessionLoadSeq) return;
      settings = loadedSettings;
      colorFmt = settings.colorFormat;
      nextSession = fastSession;
      // 仅在复用旧缓存配置时静默后台刷新，避免冷启动重复读取 fs.read
      if (hadCachedSettings) {
        void loadSettings(lukit)
          .then((fresh) => {
            if (seq === sessionLoadSeq) {
              settings = fresh;
              colorFmt = fresh.colorFormat;
            }
          })
          .catch(() => {});
      }
    } else {
      // 快捷键直开 overlay（带 #mode=... 或无 params 唤醒）：并行抓屏 + 拉取可见窗口列表与设置
      const mode = parseHashMode() ?? "capture";
      const [loadedSettings, captured] = await Promise.all([
        settingsPromise,
        createCaptureSession(lukit, {
          mode,
          prefix: "self",
          hideWindow: false,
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
      inFlightSessionId = nextSession.sessionId;
    }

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
    lastConsumedSessionId = nextSession.sessionId;

    // 零拷贝拉取原始 RGBA 缓冲（期间 bgCanvas 保持 hidden，零黑屏闪烁）
    const resp = await fetch(session.frameUrl);
    if (seq !== sessionLoadSeq) return;
    const rawBuf = await resp.arrayBuffer();
    if (seq !== sessionLoadSeq) return;

    const rawView = new Uint8ClampedArray(rawBuf);
    rawRgba = rawView;
    origImageData = new ImageData(rawView, session.width, session.height);

    if (bgCanvas.width !== session.width || bgCanvas.height !== session.height) {
      bgCanvas.width = session.width;
      bgCanvas.height = session.height;
    }
    bgCtx.putImageData(origImageData, 0, 0);

    // 标注画布按需分配显存：无标注时保持 1×1
    if (screenCanvas.width !== 1 || screenCanvas.height !== 1) {
      screenCanvas.width = 1;
      screenCanvas.height = 1;
    }

    refreshMonitorRectsCss();

    windowsList = session.windows ?? [];
    if (session.cursor) {
      const cssPt = rectPhysToCss(session.cursor.x, session.cursor.y, 1, 1);
      cursorPos = { x: cssPt.x, y: cssPt.y };
    }
    const initElem: ElementRectInfo | null = session.initialElement ?? null;
    if (initElem) {
      snap.setInitialElement(initElem);
    }

    // 原子显现首帧桌面与初始选框（无 45ms Promise.race 阻塞）
    bgCanvas.style.visibility = "visible";
    if (phase === "idle" && (windowsList.length > 0 || initElem)) {
      snap.revealInitialSnap(cursorPos.x, cursorPos.y);
      selectionFrame.updateFrameDOM();
    } else {
      selectionFrame.showFullScrim();
    }

    scheduleFrame({ selection: true, badge: true, mag: true, toolbar: true });
  } catch (err) {
    if (seq === sessionLoadSeq) {
      toolbar.showToast(`截图初始化失败：${err instanceof Error ? err.message : String(err)}`, 2400);
    }
    return;
  } finally {
    if (seq === sessionLoadSeq) {
      inFlightSessionId = null;
    }
  }

  // P1 宿主内存空间索引模式：本地仅建轻量空树壳（0 节点 IPC 传输），增量写入命中节点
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
    if (session.initialElement && session.cursor) {
      idx.ingestInspectElementResult(session.cursor.x, session.cursor.y, session.initialElement, true);
    }
    uiTreeIndex = idx;
  };

  if (hostUiSnapshotActive && windowsList.length > 0) {
    ensureHostBackedLocalIndex(windowsList);
  }

  // 若旧版会话未携带 cursor / windows / initialElement，在后台静默补齐（绝不阻塞首帧）
  if (!session.cursor) {
    void lukit.screen
      .getCursor()
      .then((cur) => {
        if (seq !== sessionLoadSeq || !cur?.cursor) return;
        const cssPt = rectPhysToCss(cur.cursor.x, cur.cursor.y, 1, 1);
        cursorPos = { x: cssPt.x, y: cssPt.y };
        if (phase === "idle") {
          snap.updateSmartSnap(cursorPos.x, cursorPos.y);
        }
        scheduleFrame({ selection: true, badge: true, mag: true });
      })
      .catch(() => {});
  }

  if (windowsList.length === 0 && settings.smartSnapWindows) {
    void lukit.screen
      .listWindows({ includeMinimized: false })
      .then((res) => {
        if (seq !== sessionLoadSeq) return;
        const filtered = filterVisibleWindows(res.windows ?? []);
        if (filtered.length === 0) return;
        windowsList = filtered;
        if (hostUiSnapshotActive) {
          ensureHostBackedLocalIndex(filtered);
        }
        if (phase === "idle") {
          snap.onBackgroundSourceReady(cursorPos.x, cursorPos.y);
        }
      })
      .catch(() => {});
  }

  const hostHandledInitialProbe =
    session.initialElement !== undefined || session.uiSnapshotPreloading === true;
  if (!hostHandledInitialProbe && settings.smartSnapElements && session.cursor) {
    const cur = session.cursor;
    void uiProbeInspectAt(lukit, cur.x, cur.y, {
      includeAncestors: true,
      includeSiblings: true,
      maxAncestors: 24,
      maxSiblings: 48,
      maxDepth: 32,
      timeBudgetMs: 45,
      latestWins: true,
    })
      .then((res) => {
        if (seq !== sessionLoadSeq || phase !== "idle") return;
        const elem = res?.element;
        if (!elem?.bounds || elem.bounds.width < 8 || elem.bounds.height < 8) return;
        snap.setInitialElement(elem);
        if (uiTreeIndex?.hasWindows) {
          uiTreeIndex.ingestInspectElementResult(cur.x, cur.y, elem, true);
        }
        snap.onBackgroundSourceReady(cursorPos.x, cursorPos.y);
      })
      .catch(() => {});
  }

  // 旧宿主兼容回退：未预热宿主 IndexedUiSnapshot 时走 screen.getUiTreeSnapshot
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
        if (session?.initialElement && session.cursor) {
          idx.ingestInspectElementResult(
            session.cursor.x,
            session.cursor.y,
            session.initialElement,
            true
          );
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

  // 后台 Web Worker 初始化 Rust WASM 视觉/文本区域索引（静默预热，不扰动静止首帧选框）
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

  // 仅预热后台视觉识别 Worker、主题与配置；主线程 WASM 仅在首次马赛克/模糊时按需懒加载，节省启动争抢与常驻内存
  warmupRegionWorker();
  registerTrayMenuClickHandler(lukit);
  void syncTheme(lukit).catch(() => {});
  void syncTrayMenu(lukit).catch(() => {});
  void loadSettings(lukit)
    .then((loaded) => {
      if (!settings) {
        settings = loaded;
        colorFmt = loaded.colorFormat;
      }
    })
    .catch(() => {});

  // 宿主热唤醒时保证先注入 __lukitApplyFeature(params) / lukit:enter，再派发 lifecycle("shown")，
  // 因此 shown 回调中直接确定性读取 params 或立即自采，无需 60ms 盲等定时器。
  lukit.onLifecycle((ev) => {
    if (ev.state === "shown") {
      void lukit.window.setIgnoreCursorEvents(false, getSelfLabel()).catch(() => {});
      const ctxSession = extractSessionFromParams(getWindowContextParams());
      if (ctxSession) {
        void activateSession(ctxSession);
        return;
      }
      if (inFlightSessionId === null && (session === null || rawRgba === null)) {
        void activateSession();
      }
    } else if (ev.state === "hidden") {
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

  const initialParams = getWindowContextParams();
  if (extractSessionFromParams(initialParams)) {
    void activateSession(initialParams);
  } else if (document.visibilityState === "visible") {
    void activateSession();
  }
}

bootOverlayOnce();
