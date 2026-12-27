import type { DesktopWindowInfo, OcrLine } from "@taolito/lukit-plugin-sdk";
import {
  getLukit,
  syncTheme,
  loadSettings,
  saveSettings,
  buildTimestampName,
  arrayBufferToBase64,
  canvasToPngBase64,
  canvasToPngDataUrl,
  notifyUser,
  smartOcrRecognize,
  renderTextToImageDataUrl,
  openPinWindowFromDataUrl,
  type CaptureSessionPayload,
  type DisplayBounds,
  type ColorFormat,
  type PluginSettings,
} from "./sdk";
import { ICONS } from "./icons";
import {
  loadWasmCore,
  warmupRegionWorker,
  wasmRegionInitAsync,
  wasmDetectVisualRegionsAsync,
  wasmRegionFreeAsync,
  type VisualRegionRect,
  VISUAL_KIND_EDGE,
  VISUAL_KIND_FLOOD,
  VISUAL_KIND_TEXT_LINE,
  VISUAL_KIND_TEXT_BLOCK,
  VISUAL_KIND_ICON,
  wasmApplyMosaic,
  wasmApplyBlur,
  wasmFindVerticalOverlapBidirectional,
  wasmStitchVertical,
  wasmFindHorizontalOverlapBidirectional,
  wasmStitchHorizontal,
  wasmEncodeGif,
} from "./wasm-bridge";
import { UiTreeSpatialIndex } from "./ui-tree-index";

const lukit = getLukit({ bindEscapeKey: false });
function getSelfLabel(): string | undefined {
  return lukit.getWindowContext().label || undefined;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

type ToolKind =
  | "select"
  | "rect"
  | "ellipse"
  | "arrow"
  | "line"
  | "pen"
  | "highlighter"
  | "text"
  | "step"
  | "mosaic"
  | "blur";

interface Annotation {
  id: string;
  kind: Exclude<ToolKind, "select">;
  color: string;
  strokeWidth: number;
  fontSize?: number;
  rotation: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  points?: Array<{ x: number; y: number }>;
  text?: string;
  textW?: number;
  textH?: number;
  stepNum?: number;
}

const COLORS = ["#ff4d4f", "#fbbf24", "#22c55e", "#3aa0ff", "#a855f7", "#ffffff", "#111827"];
const CURSOR_ROTATE =
  `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='22' height='22' viewBox='0 0 24 24' fill='none' stroke='%23ffffff' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 12a9 9 0 1 1-2.64-6.36' stroke='%23000000' stroke-width='4'/%3E%3Cpath d='M21 12a9 9 0 1 1-2.64-6.36'/%3E%3Cpolyline points='21 3 21 9 15 9' stroke='%23000000' stroke-width='4'/%3E%3Cpolyline points='21 3 21 9 15 9'/%3E%3C/svg%3E") 11 11, grab`;
let annoIdSeq = 1;
function nextAnnoId(): string {
  return `a-${annoIdSeq++}`;
}

const IGNORED_WINDOW_TITLES = new Set([
  "program manager",
  "windows input experience",
  "default ime",
  "msctfime ui",
  "microsoft text input application",
  "nvidia geforce overlay",
  "windows shell experience host",
  "task switching",
  "popuphost",
  "search",
  "start",
]);

const IGNORED_PROCESS_NAMES = new Set([
  "textinputhost.exe",
  "shellexperiencehost.exe",
  "startmenuexperiencehost.exe",
  "searchhost.exe",
  "nvidia share.exe",
  "wallpaper32.exe",
  "wallpaper64.exe",
]);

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

// Multi-monitor & hybrid smart region hierarchy (Visual WASM + UIA + Window + Monitor)
interface SnapCandidate {
  rect: Rect;
  label: string;
  priority: number;
}
let monitorRectsCss: Rect[] = [];
let windowsList: DesktopWindowInfo[] = [];
let uiTreeIndex: UiTreeSpatialIndex | null = null;
let regionStack: SnapCandidate[] = [];
let regionLevelIdx = 0;
let hoverSnapRect: Rect | null = null;
let hoverSnapLabel = "";
let uiaCacheRect: Rect | null = null;
let wasmRegionReady = false;
let cachedVisualRects: VisualRegionRect[] = [];
let cachedVisualPos = { x: -9999, y: -9999 };
let visualQuerySeq = 0;
let visualQueryInFlight = false;
let pendingVisualQuery: {
  cssX: number;
  cssY: number;
  physX: number;
  physY: number;
  bounds: { x: number; y: number; w: number; h: number };
  preserveLevel: boolean;
} | null = null;
let exportInFlight = false;

let lastVisualQueryPos = { x: -9999, y: -9999 };
let inspectSeq = 0;
let lastInspectAt = 0;
let lastInspectCursor = { x: -9999, y: -9999 };
let inspectDebounceTimer: number | null = null;

// Selection & interaction state
let selection: Rect | null = null;
let phase:
  | "idle"
  | "selecting"
  | "selected"
  | "moving"
  | "resizing"
  | "drawing"
  | "anno-move"
  | "anno-resize"
  | "anno-rotate"
  | "long"
  | "gif" = "idle";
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
const MAX_HISTORY = 80;
let draftAnno: Annotation | null = null;
let selectedAnnoId: string | null = null;
let annoDragHandle = "";
let annoDragOrig: Annotation | null = null;
let annoDragOrigBounds: { x: number; y: number; w: number; h: number; cx: number; cy: number } | null = null;
let annoDragBeforeSnapshot: Annotation[] | null = null;
let annoDragChanged = false;

function cloneAnnotations(list: Annotation[]): Annotation[] {
  return list.map((a) => ({
    ...a,
    points: a.points ? a.points.map((pt) => ({ ...pt })) : undefined,
  }));
}

function pushUndoSnapshot(snapshot?: Annotation[]): void {
  undoStack.push(snapshot ?? cloneAnnotations(annotations));
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack = [];
  updateUndoRedoButtons();
}

function hasFilteredAnnotations(list: Annotation[]): boolean {
  return list.some((a) => a.kind === "mosaic" || a.kind === "blur");
}

function isAnnotationInteractive(a: Annotation): boolean {
  if (a.kind === "pen" || a.kind === "highlighter") return false;
  return activeTool === a.kind;
}

// OCR state
let ocrLoading = false;
let ocrTextResult: string | null = null;
let ocrLangLabel = "";
let ocrLines: OcrLine[] = [];

// Long screenshot state
let longStatus: "idle" | "ready" | "capturing" = "idle";
let longDirection: "vertical" | "horizontal" = "vertical";
let longAutoScroll = true;
let longOverlayShrunk = false;
let longCaptureAbsRect: { x: number; y: number; w: number; h: number } | null = null;
let longAutoPositioned = false;
let longTimer: number | null = null;
let longBusy = false;
let longFinishing = false;
let longReachedLimit = false;
let longFrameLabel: string | null = null;
let longFrameOpenSeq = 0;
let longScrollPolarity: "auto" | "forward" | "backward" = "auto";
const MAX_LONG_DIM = 15800;
let longStitchedRgba: Uint8ClampedArray | null = null;
let longStitchedW = 0;
let longStitchedH = 0;
let longLastFrameRgba: Uint8ClampedArray | null = null;
let longLastFrameW = 0;
let longLastFrameH = 0;
let longFrameCount = 0;

// GIF recorder state
let gifStatus: "idle" | "ready" | "recording" | "encoding" = "idle";
let gifTimer: number | null = null;
let gifFrames: Array<{ rgba: Uint8ClampedArray; delayCs: number }> = [];
let gifWidth = 0;
let gifHeight = 0;
let gifStartTime = 0;
let liveHudStatEl: HTMLSpanElement | null = null;
let isHoveringHud = false;

// Persistent DOM elements (created ONCE, zero innerHTML thrash)
let scrimFullEl: HTMLDivElement;
let selectionFrameEl: HTMLDivElement;
let selectionHandlesEl: HTMLDivElement[] = [];
let ocrLayerEl: HTMLDivElement;
let tooltipEl: HTMLDivElement;
let sizeBadgeEl: HTMLDivElement;
let magnifierEl: HTMLDivElement;
let magCanvas: HTMLCanvasElement;
let magCtx: CanvasRenderingContext2D;
let magSrcCanvas: HTMLCanvasElement;
let magSrcCtx: CanvasRenderingContext2D;
let magSrcImg: ImageData;
let magCoordEl: HTMLDivElement;
let magSwatchEl: HTMLSpanElement;
let magColorEl: HTMLSpanElement;
let toolbarEl: HTMLDivElement;
let subToolbarEl: HTMLDivElement;
let ocrDrawerEl: HTMLDivElement;
let ocrTextareaEl: HTMLTextAreaElement;
let ocrMetaEl: HTMLSpanElement;
let liveHudEl: HTMLDivElement;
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
      updateSmartSnap(cursorPos.x, cursorPos.y);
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
    updateMagnifier();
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

function normalizeRect(x1: number, y1: number, x2: number, y2: number): Rect {
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    w: Math.abs(x2 - x1),
    h: Math.abs(y2 - y1),
  };
}

function clampRectToBounds(r: Rect, bounds: Rect): Rect | null {
  const x1 = Math.max(bounds.x, r.x);
  const y1 = Math.max(bounds.y, r.y);
  const x2 = Math.min(bounds.x + bounds.w, r.x + r.w);
  const y2 = Math.min(bounds.y + bounds.h, r.y + r.h);
  if (x2 - x1 < 4 || y2 - y1 < 4) return null;
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

function rectsAlmostEqual(a: Rect | null, b: Rect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) <= 1.5 &&
    Math.abs(a.y - b.y) <= 1.5 &&
    Math.abs(a.w - b.w) <= 1.5 &&
    Math.abs(a.h - b.h) <= 1.5
  );
}

function refreshMonitorRectsCss(): void {
  if (!session || longOverlayShrunk) return;
  if (window.innerWidth < 200 || window.innerHeight < 120) return;
  if (session.displays && session.displays.length > 0) {
    monitorRectsCss = session.displays.map((d) => rectPhysToCss(d.x, d.y, d.width, d.height));
  } else {
    monitorRectsCss = [{ x: 0, y: 0, w: window.innerWidth, h: window.innerHeight }];
  }
}

function getMonitorForPoint(x: number, y: number): Rect {
  for (const m of monitorRectsCss) {
    if (x >= m.x && x < m.x + m.w && y >= m.y && y < m.y + m.h) {
      return m;
    }
  }
  return monitorRectsCss[0] ?? { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
}

function getMonitorForRect(r: Rect): Rect {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  return getMonitorForPoint(cx, cy);
}

function rgbToHex(r: number, g: number, b: number): string {
  const h = (n: number) => n.toString(16).padStart(2, "0").toUpperCase();
  return `#${h(r)}${h(g)}${h(b)}`;
}

function rgbToHsl(r: number, g: number, b: number): string {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
  }
  return `hsl(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;
}

function formatColor(r: number, g: number, b: number): string {
  if (colorFmt === "RGB") return `rgb(${r}, ${g}, ${b})`;
  if (colorFmt === "HSL") return rgbToHsl(r, g, b);
  return rgbToHex(r, g, b);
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
  toastEl.style.left = `${Math.round(mon.x + mon.w / 2)}px`;
  toastEl.style.top = `${Math.round(mon.y + 24)}px`;
  toastEl.classList.add("visible");
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove("visible"), ms);
}

// Localized ROI mosaic/blur rebuild — only copies the affected rectangle into Rust WASM!
async function rebuildFilteredLayer(): Promise<void> {
  if (!origImageData) return;
  bgCtx.putImageData(origImageData, 0, 0);

  const pixelEffects = annotations.filter((a) => a.kind === "mosaic" || a.kind === "blur");
  if (pixelEffects.length === 0) return;

  for (const a of pixelEffects) {
    const r = rectCssToPhys(normalizeRect(a.x1, a.y1, a.x2, a.y2));
    if (r.w < 2 || r.h < 2) continue;
    const subData = bgCtx.getImageData(r.x, r.y, r.w, r.h);
    const localRect = { x: 0, y: 0, w: r.w, h: r.h };
    const processed =
      a.kind === "mosaic"
        ? await wasmApplyMosaic(subData, localRect, Math.max(4, Math.round(a.strokeWidth)))
        : await wasmApplyBlur(subData, localRect, Math.max(3, Math.round(a.strokeWidth * 0.7)));
    bgCtx.putImageData(processed, r.x, r.y);
  }
}


let measureCtx: CanvasRenderingContext2D | null = null;
function measureTextBox(text: string, fontSize: number): { w: number; h: number } {
  if (!measureCtx) {
    const c = document.createElement("canvas");
    measureCtx = c.getContext("2d");
  }
  if (!measureCtx) return { w: Math.max(24, text.length * fontSize * 0.7), h: Math.round(fontSize * 1.3) };
  measureCtx.font = `600 ${fontSize}px "Segoe UI", "Microsoft YaHei", sans-serif`;
  const m = measureCtx.measureText(text || " ");
  return {
    w: Math.max(18, Math.ceil(m.width) + 6),
    h: Math.max(18, Math.ceil(fontSize * 1.28)),
  };
}

function getSelectedAnnotation(): Annotation | null {
  if (!selectedAnnoId) return null;
  return annotations.find((a) => a.id === selectedAnnoId) ?? null;
}

function getAnnotationBounds(a: Annotation): { x: number; y: number; w: number; h: number; cx: number; cy: number } {
  if (a.kind === "text") {
    const fs = a.fontSize ?? Math.max(14, a.strokeWidth * 5);
    const sz = a.textW && a.textH ? { w: a.textW, h: a.textH } : measureTextBox(a.text ?? "", fs);
    a.textW = sz.w;
    a.textH = sz.h;
    return { x: a.x1, y: a.y1, w: sz.w, h: sz.h, cx: a.x1 + sz.w / 2, cy: a.y1 + sz.h / 2 };
  }
  if (a.kind === "step") {
    const r = Math.max(10, a.strokeWidth || 14);
    return { x: a.x1 - r, y: a.y1 - r, w: r * 2, h: r * 2, cx: a.x1, cy: a.y1 };
  }
  if (a.kind === "pen" || a.kind === "highlighter") {
    const pts = a.points ?? [{ x: a.x1, y: a.y1 }];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const pt of pts) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
    const pad = Math.max(6, a.strokeWidth * (a.kind === "highlighter" ? 2.2 : 1));
    const x = minX - pad;
    const y = minY - pad;
    const w = Math.max(16, maxX - minX + pad * 2);
    const h = Math.max(16, maxY - minY + pad * 2);
    return { x, y, w, h, cx: x + w / 2, cy: y + h / 2 };
  }
  const minX = Math.min(a.x1, a.x2);
  const minY = Math.min(a.y1, a.y2);
  const w = Math.max(12, Math.abs(a.x2 - a.x1));
  const h = Math.max(12, Math.abs(a.y2 - a.y1));
  return { x: minX, y: minY, w, h, cx: minX + w / 2, cy: minY + h / 2 };
}

function worldToLocal(a: Annotation, wx: number, wy: number): { x: number; y: number } {
  const b = getAnnotationBounds(a);
  const rot = a.rotation || 0;
  if (Math.abs(rot) < 1e-4) return { x: wx, y: wy };
  const dx = wx - b.cx;
  const dy = wy - b.cy;
  const c = Math.cos(-rot);
  const s = Math.sin(-rot);
  return { x: b.cx + dx * c - dy * s, y: b.cy + dx * s + dy * c };
}

function localToWorld(a: Annotation, lx: number, ly: number): { x: number; y: number } {
  const b = getAnnotationBounds(a);
  const rot = a.rotation || 0;
  if (Math.abs(rot) < 1e-4) return { x: lx, y: ly };
  const dx = lx - b.cx;
  const dy = ly - b.cy;
  const c = Math.cos(rot);
  const s = Math.sin(rot);
  return { x: b.cx + dx * c - dy * s, y: b.cy + dx * s + dy * c };
}

function pointToSegDist(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-4) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function hitTestAnnotation(a: Annotation, wx: number, wy: number): boolean {
  const pt = worldToLocal(a, wx, wy);
  const b = getAnnotationBounds(a);
  if (a.kind === "pen" || a.kind === "highlighter") {
    return false;
  }
  if (a.kind === "line") {
    const tol = Math.max(8, a.strokeWidth / 2 + 5);
    return pointToSegDist(pt.x, pt.y, a.x1, a.y1, a.x2, a.y2) <= tol;
  }
  if (a.kind === "arrow") {
    const tol = Math.max(8, a.strokeWidth / 2 + 5);
    if (pointToSegDist(pt.x, pt.y, a.x1, a.y1, a.x2, a.y2) <= tol) return true;
    const head = Math.max(12, a.strokeWidth * 4);
    const angle = Math.atan2(a.y2 - a.y1, a.x2 - a.x1);
    const lx = a.x2 - head * Math.cos(angle - Math.PI / 6);
    const ly = a.y2 - head * Math.sin(angle - Math.PI / 6);
    const rx = a.x2 - head * Math.cos(angle + Math.PI / 6);
    const ry = a.y2 - head * Math.sin(angle + Math.PI / 6);
    return (
      pointToSegDist(pt.x, pt.y, a.x2, a.y2, lx, ly) <= tol ||
      pointToSegDist(pt.x, pt.y, a.x2, a.y2, rx, ry) <= tol ||
      pointToSegDist(pt.x, pt.y, lx, ly, rx, ry) <= tol
    );
  }
  if (a.kind === "ellipse") {
    const dx = pt.x - b.cx;
    const dy = pt.y - b.cy;
    const rx = Math.max(1, b.w / 2);
    const ry = Math.max(1, b.h / 2);
    const tol = Math.max(7, a.strokeWidth / 2 + 5);
    const outerRx = rx + tol;
    const outerRy = ry + tol;
    const outerVal = (dx * dx) / (outerRx * outerRx) + (dy * dy) / (outerRy * outerRy);
    if (outerVal > 1) return false;
    const innerRx = rx - tol;
    const innerRy = ry - tol;
    if (innerRx <= 0 || innerRy <= 0) return true;
    const innerVal = (dx * dx) / (innerRx * innerRx) + (dy * dy) / (innerRy * innerRy);
    return innerVal >= 1;
  }
  if (a.kind === "rect") {
    const tol = Math.max(7, a.strokeWidth / 2 + 5);
    const inOuter =
      pt.x >= b.x - tol && pt.x <= b.x + b.w + tol && pt.y >= b.y - tol && pt.y <= b.y + b.h + tol;
    if (!inOuter) return false;
    const inInner =
      b.w > tol * 2 &&
      b.h > tol * 2 &&
      pt.x > b.x + tol &&
      pt.x < b.x + b.w - tol &&
      pt.y > b.y + tol &&
      pt.y < b.y + b.h - tol;
    return !inInner;
  }
  if (a.kind === "step") {
    return Math.hypot(pt.x - b.cx, pt.y - b.cy) <= Math.max(14, b.w / 2 + 5);
  }
  if (a.kind === "text" || a.kind === "mosaic" || a.kind === "blur") {
    return pt.x >= b.x - 6 && pt.x <= b.x + b.w + 6 && pt.y >= b.y - 6 && pt.y <= b.y + b.h + 6;
  }
  return false;
}

function findTopAnnotationAt(wx: number, wy: number): Annotation | null {
  for (let i = annotations.length - 1; i >= 0; i--) {
    const a = annotations[i];
    if (isAnnotationInteractive(a) && hitTestAnnotation(a, wx, wy)) return a;
  }
  return null;
}

function hitAnnotationHandle(a: Annotation, wx: number, wy: number): string {
  const pt = worldToLocal(a, wx, wy);
  const b = getAnnotationBounds(a);
  // 1. Rotation handle (top center lollipop, 24px above box)
  if (a.kind !== "mosaic" && a.kind !== "blur") {
    if (Math.hypot(pt.x - b.cx, pt.y - (b.y - 24)) <= 10) return "rotate";
  }
  // 2. Endpoint handles for arrow/line
  if (a.kind === "arrow" || a.kind === "line") {
    if (Math.hypot(pt.x - a.x1, pt.y - a.y1) <= 10) return "p1";
    if (Math.hypot(pt.x - a.x2, pt.y - a.y2) <= 10) return "p2";
  }
  // 3. Corner resize handles
  const corners: Array<[string, number, number]> = [
    ["nw", b.x, b.y],
    ["ne", b.x + b.w, b.y],
    ["se", b.x + b.w, b.y + b.h],
    ["sw", b.x, b.y + b.h],
  ];
  for (const [id, hx, hy] of corners) {
    if (Math.hypot(pt.x - hx, pt.y - hy) <= 9) return id;
  }
  return "";
}

function cursorForResizeHandle(handle: string, rotationRad = 0): string {
  const baseAngles: Record<string, number> = {
    e: 0,
    w: 0,
    se: 45,
    nw: 45,
    s: 90,
    n: 90,
    sw: 135,
    ne: 135,
  };
  const base = baseAngles[handle];
  if (base === undefined) return "grab";
  const deg = (((base + (rotationRad * 180) / Math.PI) % 180) + 180) % 180;
  if (deg < 22.5 || deg >= 157.5) return "ew-resize";
  if (deg < 67.5) return "nwse-resize";
  if (deg < 112.5) return "ns-resize";
  return "nesw-resize";
}

function updateHoverCursor(x: number, y: number): void {
  if (!screenCanvas) return;
  if (phase === "long" || phase === "gif") {
    screenCanvas.style.cursor = "default";
    return;
  }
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

function drawAnnotationSelection(ctx: CanvasRenderingContext2D, a: Annotation, sx: number, sy: number): void {
  const b = getAnnotationBounds(a);
  ctx.save();
  ctx.translate(b.cx * sx, b.cy * sy);
  if (a.rotation) ctx.rotate(a.rotation);
  ctx.translate(-b.cx * sx, -b.cy * sy);

  // Dashed bounding box
  ctx.strokeStyle = "#3aa0ff";
  ctx.lineWidth = Math.max(1, sx);
  ctx.setLineDash([4 * sx, 3 * sx]);
  ctx.strokeRect(b.x * sx, b.y * sy, b.w * sx, b.h * sy);
  ctx.setLineDash([]);

  // Rotation lollipop handle
  if (a.kind !== "mosaic" && a.kind !== "blur") {
    const topY = b.y * sy;
    const rotY = (b.y - 24) * sy;
    ctx.beginPath();
    ctx.moveTo(b.cx * sx, topY);
    ctx.lineTo(b.cx * sx, rotY);
    ctx.stroke();

    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#0f6cbd";
    ctx.lineWidth = Math.max(1.2, 1.2 * sx);
    ctx.beginPath();
    ctx.arc(b.cx * sx, rotY, Math.max(4, 4.5 * sx), 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  // Corner resize handles (or endpoint handles for arrow/line)
  const hr = Math.max(3.2, 3.6 * sx);
  const handles: Array<[number, number]> =
    a.kind === "arrow" || a.kind === "line"
      ? [
          [a.x1, a.y1],
          [a.x2, a.y2],
        ]
      : [
          [b.x, b.y],
          [b.x + b.w, b.y],
          [b.x + b.w, b.y + b.h],
          [b.x, b.y + b.h],
        ];
  ctx.fillStyle = "#ffffff";
  ctx.strokeStyle = "#0f6cbd";
  ctx.lineWidth = Math.max(1.2, 1.2 * sx);
  for (const [hx, hy] of handles) {
    ctx.beginPath();
    ctx.arc(hx * sx, hy * sy, hr, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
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

function drawAnnotation(ctx: CanvasRenderingContext2D, a: Annotation, sx: number, sy: number): void {
  if (a.kind === "mosaic" || a.kind === "blur") return;
  ctx.save();
  if (a.rotation) {
    const b = getAnnotationBounds(a);
    ctx.translate(b.cx * sx, b.cy * sy);
    ctx.rotate(a.rotation);
    ctx.translate(-b.cx * sx, -b.cy * sy);
  }
  ctx.strokeStyle = a.color;
  ctx.fillStyle = a.color;
  ctx.lineWidth = a.strokeWidth * sx;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const x1 = a.x1 * sx;
  const y1 = a.y1 * sy;
  const x2 = a.x2 * sx;
  const y2 = a.y2 * sy;

  if (a.kind === "rect") {
    ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
  } else if (a.kind === "ellipse") {
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const rx = Math.abs(x2 - x1) / 2;
    const ry = Math.abs(y2 - y1) / 2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (a.kind === "line") {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  } else if (a.kind === "arrow") {
    const head = Math.max(12, a.strokeWidth * 4) * sx;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
  } else if (a.kind === "pen" || a.kind === "highlighter") {
    if (a.kind === "highlighter") {
      ctx.globalAlpha = 0.36;
      ctx.lineWidth = a.strokeWidth * 4.5 * sx;
    }
    const pts = a.points ?? [];
    if (pts.length > 1) {
      ctx.beginPath();
      ctx.moveTo(pts[0].x * sx, pts[0].y * sy);
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(pts[i].x * sx, pts[i].y * sy);
      }
      ctx.stroke();
    }
  } else if (a.kind === "text" && a.text) {
    const fs = a.fontSize ?? Math.max(14, a.strokeWidth * 5);
    const fontSize = fs * sx;
    ctx.font = `600 ${fontSize}px "Segoe UI", "Microsoft YaHei", sans-serif`;
    ctx.textBaseline = "top";
    ctx.fillText(a.text, x1, y1);
  } else if (a.kind === "step") {
    const r = Math.max(10, a.strokeWidth || 14) * sx;
    ctx.beginPath();
    ctx.arc(x1, y1, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = `700 ${Math.round(r * 0.96)}px "Segoe UI", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(a.stepNum ?? 1), x1, y1 + 1);
  }
  ctx.restore();
}

function getHandles(r: Rect): Array<{ id: string; x: number; y: number }> {
  const mx = r.x + r.w / 2;
  const my = r.y + r.h / 2;
  return [
    { id: "nw", x: r.x, y: r.y },
    { id: "n", x: mx, y: r.y },
    { id: "ne", x: r.x + r.w, y: r.y },
    { id: "e", x: r.x + r.w, y: my },
    { id: "se", x: r.x + r.w, y: r.y + r.h },
    { id: "s", x: mx, y: r.y + r.h },
    { id: "sw", x: r.x, y: r.y + r.h },
    { id: "w", x: r.x, y: my },
  ];
}

let selectionFrameWasHidden = true;

// Pure GPU-composited DOM selection frame + scrim (ZERO full-screen canvas redraw during hover/drag!)
function updateSelectionFrameDOM(): void {
  if (!selectionFrameEl || !scrimFullEl) return;

  if (phase === "long" || phase === "gif") {
    bgCanvas.style.visibility = "hidden";
    scrimFullEl.classList.add("hidden");
    selectionFrameEl.classList.remove("is-smooth");
    if (selection && selection.w > 1 && selection.h > 1) {
      selectionFrameEl.classList.remove("hidden", "is-hover");
      selectionFrameEl.classList.toggle("is-live", phase === "long");
      selectionFrameEl.classList.toggle("is-live-gif", phase === "gif");
      selectionFrameEl.style.transform = `translate3d(${Math.round(selection.x)}px, ${Math.round(selection.y)}px, 0)`;
      selectionFrameEl.style.width = `${Math.round(selection.w)}px`;
      selectionFrameEl.style.height = `${Math.round(selection.h)}px`;
      selectionFrameWasHidden = false;
      for (const h of selectionHandlesEl) h.classList.add("hidden");
    } else {
      selectionFrameEl.classList.add("hidden");
      selectionFrameWasHidden = true;
    }
    return;
  }

  bgCanvas.style.visibility = "visible";
  selectionFrameEl.classList.remove("is-live", "is-live-gif");

  const activeRect = selection ?? hoverSnapRect;
  if (activeRect && activeRect.w > 1 && activeRect.h > 1) {
    scrimFullEl.classList.add("hidden");
    const isHoverPreview = !selection && phase === "idle";
    const wasHidden = selectionFrameWasHidden || selectionFrameEl.classList.contains("hidden");

    if (wasHidden) {
      // Snap instantaneously on first appearance so the frame never flies in from (0, 0)
      selectionFrameEl.classList.remove("is-smooth");
      selectionFrameEl.classList.remove("hidden");
      selectionFrameEl.classList.toggle("is-hover", !selection);
      selectionFrameEl.style.transform = `translate3d(${Math.round(activeRect.x)}px, ${Math.round(activeRect.y)}px, 0)`;
      selectionFrameEl.style.width = `${Math.max(1, Math.round(activeRect.w))}px`;
      selectionFrameEl.style.height = `${Math.max(1, Math.round(activeRect.h))}px`;
      void selectionFrameEl.offsetWidth;
      selectionFrameWasHidden = false;
      if (isHoverPreview) {
        selectionFrameEl.classList.add("is-smooth");
      }
    } else {
      // Smooth PixPin-style glide during hover-snap / Tab / wheel hierarchy switching; 0ms instant during drag/resize/move
      selectionFrameEl.classList.toggle("is-smooth", isHoverPreview);
      selectionFrameEl.classList.toggle("is-hover", !selection);
      selectionFrameEl.style.transform = `translate3d(${Math.round(activeRect.x)}px, ${Math.round(activeRect.y)}px, 0)`;
      selectionFrameEl.style.width = `${Math.max(1, Math.round(activeRect.w))}px`;
      selectionFrameEl.style.height = `${Math.max(1, Math.round(activeRect.h))}px`;
    }

    const showHandles = Boolean(selection);
    for (const h of selectionHandlesEl) {
      h.classList.toggle("hidden", !showHandles);
    }

    if (ocrLayerEl && selection && ocrLines.length > 0) {
      ocrLayerEl.classList.remove("hidden");
      ocrLayerEl.style.transform = `translate3d(${Math.round(selection.x)}px, ${Math.round(selection.y)}px, 0)`;
      ocrLayerEl.style.width = `${Math.max(1, Math.round(selection.w))}px`;
      ocrLayerEl.style.height = `${Math.max(1, Math.round(selection.h))}px`;
    } else if (ocrLayerEl) {
      ocrLayerEl.classList.add("hidden");
    }
  } else {
    selectionFrameEl.classList.remove("is-smooth");
    selectionFrameEl.classList.add("hidden");
    selectionFrameWasHidden = true;
    scrimFullEl.classList.remove("hidden");
    if (ocrLayerEl) ocrLayerEl.classList.add("hidden");
  }
}

// Lightweight annotation-only canvas render (0px touched during hover/selecting/moving/resizing!)
function renderCanvas(): void {
  const hasAnnos = annotations.length > 0 || draftAnno !== null;
  if (!hasAnnos || phase === "long" || phase === "gif") {
    if (annoCanvasHasPixels) {
      screenCtx.clearRect(0, 0, screenCanvas.width, screenCanvas.height);
      annoCanvasHasPixels = false;
    }
    return;
  }

  const sx = scaleX();
  const sy = scaleY();
  screenCtx.clearRect(0, 0, screenCanvas.width, screenCanvas.height);
  annoCanvasHasPixels = true;

  if (selection && selection.w > 1 && selection.h > 1) {
    const pr = rectCssToPhys(selection);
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
  const tw = tooltipEl.offsetWidth || 80;
  const th = tooltipEl.offsetHeight || 22;
  const left = Math.max(mon.x + 6, Math.min(mon.x + mon.w - tw - 6, cx - tw / 2));
  const above = rect.top - th - 6;
  const top = above >= mon.y + 6 ? above : Math.min(mon.y + mon.h - th - 6, rect.bottom + 6);
  tooltipEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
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

  // 0. GPU-Composited Scrim & Crisp 1px Selection Frame (8 handles)
  scrimFullEl = document.createElement("div");
  scrimFullEl.className = "selection-scrim-full";
  uiRoot.appendChild(scrimFullEl);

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
  ocrLayerEl = document.createElement("div");
  ocrLayerEl.className = "overlay-ocr-layer hidden";
  uiRoot.appendChild(ocrLayerEl);

  // 0.6 Custom Multi-Monitor Safe Tooltip
  tooltipEl = document.createElement("div");
  tooltipEl.className = "overlay-tooltip hidden";
  uiRoot.appendChild(tooltipEl);

  // 1. Size Badge
  sizeBadgeEl = document.createElement("div");
  sizeBadgeEl.className = "overlay-size-badge hidden";
  uiRoot.appendChild(sizeBadgeEl);

  // 2. 11x11 Pixel Magnifier
  magnifierEl = document.createElement("div");
  magnifierEl.className = "magnifier-box hidden";
  magCanvas = document.createElement("canvas");
  magCanvas.className = "magnifier-canvas";
  magCanvas.width = 156;
  magCanvas.height = 104;
  magCtx = magCanvas.getContext("2d")!;
  magCtx.imageSmoothingEnabled = false;
  magSrcCanvas = document.createElement("canvas");
  magSrcCanvas.width = 15;
  magSrcCanvas.height = 10;
  magSrcCtx = magSrcCanvas.getContext("2d")!;
  magSrcImg = magSrcCtx.createImageData(15, 10);

  const meta = document.createElement("div");
  meta.className = "magnifier-meta";
  magCoordEl = document.createElement("div");
  const colorRow = document.createElement("div");
  colorRow.className = "magnifier-color-row";
  magSwatchEl = document.createElement("span");
  magSwatchEl.className = "magnifier-swatch";
  magColorEl = document.createElement("span");
  colorRow.appendChild(magSwatchEl);
  colorRow.appendChild(magColorEl);
  const hint = document.createElement("div");
  hint.className = "magnifier-hint";
  hint.textContent = "C 取色 · Shift 格式 · 滚轮/Tab 切区域";
  meta.appendChild(magCoordEl);
  meta.appendChild(colorRow);
  meta.appendChild(hint);

  magnifierEl.appendChild(magCanvas);
  magnifierEl.appendChild(meta);
  uiRoot.appendChild(magnifierEl);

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
  addAct(ICONS.pin, "置顶贴图 (Ctrl+T)", "", () => void pinSelection());
  addAct(ICONS.ocr, "离线文字识别 OCR (O)", "", () => void runOcrOnSelection());
  addAct(ICONS.long, "滚动长截图 (L)", "", () => void startLongCapture());
  addAct(ICONS.gif, "录制 (G)", "", () => void startGifRecord());

  addSep();
  addAct(ICONS.copyFile, "复制为文件 (Ctrl+Shift+C)", "", () => void copySelectionAsFile());
  addAct(ICONS.save, "另存为 (Ctrl+S)", "", () => void saveSelectionAs());
  addAct(ICONS.cancel, "取消 (Esc)", "danger", () => void closeOverlay());
  addAct(ICONS.confirm, "复制位图并完成 (Enter)", "confirm", () => void copySelectionBitmap());

  uiRoot.appendChild(toolbarEl);

  // 4. Compact Sub-toolbar for stroke width & color
  subToolbarEl = document.createElement("div");
  subToolbarEl.className = "sub-toolbar hidden";
  rebuildSubToolbarContent();
  uiRoot.appendChild(subToolbarEl);

  // 5. OCR Drawer (positioned inside active monitor, next to selection)
  ocrDrawerEl = document.createElement("div");
  ocrDrawerEl.className = "ocr-drawer hidden";
  ocrDrawerEl.innerHTML = `
    <div class="ocr-header">
      <div class="ocr-title-wrap">
        <strong>文字识别</strong>
        <span class="ocr-meta" id="ocr-meta"></span>
      </div>
      <div class="ocr-header-actions">
        <button type="button" class="tool-btn danger" id="ocr-close-btn">${ICONS.cancel}</button>
      </div>
    </div>
    <textarea class="ocr-textarea" id="ocr-textarea" spellcheck="false"></textarea>
    <div class="ocr-footer">
      <label class="ocr-auto-check" id="ocr-auto-copy-label">
        <input type="checkbox" id="ocr-auto-copy-check" />
        <span>自动复制不弹窗</span>
      </label>
      <button type="button" class="ocr-action-btn primary" id="ocr-copy-btn">复制</button>
    </div>
  `;
  ocrDrawerEl.addEventListener("mousedown", (e) => e.stopPropagation());
  uiRoot.appendChild(ocrDrawerEl);
  ocrTextareaEl = ocrDrawerEl.querySelector("#ocr-textarea")!;
  ocrMetaEl = ocrDrawerEl.querySelector("#ocr-meta")!;
  const ocrAutoCopyCheck = ocrDrawerEl.querySelector("#ocr-auto-copy-check") as HTMLInputElement | null;
  const ocrAutoCopyLabel = ocrDrawerEl.querySelector("#ocr-auto-copy-label") as HTMLElement | null;
  const ocrCopyBtn = ocrDrawerEl.querySelector("#ocr-copy-btn") as HTMLButtonElement | null;
  const ocrCloseBtn = ocrDrawerEl.querySelector("#ocr-close-btn") as HTMLElement | null;
  if (ocrAutoCopyLabel) bindTooltip(ocrAutoCopyLabel, "勾选后点击 OCR 不再弹出文字识别框，直接复制到剪贴板");
  if (ocrCopyBtn) bindTooltip(ocrCopyBtn, "复制选中文字（未选则复制全部文字）");
  if (ocrCloseBtn) bindTooltip(ocrCloseBtn, "关闭");

  const getSelectedOrAllOcrText = (): string => {
    const start = ocrTextareaEl.selectionStart ?? 0;
    const end = ocrTextareaEl.selectionEnd ?? 0;
    const selected = end > start ? ocrTextareaEl.value.slice(start, end).trim() : "";
    return selected || ocrTextareaEl.value.trim();
  };

  ocrCloseBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    ocrTextResult = null;
    ocrLines = [];
    ocrLoading = false;
    updateOcrDrawer();
    scheduleFrame({ canvas: true });
  });
  ocrAutoCopyCheck?.addEventListener("change", async (e) => {
    e.stopPropagation();
    const checked = Boolean(ocrAutoCopyCheck.checked);
    settings = await saveSettings(lukit, {
      ...settings,
      ocrAutoCopyAndClose: checked,
    });
    if (checked) {
      const txt = getSelectedOrAllOcrText();
      if (txt) {
        await lukit.clipboard.write(txt);
        await notifyUser(lukit, "OCR 已自动复制", txt.slice(0, 80), settings.showNotification);
        await closeOverlay();
      } else {
        showToast("已开启：下次点击 OCR 将直接复制到剪贴板", 1800);
      }
    }
  });
  ocrCopyBtn?.addEventListener("click", async (e) => {
    e.stopPropagation();
    const txt = getSelectedOrAllOcrText();
    if (!txt) return;
    await lukit.clipboard.write(txt);
    await notifyUser(lukit, "OCR 文字已复制", txt.slice(0, 80), settings.showNotification);
    await closeOverlay();
  });

  // 6. Live HUD (for Long / GIF mode)
  liveHudEl = document.createElement("div");
  liveHudEl.className = "live-hud hidden";
  liveHudEl.addEventListener("mouseenter", () => { isHoveringHud = true; });
  liveHudEl.addEventListener("mouseleave", () => { isHoveringHud = false; });
  document.addEventListener("mouseleave", () => { isHoveringHud = false; });
  uiRoot.appendChild(liveHudEl);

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

function rebuildSubToolbarContent(): void {
  cachedSubW = 0;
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
  const rect = selection ?? hoverSnapRect;
  if (phase === "long" || phase === "gif" || !rect || rect.w <= 2 || rect.h <= 2) {
    sizeBadgeEl.classList.add("hidden");
    return;
  }
  const pr = rectCssToPhys(rect);
  const mon = getMonitorForRect(rect);
  const levelInfo =
    !selection && hoverSnapLabel
      ? regionStack.length > 1
        ? `${hoverSnapLabel} ${regionLevelIdx + 1}/${regionStack.length}`
        : hoverSnapLabel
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
  const bw = cachedBadgeW;
  const bh = cachedBadgeH;
  const left = Math.max(mon.x + 8, Math.min(mon.x + mon.w - bw - 8, rect.x));
  const top = rect.y - bh - 6 >= mon.y + 6 ? rect.y - bh - 6 : rect.y + 6;
  sizeBadgeEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
}

function updateMagnifier(): void {
  if (phase !== "idle" && phase !== "selecting") {
    magnifierEl.classList.add("hidden");
    return;
  }
  magnifierEl.classList.remove("hidden");
  const [r, g, b] = samplePixelFast(cursorPos.x, cursorPos.y);
  const phys = cssToPhys(cursorPos.x, cursorPos.y);
  const mon = getMonitorForPoint(cursorPos.x, cursorPos.y);

  const boxW = 160;
  const boxH = 168;
  let left = cursorPos.x + 20;
  let top = cursorPos.y + 20;
  if (left + boxW > mon.x + mon.w - 8) left = cursorPos.x - boxW - 18;
  if (top + boxH > mon.y + mon.h - 8) top = cursorPos.y - boxH - 18;
  left = Math.max(mon.x + 8, Math.min(mon.x + mon.w - boxW - 8, left));
  top = Math.max(mon.y + 8, Math.min(mon.y + mon.h - boxH - 8, top));

  magnifierEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;

  // Draw 15x10 zoomed pixels directly from memory rawRgba (0.02ms, ZERO GPU readback stall!)
  if (rawRgba && session) {
    const sw = session.width;
    const sh = session.height;
    const dst = magSrcImg.data;
    const x0 = phys.x - 7;
    const y0 = phys.y - 5;
    let di = 0;
    for (let dy = 0; dy < 10; dy++) {
      const sy = y0 + dy;
      const inY = sy >= 0 && sy < sh;
      const rowOff = inY ? sy * sw * 4 : 0;
      for (let dx = 0; dx < 15; dx++) {
        const sx = x0 + dx;
        if (inY && sx >= 0 && sx < sw) {
          const si = rowOff + sx * 4;
          dst[di] = rawRgba[si];
          dst[di + 1] = rawRgba[si + 1];
          dst[di + 2] = rawRgba[si + 2];
          dst[di + 3] = 255;
        } else {
          dst[di] = 18;
          dst[di + 1] = 20;
          dst[di + 2] = 26;
          dst[di + 3] = 255;
        }
        di += 4;
      }
    }
    magSrcCtx.putImageData(magSrcImg, 0, 0);
    magCtx.imageSmoothingEnabled = false;
    magCtx.drawImage(magSrcCanvas, 0, 0, 15, 10, 0, 0, 156, 104);
  }

  // Subtle center crosshair
  magCtx.strokeStyle = "rgba(58, 160, 255, 0.95)";
  magCtx.lineWidth = 1.5;
  magCtx.strokeRect(72.5, 47.5, 11, 10);

  magCoordEl.textContent = `${phys.x}, ${phys.y}`;
  magSwatchEl.style.backgroundColor = `rgb(${r},${g},${b})`;
  magColorEl.textContent = formatColor(r, g, b);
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

  // Strictly clamp toolbar inside the CURRENT monitor (never overflows onto another monitor!)
  const mon = getMonitorForRect(selection);
  const margin = 8;
  const maxAllowedW = Math.max(240, mon.w - margin * 2);
  toolbarEl.style.maxWidth = `${Math.floor(maxAllowedW)}px`;

  if (wasBarHidden || cachedBarW === 0) {
    cachedBarW = toolbarEl.offsetWidth || 500;
    cachedBarH = toolbarEl.offsetHeight || 36;
  }
  const barW = Math.min(cachedBarW, maxAllowedW);
  const barH = cachedBarH;

  // Prefer right-aligned to selection right edge (like PixPin), clamped strictly inside current monitor
  let barLeft = selection.x + selection.w - barW;
  barLeft = Math.max(mon.x + margin, Math.min(mon.x + mon.w - barW - margin, barLeft));

  let barTop: number;
  const belowTop = selection.y + selection.h + 8;
  const aboveTop = selection.y - barH - 8;
  if (belowTop + barH <= mon.y + mon.h - margin) {
    barTop = belowTop;
  } else if (aboveTop >= mon.y + margin) {
    barTop = aboveTop;
  } else {
    // Selection fills full height: place cleanly inside bottom-right of selection
    barTop = Math.min(mon.y + mon.h - barH - margin, selection.y + selection.h - barH - 10);
  }

  toolbarEl.style.transform = `translate3d(${Math.round(barLeft)}px, ${Math.round(barTop)}px, 0)`;

  if (activeTool !== "select" || selectedAnnoId !== null) {
    const wasSubHidden = subToolbarEl.classList.contains("hidden");
    subToolbarEl.classList.remove("hidden");
    if (wasSubHidden || cachedSubW === 0) {
      cachedSubW = subToolbarEl.offsetWidth || 240;
      cachedSubH = subToolbarEl.offsetHeight || 34;
    }
    const subW = cachedSubW;
    const subH = cachedSubH;
    const subLeft = Math.max(mon.x + margin, Math.min(mon.x + mon.w - subW - margin, barLeft));
    const belowSub = barTop + barH + 6;
    const aboveSub = barTop - subH - 6;
    const subTop =
      belowSub + subH <= mon.y + mon.h - margin
        ? belowSub
        : Math.max(mon.y + margin, aboveSub);
    subToolbarEl.style.transform = `translate3d(${Math.round(subLeft)}px, ${Math.round(subTop)}px, 0)`;
  } else {
    subToolbarEl.classList.add("hidden");
  }
}

function rebuildOcrOverlayLayer(): void {
  if (!ocrLayerEl) return;
  ocrLayerEl.innerHTML = "";
  if (!selection || ocrLines.length === 0) {
    ocrLayerEl.classList.add("hidden");
    return;
  }
  const pr = rectCssToPhys(selection);
  const imgW = Math.max(1, pr.w);
  const imgH = Math.max(1, pr.h);
  for (const line of ocrLines) {
    const box = document.createElement("div");
    box.className = "overlay-ocr-box";
    box.style.left = `${(line.bounds.x / imgW) * 100}%`;
    box.style.top = `${(line.bounds.y / imgH) * 100}%`;
    box.style.width = `${(line.bounds.width / imgW) * 100}%`;
    box.style.height = `${(line.bounds.height / imgH) * 100}%`;
    const cssLineH = Math.max(10, Math.round((line.bounds.height / imgH) * selection.h * 0.82));
    box.style.fontSize = `${cssLineH}px`;
    box.textContent = line.text;
    bindTooltip(box, "拖选文字或双击复制本行");
    box.addEventListener("mousedown", (e) => e.stopPropagation());
    box.addEventListener("dblclick", async (e) => {
      e.stopPropagation();
      await lukit.clipboard.write(line.text);
      showToast("已复制该行文字");
    });
    ocrLayerEl.appendChild(box);
  }
  ocrLayerEl.classList.remove("hidden");
  ocrLayerEl.style.transform = `translate3d(${Math.round(selection.x)}px, ${Math.round(selection.y)}px, 0)`;
  ocrLayerEl.style.width = `${Math.max(1, Math.round(selection.w))}px`;
  ocrLayerEl.style.height = `${Math.max(1, Math.round(selection.h))}px`;
}

function updateOcrDrawer(): void {
  if (!ocrLoading && ocrTextResult === null) {
    ocrDrawerEl.classList.add("hidden");
    rebuildOcrOverlayLayer();
    return;
  }
  rebuildOcrOverlayLayer();
  ocrDrawerEl.classList.remove("hidden");
  const autoCheck = ocrDrawerEl.querySelector("#ocr-auto-copy-check") as HTMLInputElement | null;
  if (autoCheck) autoCheck.checked = Boolean(settings.ocrAutoCopyAndClose);
  ocrTextareaEl.value = ocrLoading ? "正在离线识别文字，请稍候..." : ocrTextResult ?? "";
  ocrMetaEl.textContent = ocrLoading
    ? "识别中"
    : ocrLangLabel
    ? `${ocrLangLabel} · ${ocrLines.length} 行`
    : "";

  const mon = selection ? getMonitorForRect(selection) : getMonitorForPoint(cursorPos.x, cursorPos.y);
  const drawerW = 320;
  const drawerH = 260;
  let left = selection ? selection.x + selection.w + 12 : mon.x + mon.w - drawerW - 16;
  if (left + drawerW > mon.x + mon.w - 10) {
    left = selection ? selection.x - drawerW - 12 : mon.x + mon.w - drawerW - 16;
  }
  left = Math.max(mon.x + 10, Math.min(mon.x + mon.w - drawerW - 10, left));
  const top = Math.max(
    mon.y + 10,
    Math.min(mon.y + mon.h - drawerH - 10, selection ? selection.y : mon.y + 20)
  );
  ocrDrawerEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
}

function positionLiveHud(): void {
  if (!liveHudEl) return;
  if (longOverlayShrunk) {
    liveHudEl.classList.add("shrunk");
    liveHudEl.style.transform = "none";
    return;
  }
  liveHudEl.classList.remove("shrunk");
  const mon = selection ? getMonitorForRect(selection) : getMonitorForPoint(cursorPos.x, cursorPos.y);
  const hudW = liveHudEl.offsetWidth || 340;
  const hudH = liveHudEl.offsetHeight || 36;
  const left = Math.max(
    mon.x + 10,
    Math.min(mon.x + mon.w - hudW - 10, selection ? selection.x : mon.x + 20)
  );
  const top =
    selection && selection.y - hudH - 10 >= mon.y + 8
      ? selection.y - hudH - 10
      : Math.min(mon.y + mon.h - hudH - 10, selection ? selection.y + selection.h + 10 : mon.y + 16);
  liveHudEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0)`;
}

function updateLiveHudStatOnly(): void {
  if (!liveHudStatEl) return;
  if (phase === "long") {
    if (longFinishing) {
      liveHudStatEl.textContent = "正在生成长图...";
      return;
    }
    const dimText =
      longDirection === "vertical" ? `${longStitchedH}px 高` : `${longStitchedW}px 宽`;
    const dirTag =
      longScrollPolarity === "forward"
        ? longDirection === "vertical"
          ? "↓"
          : "→"
        : longScrollPolarity === "backward"
          ? longDirection === "vertical"
            ? "↑"
            : "←"
          : "";
    const suffix = longReachedLimit ? " · 已达上限" : "";
    liveHudStatEl.textContent =
      longStatus === "ready"
        ? `长截图就绪（${longDirection === "vertical" ? "竖向" : "横向"}）`
        : `长截图${dirTag} · ${longFrameCount} 帧 · ${dimText}${suffix}`;
  } else if (phase === "gif") {
    if (gifStatus === "ready") {
      liveHudStatEl.textContent = `GIF 就绪 · ${settings.gifFps}fps`;
    } else if (gifStatus === "encoding") {
      liveHudStatEl.textContent = `正在编码 ${gifFrames.length} 帧 GIF...`;
    } else {
      const elapsed = ((Date.now() - gifStartTime) / 1000).toFixed(1);
      liveHudStatEl.textContent = `录制中 · ${elapsed}s · ${gifFrames.length} 帧`;
    }
  }
}

// Builds HUD DOM ONLY on mode/status transition — NEVER rebuilt during capture ticks (fixes unclickable Stop button!)
function rebuildLiveHud(): void {
  if (phase !== "long" && phase !== "gif") {
    liveHudEl.classList.add("hidden");
    liveHudStatEl = null;
    isHoveringHud = false;
    return;
  }
  liveHudEl.classList.remove("hidden");
  liveHudEl.innerHTML = "";

  const dot = document.createElement("span");
  dot.className = phase === "gif" && gifStatus === "recording" ? "rec-dot" : "status-dot";
  liveHudEl.appendChild(dot);

  liveHudStatEl = document.createElement("span");
  liveHudStatEl.className = "live-hud-stat";
  liveHudEl.appendChild(liveHudStatEl);
  updateLiveHudStatOnly();

  const mkBtn = (text: string, cls: string, fn: () => void): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `hud-btn ${cls}`.trim();
    b.textContent = text;
    b.addEventListener("mousedown", (e) => e.stopPropagation());
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      fn();
    });
    liveHudEl.appendChild(b);
    return b;
  };

  if (phase === "long") {
    mkBtn("竖向", longDirection === "vertical" ? "active" : "", () => {
      if (longDirection === "vertical") return;
      longDirection = "vertical";
      longStitchedRgba = null;
      longLastFrameRgba = null;
      longFrameCount = 0;
      longStitchedW = 0;
      longStitchedH = 0;
      longReachedLimit = false;
      longScrollPolarity = "auto";
      rebuildLiveHud();
    });
    mkBtn("横向", longDirection === "horizontal" ? "active" : "", () => {
      if (longDirection === "horizontal") return;
      longDirection = "horizontal";
      longStitchedRgba = null;
      longLastFrameRgba = null;
      longFrameCount = 0;
      longStitchedW = 0;
      longStitchedH = 0;
      longReachedLimit = false;
      longScrollPolarity = "auto";
      rebuildLiveHud();
    });
    mkBtn(longAutoScroll ? "暂停自动滚" : "自动滚", longAutoScroll ? "active" : "", () => {
      longAutoScroll = !longAutoScroll;
      if (longAutoScroll) {
        // 首次开启自动滚时强制把光标移入目标滚动区一次，破解鼠标停留在按钮上导致 isHoveringHud=true 的死锁
        longAutoPositioned = false;
        isHoveringHud = false;
      }
      rebuildLiveHud();
      if (longStatus === "capturing") {
        if (longTimer) {
          window.clearTimeout(longTimer);
          longTimer = null;
        }
        longTimer = window.setTimeout(() => void runLongStep(), 60);
      }
    });
    mkBtn("完成并复制", "confirm", () => void finishLongCapture());
    mkBtn("取消", "danger", () => void closeOverlay());
  } else {
    if (gifStatus === "ready") {
      mkBtn("10fps", settings.gifFps === 10 ? "active" : "", () => {
        settings.gifFps = 10;
        rebuildLiveHud();
      });
      mkBtn("15fps", settings.gifFps === 15 ? "active" : "", () => {
        settings.gifFps = 15;
        rebuildLiveHud();
      });
      mkBtn("开始录制", "confirm", () => void beginGifRecording());
      mkBtn("取消", "danger", () => void closeOverlay());
    } else if (gifStatus === "recording") {
      mkBtn("保存", "", () => void finishGifRecord("save"));
      mkBtn("复制", "confirm", () => void finishGifRecord("copy"));
      mkBtn("取消", "danger", () => void closeOverlay());
    } else {
      mkBtn("取消", "danger", () => void closeOverlay());
    }
  }

  positionLiveHud();
}

function compositeSelectionCanvas(): HTMLCanvasElement | null {
  if (!selection) return null;
  const pr = rectCssToPhys(selection);
  const out = document.createElement("canvas");
  out.width = pr.w;
  out.height = pr.h;
  const ctx = out.getContext("2d")!;
  ctx.drawImage(bgCanvas, pr.x, pr.y, pr.w, pr.h, 0, 0, pr.w, pr.h);

  const sx = scaleX();
  const sy = scaleY();
  ctx.save();
  ctx.translate(-pr.x, -pr.y);
  for (const a of annotations) {
    drawAnnotation(ctx, a, sx, sy);
  }
  ctx.restore();
  return out;
}

function canUseZeroCopyFrame(): {
  frameId: string;
  region: { x: number; y: number; width: number; height: number };
} | null {
  if (!selection || !session?.frameId || annotations.length > 0) return null;
  const pr = rectCssToPhys(selection);
  if (pr.w <= 0 || pr.h <= 0) return null;
  return {
    frameId: session.frameId,
    region: { x: pr.x, y: pr.y, width: pr.w, height: pr.h },
  };
}

async function copySelectionBitmap(): Promise<void> {
  if (!selection || exportInFlight) return;
  const showNotif = settings.showNotification;
  const zeroCopy = canUseZeroCopyFrame();
  exportInFlight = true;
  try {
    if (zeroCopy) {
      // 零拷贝直通快路径：宿主 Rust 直接从内存帧裁剪写剪贴板（0ms JS 编码、零 Base64 IPC）
      const { frameId, region } = zeroCopy;
      const writePromise = lukit.clipboard.writeImage({ frameId, region });
      await closeOverlay({ keepFrameId: frameId });
      try {
        await writePromise;
        await notifyUser(lukit, "截图已复制", `${region.width} × ${region.height} px`, showNotif);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await notifyUser(lukit, "复制截图失败", msg, true);
      } finally {
        void lukit.screen.releaseFrame({ frameId }).catch(() => {});
      }
      return;
    }

    const c = compositeSelectionCanvas();
    if (!c) return;
    const w = c.width;
    const h = c.height;
    // 有标注路径：后台线程异步 PNG 编码 + 乐观即时隐藏窗口（<20ms 体感退出）
    const b64Promise = canvasToPngBase64(c);
    await closeOverlay();
    try {
      const base64 = await b64Promise;
      await lukit.clipboard.writeImage({ base64 });
      await notifyUser(lukit, "截图已复制", `${w} × ${h} px`, showNotif);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await notifyUser(lukit, "复制截图失败", msg, true);
    }
  } finally {
    exportInFlight = false;
  }
}

async function copySelectionAsFile(): Promise<void> {
  if (!selection || exportInFlight) return;
  const showNotif = settings.showNotification;
  const fileName = buildTimestampName(settings.filePrefix, "png");
  const zeroCopy = canUseZeroCopyFrame();
  exportInFlight = true;
  try {
    if (zeroCopy) {
      const { frameId, region } = zeroCopy;
      const writePromise = lukit.clipboard.writeImageFile({
        frameId,
        region,
        compression: "fast",
        fileName,
      });
      await closeOverlay({ keepFrameId: frameId });
      try {
        await writePromise;
        await notifyUser(lukit, "已复制为图片文件", fileName, showNotif);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await notifyUser(lukit, "复制图片文件失败", msg, true);
      } finally {
        void lukit.screen.releaseFrame({ frameId }).catch(() => {});
      }
      return;
    }

    const c = compositeSelectionCanvas();
    if (!c) return;
    const b64Promise = canvasToPngBase64(c);
    await closeOverlay();
    try {
      const base64 = await b64Promise;
      await lukit.clipboard.writeImageFile({ base64, fileName });
      await notifyUser(lukit, "已复制为图片文件", fileName, showNotif);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await notifyUser(lukit, "复制图片文件失败", msg, true);
    }
  } finally {
    exportInFlight = false;
  }
}

async function saveSelectionAs(): Promise<void> {
  if (!selection || exportInFlight) return;
  const showNotif = settings.showNotification;
  const defaultName = buildTimestampName(settings.filePrefix, "png");
  const filters = [{ name: "PNG 图像", extensions: ["png"] }];
  const zeroCopy = canUseZeroCopyFrame();
  exportInFlight = true;
  try {
    const hasTwoStageSave =
      typeof lukit.dialog.pickSavePath === "function" &&
      typeof lukit.dialog.writeSaveTarget === "function";

    if (zeroCopy) {
      const { frameId, region } = zeroCopy;
      if (hasTwoStageSave) {
        const picked = await lukit.dialog.pickSavePath({
          title: "保存截图",
          defaultName,
          filters,
        });
        if (picked.canceled || !picked.saveToken) return;
        const writePromise = lukit.dialog.writeSaveTarget({
          saveToken: picked.saveToken,
          frameId,
          region,
          compression: "balanced",
        });
        await closeOverlay({ keepFrameId: frameId });
        try {
          const written = await writePromise;
          await notifyUser(lukit, "截图已保存", written.path || picked.path || defaultName, showNotif);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await notifyUser(lukit, "保存截图失败", msg, true);
        } finally {
          void lukit.screen.releaseFrame({ frameId }).catch(() => {});
        }
        return;
      }

      const res = await lukit.dialog.saveFile({
        title: "保存截图",
        defaultName,
        filters,
        frameId,
        region,
        compression: "balanced",
      });
      if (!res.canceled && res.path) {
        await closeOverlay();
        await notifyUser(lukit, "截图已保存", res.path, showNotif);
      }
      return;
    }

    const c = compositeSelectionCanvas();
    if (!c) return;
    if (hasTwoStageSave) {
      // 两阶段并行保存：0ms 立即弹出原生保存对话框，同时后台线程异步编码 PNG，选完路径瞬间落盘！
      const b64Promise = canvasToPngBase64(c);
      const picked = await lukit.dialog.pickSavePath({
        title: "保存截图",
        defaultName,
        filters,
      });
      if (picked.canceled || !picked.saveToken) return;
      await closeOverlay();
      try {
        const base64 = await b64Promise;
        const written = await lukit.dialog.writeSaveTarget({
          saveToken: picked.saveToken,
          base64,
        });
        await notifyUser(lukit, "截图已保存", written.path || picked.path || defaultName, showNotif);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await notifyUser(lukit, "保存截图失败", msg, true);
      }
      return;
    }

    const base64 = await canvasToPngBase64(c);
    const res = await lukit.dialog.saveFile({
      title: "保存截图",
      defaultName,
      filters,
      base64,
    });
    if (!res.canceled && res.path) {
      await closeOverlay();
      await notifyUser(lukit, "截图已保存", res.path, showNotif);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/cancel|取消/i.test(msg)) {
      await notifyUser(lukit, "保存截图失败", msg, true);
    }
  } finally {
    exportInFlight = false;
  }
}

async function quickSaveSelection(): Promise<void> {
  if (!selection || exportInFlight) return;
  const showNotif = settings.showNotification;
  exportInFlight = true;
  try {
    let dirId = settings.quickSaveDirId;
    if (!dirId) {
      const picked = await lukit.fs.pickDirectory("选择快速保存目录");
      if (picked.canceled || !picked.dirId) return;
      dirId = picked.dirId;
      settings = await saveSettings(lukit, {
        quickSaveDirId: picked.dirId,
        quickSaveDirPath: picked.path ?? picked.name ?? picked.dirId,
      });
    }
    const fileName = buildTimestampName(settings.filePrefix, "png");
    const zeroCopy = canUseZeroCopyFrame();
    if (zeroCopy) {
      const { frameId, region } = zeroCopy;
      const writePromise = lukit.fs.writeAuthorizedFile({
        dirId,
        fileName,
        frameId,
        region,
        compression: "fast",
      });
      await closeOverlay({ keepFrameId: frameId });
      try {
        const written = await writePromise;
        await notifyUser(lukit, "快速保存成功", written.path, showNotif);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await notifyUser(lukit, "快速保存失败", msg, true);
      } finally {
        void lukit.screen.releaseFrame({ frameId }).catch(() => {});
      }
      return;
    }

    const c = compositeSelectionCanvas();
    if (!c) return;
    const b64Promise = canvasToPngBase64(c);
    await closeOverlay();
    try {
      const base64 = await b64Promise;
      const written = await lukit.fs.writeAuthorizedFile({
        dirId,
        fileName,
        base64,
      });
      await notifyUser(lukit, "快速保存成功", written.path, showNotif);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await notifyUser(lukit, "快速保存失败", msg, true);
    }
  } finally {
    exportInFlight = false;
  }
}

async function pinSelection(): Promise<void> {
  if (!selection) return;
  const c = compositeSelectionCanvas();
  if (!c) return;
  try {
    const dataUrl = await canvasToPngDataUrl(c);
    const blobKey = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    await lukit.storage.writeBlob({ key: blobKey, dataUrl });

    const pr = rectCssToPhys(selection);
    const absX = (session?.virtualX ?? 0) + pr.x;
    const absY = (session?.virtualY ?? 0) + pr.y;
    const sf = session?.scaleFactor || window.devicePixelRatio || 1;
    const hashParams = new URLSearchParams({
      key: blobKey,
      x: String(absX),
      y: String(absY),
      w: String(pr.w),
      h: String(pr.h),
    });

    await lukit.window.open({
      pageId: "pin",
      instanceId: blobKey,
      entry: `pin.html#${hashParams.toString()}`,
      mode: "custom",
      width: Math.max(80, Math.round(pr.w / sf)),
      height: Math.max(60, Math.round(pr.h / sf)),
      transparent: true,
      decorations: false,
      alwaysOnTop: true,
      resizable: true,
      focus: true,
      performanceProfile: "balanced",
    });
    await closeOverlay();
  } catch (err) {
    showToast(`贴图失败：${err instanceof Error ? err.message : String(err)}`, 2400);
  }
}

async function runOcrOnSelection(): Promise<void> {
  if (!selection || ocrLoading) return;
  const c = compositeSelectionCanvas();
  if (!c) return;

  ocrLoading = true;
  ocrLines = [];
  ocrLangLabel = "";
  const silentMode = Boolean(settings.ocrAutoCopyAndClose);
  if (silentMode) {
    showToast("正在识别文字...", 8000);
  } else {
    ocrTextResult = "";
    updateOcrDrawer();
  }

  try {
    const res = await smartOcrRecognize(lukit, c);
    ocrLoading = false;
    const text = (res.text || "").trim();
    if (silentMode) {
      if (text) {
        await lukit.clipboard.write(text);
        await notifyUser(lukit, "OCR 已自动复制", text.slice(0, 80), settings.showNotification);
        await closeOverlay();
        return;
      }
      showToast("未检测到文字，请扩大选区重试", 2200);
      return;
    }
    ocrLines = res.lines ?? [];
    ocrLangLabel = res.language || "auto";
    ocrTextResult = text || "(未检测到文字，请尝试扩大选区或确保系统已安装对应语言包)";
  } catch (err) {
    ocrLoading = false;
    ocrLines = [];
    if (silentMode) {
      showToast(`OCR 失败：${err instanceof Error ? err.message : String(err)}`, 2400);
      return;
    }
    ocrTextResult = `识别失败：${err instanceof Error ? err.message : String(err)}`;
  }
  updateOcrDrawer();
  scheduleFrame({ selection: true });
}

async function captureRegionRawRgbaAbs(absRect: {
  x: number;
  y: number;
  w: number;
  h: number;
}): Promise<{ rgba: Uint8ClampedArray; w: number; h: number }> {
  const cap = await lukit.screen.capture({
    region: { x: absRect.x, y: absRect.y, width: absRect.w, height: absRect.h },
    format: "raw_rgba",
    encoding: "frame",
    hideWindow: false,
    restoreWindow: false,
  });
  if (!cap.frameUrl || !cap.frameId) {
    throw new Error("区域截屏未返回帧数据");
  }
  try {
    const resp = await fetch(cap.frameUrl);
    const buf = await resp.arrayBuffer();
    return { rgba: new Uint8ClampedArray(buf), w: cap.width, h: cap.height };
  } finally {
    await lukit.screen.releaseFrame({ frameId: cap.frameId }).catch(() => {});
  }
}

async function captureRegionRawRgba(r: Rect): Promise<{ rgba: Uint8ClampedArray; w: number; h: number }> {
  const pr = rectCssToPhys(r);
  const absX = (session?.virtualX ?? 0) + pr.x;
  const absY = (session?.virtualY ?? 0) + pr.y;
  return captureRegionRawRgbaAbs({ x: absX, y: absY, w: pr.w, h: pr.h });
}

function isFrameNearlyIdentical(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  w: number,
  h: number
): boolean {
  if (a.byteLength !== b.byteLength || w < 16 || h < 16) return false;
  // 避开四周 8% 边缘（滚动条滑块、窗口阴影），在内部区域做 64x48 网格采样
  const marginX = Math.min(48, Math.floor(w / 12));
  const marginY = Math.min(48, Math.floor(h / 12));
  const x0 = marginX;
  const x1 = Math.max(x0 + 8, w - marginX);
  const y0 = marginY;
  const y1 = Math.max(y0 + 8, h - marginY);
  const stepX = Math.max(1, Math.floor((x1 - x0) / 64));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 48));

  let diffSum = 0;
  let changedPx = 0;
  let totalPx = 0;
  for (let y = y0; y < y1; y += stepY) {
    const rowOff = y * w * 4;
    for (let x = x0; x < x1; x += stepX) {
      const idx = rowOff + x * 4;
      const dr = Math.abs(a[idx] - b[idx]);
      const dg = Math.abs(a[idx + 1] - b[idx + 1]);
      const db = Math.abs(a[idx + 2] - b[idx + 2]);
      const d = dr + dg + db;
      diffSum += d;
      if (d > 24) changedPx++;
      totalPx++;
    }
  }
  if (totalPx === 0) return true;
  const meanChannelDiff = diffSum / (totalPx * 3);
  const changedRatio = changedPx / totalPx;
  // 画面几乎静止（如仅光标闪烁或已滚到底部）：跳过拼接，防止帧数虚涨
  return meanChannelDiff < 1.8 && changedRatio < 0.015;
}

async function openLongFrameWindow(absRect: {
  x: number;
  y: number;
  w: number;
  h: number;
}): Promise<void> {
  const openSeq = ++longFrameOpenSeq;
  const pad = 3; // 2px 边框 + 1px 外描边完全落在截取区域之外，绝不污染截图像素
  const fx = absRect.x - pad;
  const fy = absRect.y - pad;
  const fw = absRect.w + pad * 2;
  const fh = absRect.h + pad * 2;
  const sf = session?.scaleFactor || window.devicePixelRatio || 1;
  try {
    const selfLabel = getSelfLabel();
    const info = await lukit.window.open({
      pageId: "long-frame",
      instanceId: "border",
      entry: "long-frame.html",
      mode: "custom",
      width: Math.max(32, Math.round(fw / sf)),
      height: Math.max(32, Math.round(fh / sf)),
      transparent: true,
      decorations: false,
      alwaysOnTop: true,
      resizable: false,
      skipTaskbar: true,
      excludeFromCapture: true,
      ignoreCursorEvents: true,
      focus: false,
      reusable: false,
      performanceProfile: "low-memory",
    });
    if (!info?.label || (selfLabel && info.label === selfLabel)) {
      return;
    }
    // 若在打开期间长截图已结束或被取消，立即销毁边框窗，绝不残留
    if (openSeq !== longFrameOpenSeq || phase !== "long" || longStatus !== "capturing" || longFinishing) {
      await lukit.window.close(info.label).catch(() => {});
      return;
    }
    longFrameLabel = info.label;
    await lukit.window
      .setBounds({
        label: info.label,
        x: fx,
        y: fy,
        width: fw,
        height: fh,
        unit: "physical",
      })
      .catch(() => {});
    await lukit.window.setIgnoreCursorEvents(true, info.label).catch(() => {});
    await lukit.window.setExcludeFromCapture(true, info.label).catch(() => {});
  } catch {
    // 非致命：若边框窗创建失败不影响长截图主流程
  }
}

async function closeLongFrameWindow(): Promise<void> {
  longFrameOpenSeq++;
  const targets = new Set<string>();
  if (longFrameLabel) {
    targets.add(longFrameLabel);
    longFrameLabel = null;
  }
  targets.add("plugin-win-screenshot-long-frame-border");
  try {
    const listed = await lukit.window.list();
    for (const item of listed.items ?? []) {
      if (item.label && item.label.includes("long-frame")) {
        targets.add(item.label);
      }
    }
  } catch {
    // ignore list error
  }
  const selfLabel = getSelfLabel();
  for (const lbl of targets) {
    if (selfLabel && lbl === selfLabel) continue;
    await lukit.window.close(lbl).catch(() => {});
  }
}

async function captureAndStitchOneLongFrame(): Promise<void> {
  if (longStatus !== "capturing" || !longCaptureAbsRect || longBusy || longFinishing || longReachedLimit) return;
  longBusy = true;
  try {
    const frame = await captureRegionRawRgbaAbs(longCaptureAbsRect);
    if (longStatus !== "capturing" || longFinishing) return;

    if (!longStitchedRgba) {
      longStitchedRgba = frame.rgba;
      longStitchedW = frame.w;
      longStitchedH = frame.h;
      longLastFrameRgba = frame.rgba;
      longLastFrameW = frame.w;
      longLastFrameH = frame.h;
      longFrameCount = 1;
      updateLiveHudStatOnly();
      return;
    }

    // 静止帧快速去重
    if (
      longLastFrameRgba &&
      frame.w === longLastFrameW &&
      frame.h === longLastFrameH &&
      isFrameNearlyIdentical(longLastFrameRgba, frame.rgba, frame.w, frame.h)
    ) {
      return;
    }

    const dirMode: 0 | 1 | 2 =
      longScrollPolarity === "forward" ? 1 : longScrollPolarity === "backward" ? 2 : 0;

    if (longDirection === "vertical" && longLastFrameRgba && frame.w === longStitchedW) {
      const match = await wasmFindVerticalOverlapBidirectional(
        longLastFrameRgba,
        frame.w,
        longLastFrameH,
        frame.rgba,
        frame.h,
        dirMode
      );
      if (match.status === "forward" && match.overlap > 0 && match.overlap <= frame.h - 8) {
        const nextH = longStitchedH + frame.h - match.overlap;
        if (nextH > MAX_LONG_DIM) {
          longReachedLimit = true;
          longAutoScroll = false;
          rebuildLiveHud();
          return;
        }
        const stitched = await wasmStitchVertical(
          longStitchedRgba,
          longStitchedW,
          longStitchedH,
          frame.rgba,
          frame.h,
          match.overlap
        );
        longScrollPolarity = "forward";
        longStitchedRgba = stitched.rgba;
        longStitchedH = stitched.height;
        longLastFrameRgba = frame.rgba;
        longLastFrameW = frame.w;
        longLastFrameH = frame.h;
        longFrameCount++;
        updateLiveHudStatOnly();
      } else if (match.status === "backward" && match.overlap > 0 && match.overlap <= frame.h - 8) {
        // 从下往上滚动：将新帧拼接在当前长图「上方」，保证成图保持自然的从上到下阅读顺序！
        const nextH = longStitchedH + frame.h - match.overlap;
        if (nextH > MAX_LONG_DIM) {
          longReachedLimit = true;
          longAutoScroll = false;
          rebuildLiveHud();
          return;
        }
        const stitched = await wasmStitchVertical(
          frame.rgba,
          frame.w,
          frame.h,
          longStitchedRgba,
          longStitchedH,
          match.overlap
        );
        longScrollPolarity = "backward";
        longStitchedRgba = stitched.rgba;
        longStitchedH = stitched.height;
        longLastFrameRgba = frame.rgba;
        longLastFrameW = frame.w;
        longLastFrameH = frame.h;
        longFrameCount++;
        updateLiveHudStatOnly();
      }
    } else if (longDirection === "horizontal" && longLastFrameRgba && frame.h === longStitchedH) {
      const match = await wasmFindHorizontalOverlapBidirectional(
        longLastFrameRgba,
        longLastFrameW,
        frame.h,
        frame.rgba,
        frame.w,
        dirMode
      );
      if (match.status === "forward" && match.overlap > 0 && match.overlap <= frame.w - 8) {
        const nextW = longStitchedW + frame.w - match.overlap;
        if (nextW > MAX_LONG_DIM) {
          longReachedLimit = true;
          longAutoScroll = false;
          rebuildLiveHud();
          return;
        }
        const stitched = await wasmStitchHorizontal(
          longStitchedRgba,
          longStitchedW,
          longStitchedH,
          frame.rgba,
          frame.w,
          match.overlap
        );
        longScrollPolarity = "forward";
        longStitchedRgba = stitched.rgba;
        longStitchedW = stitched.width;
        longLastFrameRgba = frame.rgba;
        longLastFrameW = frame.w;
        longLastFrameH = frame.h;
        longFrameCount++;
        updateLiveHudStatOnly();
      } else if (match.status === "backward" && match.overlap > 0 && match.overlap <= frame.w - 8) {
        // 从右往左滚动：将新帧拼接在当前长图「左侧」
        const nextW = longStitchedW + frame.w - match.overlap;
        if (nextW > MAX_LONG_DIM) {
          longReachedLimit = true;
          longAutoScroll = false;
          rebuildLiveHud();
          return;
        }
        const stitched = await wasmStitchHorizontal(
          frame.rgba,
          frame.w,
          frame.h,
          longStitchedRgba,
          longStitchedW,
          match.overlap
        );
        longScrollPolarity = "backward";
        longStitchedRgba = stitched.rgba;
        longStitchedW = stitched.width;
        longLastFrameRgba = frame.rgba;
        longLastFrameW = frame.w;
        longLastFrameH = frame.h;
        longFrameCount++;
        updateLiveHudStatOnly();
      }
    }
  } catch {
    // ignore transient drop
  } finally {
    longBusy = false;
  }
}

async function runLongStep(): Promise<void> {
  longTimer = null;
  if (longStatus !== "capturing" || !longCaptureAbsRect || longFinishing) return;
  await captureAndStitchOneLongFrame();
  if (longStatus !== "capturing" || !longCaptureAbsRect || longFinishing) return;

  if (longAutoScroll && !longReachedLimit) {
    // 首次 tick（!longAutoPositioned）不受 isHoveringHud 阻塞，主动把光标移入目标区域一次并立即开始滚动；
    // 之后若用户主动把鼠标移回顶部悬浮条（isHoveringHud=true），则自动暂停滚动方便点击停止。
    const shouldScroll = !longAutoPositioned || !isHoveringHud;
    if (shouldScroll) {
      const centerAbsX = longCaptureAbsRect.x + Math.round(longCaptureAbsRect.w / 2);
      const centerAbsY = longCaptureAbsRect.y + Math.round(longCaptureAbsRect.h / 2);
      const moveCoords = longAutoPositioned ? {} : { x: centerAbsX, y: centerAbsY };
      longAutoPositioned = true;
      isHoveringHud = false;
      try {
        if (longDirection === "vertical") {
          await lukit.mouse.sendWheel({
            ...moveCoords,
            deltaY: settings.longScrollDeltaY,
            deltaX: 0,
          });
        } else {
          await lukit.mouse.sendWheel({
            ...moveCoords,
            deltaY: 0,
            deltaX: Math.abs(settings.longScrollDeltaY),
          });
        }
      } catch {
        // ignore transient wheel injection error
      }
    }
    if (longStatus === "capturing" && !longFinishing) {
      longTimer = window.setTimeout(() => void runLongStep(), settings.longScrollIntervalMs);
    }
  } else if (!longReachedLimit) {
    // Manual scroll mode: underlying app is 100% uncovered; poll every 160ms to stitch scrolled content automatically
    longTimer = window.setTimeout(() => void runLongStep(), 160);
  }
}

async function startLongCapture(): Promise<void> {
  if (!selection || longStatus !== "idle") return;
  selectedAnnoId = null;

  // 1. 计算选区的绝对物理坐标与所在显示器物理边界
  const pr = rectCssToPhys(selection);
  const absRect = {
    x: (session?.virtualX ?? 0) + pr.x,
    y: (session?.virtualY ?? 0) + pr.y,
    w: pr.w,
    h: pr.h,
  };
  const cx = absRect.x + absRect.w / 2;
  const cy = absRect.y + absRect.h / 2;
  const matchedDisplay =
    session?.displays && session.displays.length > 0
      ? (session.displays.find(
          (d) => cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height
        ) ?? session.displays[0])
      : null;
  const monPhys = matchedDisplay
    ? { x: matchedDisplay.x, y: matchedDisplay.y, w: matchedDisplay.width, h: matchedDisplay.height }
    : {
        x: session?.virtualX ?? 0,
        y: session?.virtualY ?? 0,
        w: session?.width ?? Math.max(1920, absRect.w),
        h: session?.height ?? Math.max(1080, absRect.h),
      };
  const sf =
    (matchedDisplay?.scaleFactor && matchedDisplay.scaleFactor > 0 ? matchedDisplay.scaleFactor : 0) ||
    (session?.scaleFactor && session.scaleFactor > 0 ? session.scaleFactor : 0) ||
    window.devicePixelRatio ||
    1;

  // 2. 清理可能残留的旧长截图控制条/边框窗，避免重复实例
  const selfLabel = getSelfLabel();
  try {
    const listed = await lukit.window.list();
    for (const item of listed.items ?? []) {
      if (
        item.label &&
        item.label !== selfLabel &&
        (item.label.includes("long-hud") || item.label.includes("long-frame"))
      ) {
        await lukit.window.close(item.label).catch(() => {});
      }
    }
  } catch {
    // ignore
  }

  // 3. 计算独立悬浮控制条窗口的逻辑尺寸与绝对物理位置（绝不缩放复用全屏 overlay 窗口！）
  const hudCssW = 620;
  const hudCssH = 46;
  const hudPhysW = Math.round(hudCssW * sf);
  const hudPhysH = Math.round(hudCssH * sf);
  const pad = Math.round(10 * sf);

  const hudAbsX = Math.max(
    monPhys.x + pad,
    Math.min(monPhys.x + monPhys.w - hudPhysW - pad, absRect.x)
  );
  const hudAbsY =
    absRect.y - hudPhysH - pad >= monPhys.y + 4
      ? absRect.y - hudPhysH - pad
      : absRect.y + absRect.h + pad + hudPhysH <= monPhys.y + monPhys.h - 4
        ? absRect.y + absRect.h + pad
        : monPhys.y + pad;

  const hashParams = new URLSearchParams({
    x: String(absRect.x),
    y: String(absRect.y),
    w: String(absRect.w),
    h: String(absRect.h),
    sf: String(sf),
  });

  try {
    const hudInfo = await lukit.window.open({
      pageId: "long-hud",
      instanceId: "hud",
      entry: `long-hud.html#${hashParams.toString()}`,
      mode: "custom",
      width: hudCssW,
      height: hudCssH,
      transparent: true,
      decorations: false,
      alwaysOnTop: true,
      resizable: false,
      skipTaskbar: true,
      excludeFromCapture: true,
      ignoreCursorEvents: false,
      focus: true,
      hideOnBlur: false,
      hideMainWindow: false,
      reusable: false,
      performanceProfile: "balanced",
    });
    if (hudInfo?.label && hudInfo.label !== selfLabel) {
      await lukit.window
        .setBounds({
          label: hudInfo.label,
          x: hudAbsX,
          y: hudAbsY,
          width: hudPhysW,
          height: hudPhysH,
          unit: "physical",
        })
        .catch(() => {});
      await lukit.window.setIgnoreCursorEvents(false, hudInfo.label).catch(() => {});
      await lukit.window.setExcludeFromCapture(true, hudInfo.label).catch(() => {});
    }
  } catch (err) {
    await notifyUser(
      lukit,
      "长截图启动失败",
      err instanceof Error ? err.message : String(err),
      true
    );
    return;
  }

  // 4. 保持全屏 overlay 窗口原始尺寸完好无损，直接隐藏交由独立 long-hud 托管整个长截图生命周期
  await closeOverlay();
}

async function beginLongCapturing(): Promise<void> {
  if (longStatus === "ready") {
    longStatus = "capturing";
    void runLongStep();
  }
}

async function finishLongCapture(): Promise<void> {
  if (longFinishing) return;
  longFinishing = true;
  longStatus = "idle";
  if (longTimer) {
    window.clearTimeout(longTimer);
    longTimer = null;
  }
  updateLiveHudStatOnly();
  await closeLongFrameWindow();
  await lukit.window.setIgnoreCursorEvents(false, getSelfLabel()).catch(() => {});

  // 若有一帧正在截取中，最多等待 400ms 让其落盘后再导出，避免竞态
  const waitStart = Date.now();
  while (longBusy && Date.now() - waitStart < 400) {
    await new Promise((r) => window.setTimeout(r, 25));
  }

  try {
    if (!longStitchedRgba || longStitchedW === 0 || longStitchedH === 0) {
      return;
    }

    const srcW = longStitchedW;
    const srcH = longStitchedH;
    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = srcW;
    srcCanvas.height = srcH;
    const srcCtx = srcCanvas.getContext("2d");
    if (!srcCtx) {
      throw new Error("无法创建画布上下文");
    }
    srcCtx.putImageData(
      new ImageData(
        new Uint8ClampedArray(longStitchedRgba.buffer as ArrayBuffer, longStitchedRgba.byteOffset, longStitchedRgba.byteLength),
        srcW,
        srcH
      ),
      0,
      0
    );

    let outCanvas = srcCanvas;
    if (srcW > MAX_LONG_DIM || srcH > MAX_LONG_DIM) {
      const ratio = Math.min(MAX_LONG_DIM / srcW, MAX_LONG_DIM / srcH);
      const dst = document.createElement("canvas");
      dst.width = Math.max(1, Math.round(srcW * ratio));
      dst.height = Math.max(1, Math.round(srcH * ratio));
      const dctx = dst.getContext("2d");
      if (dctx) {
        dctx.drawImage(srcCanvas, 0, 0, dst.width, dst.height);
        outCanvas = dst;
      }
    }

    const dataUrl = await canvasToPngDataUrl(outCanvas);
    if (!dataUrl || !dataUrl.startsWith("data:image/png;base64,") || dataUrl.length < 64) {
      throw new Error(`长图尺寸过大（${srcW}×${srcH}），浏览器画布编码失败`);
    }

    const dirLabel = longDirection === "vertical" ? "竖向" : "横向";
    try {
      await lukit.clipboard.writeImage({ dataUrl });
      await notifyUser(
        lukit,
        `${dirLabel}长截图已完成并复制`,
        `共拼接 ${longFrameCount} 帧 · ${outCanvas.width} × ${outCanvas.height} px`,
        settings.showNotification
      );
    } catch (clipErr) {
      // 超大长图写剪贴板失败时自动回退另存为文件，避免成果丢失
      const saved = await lukit.dialog.saveFile({
        title: "保存长截图",
        defaultName: buildTimestampName(`${settings.filePrefix}_Long`, "png"),
        filters: [{ name: "PNG 图像", extensions: ["png"] }],
        dataUrl,
      }).catch(() => ({ canceled: true, path: "" }));
      if (!saved.canceled && saved.path) {
        await notifyUser(lukit, `${dirLabel}长截图已保存`, saved.path, settings.showNotification);
      } else {
        await notifyUser(
          lukit,
          "长截图复制失败",
          clipErr instanceof Error ? clipErr.message : String(clipErr),
          true
        );
      }
    }
  } catch (err) {
    await notifyUser(
      lukit,
      "长截图导出失败",
      err instanceof Error ? err.message : String(err),
      true
    );
  } finally {
    longFinishing = false;
    await closeOverlay();
  }
}

async function startGifRecord(): Promise<void> {
  if (!selection || gifStatus !== "idle") return;
  selectedAnnoId = null;

  // 1. 计算选区绝对物理坐标与所在显示器物理边界
  const pr = rectCssToPhys(selection);
  const absRect = {
    x: (session?.virtualX ?? 0) + pr.x,
    y: (session?.virtualY ?? 0) + pr.y,
    w: pr.w,
    h: pr.h,
  };
  const cx = absRect.x + absRect.w / 2;
  const cy = absRect.y + absRect.h / 2;
  const matchedDisplay =
    session?.displays && session.displays.length > 0
      ? (session.displays.find(
          (d) => cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height
        ) ?? session.displays[0])
      : null;
  const monPhys = matchedDisplay
    ? { x: matchedDisplay.x, y: matchedDisplay.y, w: matchedDisplay.width, h: matchedDisplay.height }
    : {
        x: session?.virtualX ?? 0,
        y: session?.virtualY ?? 0,
        w: session?.width ?? Math.max(1920, absRect.w),
        h: session?.height ?? Math.max(1080, absRect.h),
      };
  const sf =
    (matchedDisplay?.scaleFactor && matchedDisplay.scaleFactor > 0 ? matchedDisplay.scaleFactor : 0) ||
    (session?.scaleFactor && session.scaleFactor > 0 ? session.scaleFactor : 0) ||
    window.devicePixelRatio ||
    1;

  // 2. 清理可能残留的旧悬浮控制条/边框窗
  const selfLabel = getSelfLabel();
  try {
    const listed = await lukit.window.list();
    for (const item of listed.items ?? []) {
      if (
        item.label &&
        item.label !== selfLabel &&
        (item.label.includes("long-hud") || item.label.includes("long-frame"))
      ) {
        await lukit.window.close(item.label).catch(() => {});
      }
    }
  } catch {
    // ignore
  }

  // 3. 在选区外打开独立悬浮 GIF/MP4 录屏控制条（红虚线边框 + 立刻关闭全屏 overlay，彻底释放电脑操作！）
  const hudCssW = 650;
  const hudCssH = 46;
  const hudPhysW = Math.round(hudCssW * sf);
  const hudPhysH = Math.round(hudCssH * sf);
  const pad = Math.round(10 * sf);

  const hudAbsX = Math.max(
    monPhys.x + pad,
    Math.min(monPhys.x + monPhys.w - hudPhysW - pad, absRect.x)
  );
  const hudAbsY =
    absRect.y - hudPhysH - pad >= monPhys.y + 4
      ? absRect.y - hudPhysH - pad
      : absRect.y + absRect.h + pad + hudPhysH <= monPhys.y + monPhys.h - 4
        ? absRect.y + absRect.h + pad
        : monPhys.y + pad;

  const hashParams = new URLSearchParams({
    mode: "gif",
    x: String(absRect.x),
    y: String(absRect.y),
    w: String(absRect.w),
    h: String(absRect.h),
    sf: String(sf),
  });

  try {
    const hudInfo = await lukit.window.open({
      pageId: "long-hud",
      instanceId: "hud",
      entry: `long-hud.html#${hashParams.toString()}`,
      mode: "custom",
      width: hudCssW,
      height: hudCssH,
      transparent: true,
      decorations: false,
      alwaysOnTop: true,
      resizable: false,
      skipTaskbar: true,
      excludeFromCapture: true,
      ignoreCursorEvents: false,
      focus: true,
      hideOnBlur: false,
      hideMainWindow: false,
      reusable: false,
      performanceProfile: "balanced",
    });
    if (hudInfo?.label && hudInfo.label !== selfLabel) {
      await lukit.window
        .setBounds({
          label: hudInfo.label,
          x: hudAbsX,
          y: hudAbsY,
          width: hudPhysW,
          height: hudPhysH,
          unit: "physical",
        })
        .catch(() => {});
      await lukit.window.setIgnoreCursorEvents(false, hudInfo.label).catch(() => {});
      await lukit.window.setExcludeFromCapture(true, hudInfo.label).catch(() => {});
    }
  } catch (err) {
    await notifyUser(
      lukit,
      "GIF 录屏启动失败",
      err instanceof Error ? err.message : String(err),
      true
    );
    return;
  }

  // 立即隐藏全屏选区 overlay 窗口，让用户自由操作电脑！
  await closeOverlay();
}

async function beginGifRecording(): Promise<void> {
  if (!selection || gifStatus !== "ready") return;
  gifStatus = "recording";
  gifFrames = [];
  gifStartTime = Date.now();
  const pr = rectCssToPhys(selection);
  gifWidth = pr.w;
  gifHeight = pr.h;
  rebuildLiveHud();

  const intervalMs = Math.round(1000 / settings.gifFps);
  const delayCs = Math.max(4, Math.round(intervalMs / 10));

  const tick = async () => {
    if (gifStatus !== "recording" || !selection) return;
    try {
      const frame = await captureRegionRawRgba(selection);
      if (gifStatus !== "recording") return;
      if (frame.w === gifWidth && frame.h === gifHeight) {
        gifFrames.push({ rgba: frame.rgba, delayCs });
      }
      updateLiveHudStatOnly();
    } catch {
      // ignore single drop
    }
    if (gifStatus === "recording" && gifFrames.length < 360) {
      gifTimer = window.setTimeout(() => void tick(), intervalMs);
    }
  };
  void tick();
}

async function finishGifRecord(action: "copy" | "save" = "copy"): Promise<void> {
  if (gifStatus !== "recording") return;
  gifStatus = "encoding";
  if (gifTimer) {
    window.clearTimeout(gifTimer);
    gifTimer = null;
  }
  rebuildLiveHud();
  if (gifFrames.length === 0) {
    gifStatus = "idle";
    await closeOverlay();
    return;
  }
  try {
    const gifBytes = await wasmEncodeGif(gifWidth, gifHeight, gifFrames);
    const b64 = arrayBufferToBase64(gifBytes);
    const fileName = buildTimestampName(`${settings.filePrefix}_GIF`, "gif");
    const sizeText = `${gifFrames.length} 帧 · ${(gifBytes.byteLength / 1024).toFixed(1)} KB`;

    if (action === "save") {
      const saved = await lukit.dialog.saveFile({
        title: "保存 GIF 动图",
        defaultName: fileName,
        filters: [{ name: "GIF 动图", extensions: ["gif"] }],
        base64: b64,
      });
      // 用户取消保存静默退出，绝不报错
      if (!saved.canceled && saved.path) {
        await notifyUser(lukit, "GIF 已保存", sizeText, settings.showNotification);
      }
    } else {
      await lukit.clipboard.writeImageFile({
        base64: b64,
        fileName,
      });
      await notifyUser(lukit, "GIF 已复制到剪贴板", `${fileName}（${sizeText}）`, settings.showNotification);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!(action === "save" && /cancel|取消/i.test(msg))) {
      await notifyUser(
        lukit,
        action === "save" ? "GIF 保存失败" : "GIF 复制失败",
        msg,
        true
      );
    }
  }
  gifStatus = "idle";
  await closeOverlay();
}

async function undo(): Promise<void> {
  const prev = undoStack.pop();
  if (!prev) return;
  const needFilter = hasFilteredAnnotations(annotations) || hasFilteredAnnotations(prev);
  redoStack.push(cloneAnnotations(annotations));
  annotations = prev;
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

async function redo(): Promise<void> {
  const next = redoStack.pop();
  if (!next) return;
  const needFilter = hasFilteredAnnotations(annotations) || hasFilteredAnnotations(next);
  undoStack.push(cloneAnnotations(annotations));
  annotations = next;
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

function resetInteractiveState(): void {
  if (activeTextInput) {
    activeTextInput.remove();
    activeTextInput = null;
  }
  if (longTimer) {
    window.clearTimeout(longTimer);
    longTimer = null;
  }
  if (gifTimer) {
    window.clearTimeout(gifTimer);
    gifTimer = null;
  }
  if (inspectDebounceTimer) {
    window.clearTimeout(inspectDebounceTimer);
    inspectDebounceTimer = null;
  }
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

  ocrLoading = false;
  ocrTextResult = null;
  ocrLangLabel = "";
  ocrLines = [];

  regionStack = [];
  regionLevelIdx = 0;
  hoverSnapRect = null;
  hoverSnapLabel = "";
  uiaCacheRect = null;
  uiTreeIndex = null;
  windowsList = [];
  wasmRegionReady = false;
  cachedVisualRects = [];
  cachedVisualPos = { x: -9999, y: -9999 };
  visualQuerySeq++;
  visualQueryInFlight = false;
  pendingVisualQuery = null;
  lastVisualQueryPos = { x: -9999, y: -9999 };
  lastInspectCursor = { x: -9999, y: -9999 };
  inspectSeq++;

  longStatus = "idle";
  longOverlayShrunk = false;
  longCaptureAbsRect = null;
  longAutoPositioned = false;
  longBusy = false;
  longFinishing = false;
  longReachedLimit = false;
  longScrollPolarity = "auto";
  longStitchedRgba = null;
  longStitchedW = 0;
  longStitchedH = 0;
  longLastFrameRgba = null;
  longLastFrameW = 0;
  longLastFrameH = 0;
  longFrameCount = 0;

  gifStatus = "idle";
  gifFrames = [];
  gifWidth = 0;
  gifHeight = 0;
  gifStartTime = 0;
  isHoveringHud = false;

  if (screenCtx && screenCanvas) {
    screenCtx.clearRect(0, 0, screenCanvas.width, screenCanvas.height);
    annoCanvasHasPixels = false;
    screenCanvas.style.visibility = "visible";
    screenCanvas.style.cursor = "crosshair";
  }
  if (selectionFrameEl) {
    selectionFrameEl.classList.remove("is-smooth");
    selectionFrameEl.classList.add("hidden");
  }
  selectionFrameWasHidden = true;
  if (scrimFullEl) scrimFullEl.classList.add("hidden");
  if (ocrLayerEl) {
    ocrLayerEl.classList.add("hidden");
    ocrLayerEl.innerHTML = "";
  }
  if (sizeBadgeEl) sizeBadgeEl.classList.add("hidden");
  if (magnifierEl) magnifierEl.classList.add("hidden");
  if (toolbarEl) toolbarEl.classList.add("hidden");
  if (subToolbarEl) subToolbarEl.classList.add("hidden");
  if (ocrDrawerEl) ocrDrawerEl.classList.add("hidden");
  if (liveHudEl) {
    liveHudEl.classList.add("hidden");
    liveHudEl.classList.remove("shrunk");
    liveHudEl.style.transform = "";
  }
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
    if (screenCtx && screenCanvas.width > 0 && screenCanvas.height > 0) {
      screenCtx.clearRect(0, 0, screenCanvas.width, screenCanvas.height);
    }
  }
}

function waitTwoAnimationFrames(timeoutMs = 60): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(finish);
    });
  });
}

async function releaseSessionResources(opts?: { keepFrameId?: string }): Promise<void> {
  sessionLoadSeq++;
  clearCanvasBackbuffersImmediate();
  resetInteractiveState();
  wasmRegionFreeAsync();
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

function hitHandle(r: Rect, x: number, y: number): string {
  for (const h of getHandles(r)) {
    if (Math.hypot(h.x - x, h.y - y) <= 9) return h.id;
  }
  return "";
}

function pointInRect(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

function pushUniqueCandidate(list: SnapCandidate[], rect: Rect, label: string, priority = 2): void {
  if (rect.w < 10 || rect.h < 10) return;
  const small = rect.w <= 64 && rect.h <= 64;
  const posTol = small ? 5 : 8;
  const sizeTol = small ? 8 : 12;
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (
      Math.abs(item.rect.x - rect.x) <= posTol &&
      Math.abs(item.rect.y - rect.y) <= posTol &&
      Math.abs(item.rect.w - rect.w) <= sizeTol &&
      Math.abs(item.rect.h - rect.h) <= sizeTol
    ) {
      if (priority > item.priority) {
        list[i] = { rect, label, priority };
      }
      return;
    }
  }
  list.push({ rect, label, priority });
}

function applyRegionStackLevel(idx: number): void {
  if (regionStack.length === 0) {
    if (hoverSnapRect !== null) {
      hoverSnapRect = null;
      hoverSnapLabel = "";
      scheduleFrame({ selection: true, badge: true });
    }
    return;
  }
  regionLevelIdx = Math.max(0, Math.min(regionStack.length - 1, idx));
  const picked = regionStack[regionLevelIdx];
  const changed = !rectsAlmostEqual(hoverSnapRect, picked.rect) || hoverSnapLabel !== picked.label;
  if (changed) {
    hoverSnapRect = picked.rect;
    hoverSnapLabel = picked.label;
    scheduleFrame({ selection: true, badge: true });
  }
}

function stepRegionLevel(delta: number): void {
  if (regionStack.length <= 1) return;
  const nextIdx = (regionLevelIdx + delta + regionStack.length) % regionStack.length;
  applyRegionStackLevel(nextIdx);
}

function scheduleVisualRegionQuery(
  cssX: number,
  cssY: number,
  physX: number,
  physY: number,
  bounds: { x: number; y: number; w: number; h: number },
  preserveLevel: boolean
): void {
  if (!settings.smartSnapElements || !wasmRegionReady || phase !== "idle") return;
  pendingVisualQuery = { cssX, cssY, physX, physY, bounds, preserveLevel };
  if (visualQueryInFlight) return;

  const pump = () => {
    const job = pendingVisualQuery;
    if (!job || !wasmRegionReady || phase !== "idle") {
      visualQueryInFlight = false;
      pendingVisualQuery = null;
      return;
    }
    pendingVisualQuery = null;
    visualQueryInFlight = true;
    const seq = ++visualQuerySeq;
    const loadSeq = sessionLoadSeq;
    void wasmDetectVisualRegionsAsync(job.physX, job.physY, job.bounds)
      .then((rects) => {
        if (seq === visualQuerySeq && loadSeq === sessionLoadSeq && phase === "idle") {
          cachedVisualRects = rects;
          cachedVisualPos = { x: job.cssX, y: job.cssY };
          rebuildRegionStack(cursorPos.x, cursorPos.y, job.preserveLevel || regionLevelIdx > 0, true);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (pendingVisualQuery && loadSeq === sessionLoadSeq && phase === "idle") {
          pump();
        } else {
          visualQueryInFlight = false;
        }
      });
  };
  pump();
}

// Stage-2 Dual-Engine Smart Region Fusion:
// 0ms Full-Screen UIA Tree Snapshot (Z-Order occluded spatial index) + Async Worker Rust WASM Visual Engine
function rebuildRegionStack(
  cssX: number,
  cssY: number,
  preserveLevel: boolean,
  skipAsyncVisual = false
): void {
  if (!settings.smartSnapWindows) {
    regionStack = [];
    applyRegionStackLevel(0);
    return;
  }

  const mon = getMonitorForPoint(cssX, cssY);
  const phys = cssToPhys(cssX, cssY);
  const absX = (session?.virtualX ?? 0) + phys.x;
  const absY = (session?.virtualY ?? 0) + phys.y;
  const candidates: SnapCandidate[] = [];

  // 1. Query full-screen UIA Spatial Index (0ms, zero IPC, strict Z-Order occlusion)
  let matchedWin: Rect | null = null;
  const uiaQuery = uiTreeIndex ? uiTreeIndex.queryAt(absX, absY) : null;
  if (uiaQuery?.topWindow) {
    const b = uiaQuery.topWindow.bounds;
    matchedWin = clampRectToBounds(rectPhysToCss(b.x, b.y, b.width, b.height), mon);
  } else {
    for (const win of windowsList) {
      const b = win.bounds;
      if (absX >= b.x && absX < b.x + b.width && absY >= b.y && absY < b.y + b.height) {
        const clamped = clampRectToBounds(rectPhysToCss(b.x, b.y, b.width, b.height), mon);
        if (clamped) {
          matchedWin = clamped;
          break;
        }
      }
    }
  }

  const searchBoundCss = matchedWin ?? mon;
  const searchBoundPhys = rectCssToPhys(searchBoundCss);

  // 2. Inject Z-Order-occluded UIA control hierarchy chain (priority 3: mathematically exact OS bounds)
  if (settings.smartSnapElements && uiaQuery && uiaQuery.hits.length > 0) {
    for (let i = 0; i < uiaQuery.hits.length; i++) {
      const hit = uiaQuery.hits[i];
      if (hit.isWindowRoot) continue;
      const b = hit.bounds;
      const clamped = clampRectToBounds(rectPhysToCss(b.x, b.y, b.width, b.height), searchBoundCss);
      if (clamped && pointInRect(clamped, cssX, cssY)) {
        if (clamped.w * clamped.h >= mon.w * mon.h * 0.94) continue;
        pushUniqueCandidate(candidates, clamped, hit.label, 3);
      }
    }
  }

  // 3. Fuse Worker-offloaded Rust WASM Visual Engine (0ms main-thread block):
  // Immediately reuse fresh cached hits near cursor, and dispatch coalesced async Worker query for new positions
  if (settings.smartSnapElements && wasmRegionReady) {
    if (!skipAsyncVisual) {
      scheduleVisualRegionQuery(cssX, cssY, phys.x, phys.y, searchBoundPhys, preserveLevel);
    }
    const cacheFresh =
      cachedVisualRects.length > 0 && Math.hypot(cssX - cachedVisualPos.x, cssY - cachedVisualPos.y) <= 14;
    if (cacheFresh) {
      const sx = scaleX();
      const sy = scaleY();
      for (let i = 0; i < cachedVisualRects.length; i++) {
        const vr = cachedVisualRects[i];
        const cssRect: Rect = {
          x: vr.x / sx,
          y: vr.y / sy,
          w: vr.w / sx,
          h: vr.h / sy,
        };
        const clamped = clampRectToBounds(cssRect, searchBoundCss);
        if (clamped && pointInRect(clamped, cssX, cssY)) {
          const lbl =
            vr.kind === VISUAL_KIND_ICON
              ? "图标"
              : vr.kind === VISUAL_KIND_TEXT_LINE
              ? "文字"
              : vr.kind === VISUAL_KIND_TEXT_BLOCK
              ? "文本块"
              : vr.kind === VISUAL_KIND_FLOOD
              ? "视觉元素"
              : vr.kind === VISUAL_KIND_EDGE
              ? "视觉区域"
              : "视觉区域";
          pushUniqueCandidate(candidates, clamped, lbl, 2);
        }
      }
    }
  }

  // 4. Fallback single-point UIA cache (only used on legacy hosts without getUiTreeSnapshot)
  if (settings.smartSnapElements && !uiTreeIndex?.hasNodes && uiaCacheRect && pointInRect(uiaCacheRect, cssX, cssY)) {
    const clampedUia = clampRectToBounds(uiaCacheRect, searchBoundCss);
    if (clampedUia) {
      pushUniqueCandidate(candidates, clampedUia, "UI 控件", 3);
    }
  }

  // 5. Add desktop window & current monitor as outer hierarchy levels
  if (matchedWin) {
    pushUniqueCandidate(candidates, matchedWin, "应用窗口", 3);
  }
  pushUniqueCandidate(candidates, mon, "当前屏幕", 1);

  // Sort strictly by area ascending: smallest element -> card/panel -> window -> monitor
  candidates.sort((a, b) => a.rect.w * a.rect.h - b.rect.w * b.rect.h);
  regionStack = candidates;

  if (preserveLevel && hoverSnapRect && pointInRect(hoverSnapRect, cssX, cssY)) {
    // Keep user's current level if it still exists in the rebuilt stack
    const matchIdx = regionStack.findIndex((c) => rectsAlmostEqual(c.rect, hoverSnapRect));
    if (matchIdx >= 0) {
      applyRegionStackLevel(matchIdx);
      return;
    }
  }
  applyRegionStackLevel(0);
}

function updateSmartSnap(cssX: number, cssY: number): void {
  if (!settings.smartSnapWindows) {
    regionStack = [];
    applyRegionStackLevel(0);
    return;
  }

  // Release UIA cache once cursor exits it
  if (uiaCacheRect && !pointInRect(uiaCacheRect, cssX, cssY)) {
    uiaCacheRect = null;
  }

  // Hysteresis throttle: skip redundant visual recompute for small movements inside locked rect
  const distVisual = Math.hypot(cssX - lastVisualQueryPos.x, cssY - lastVisualQueryPos.y);
  const insideCurrent = hoverSnapRect !== null && pointInRect(hoverSnapRect, cssX, cssY);
  if (!insideCurrent || distVisual >= 5) {
    lastVisualQueryPos = { x: cssX, y: cssY };
    rebuildRegionStack(cssX, cssY, insideCurrent && regionLevelIdx > 0);
  }

  // Legacy dwell-only single-point UIA fallback (skipped completely when full-screen UIA Tree Snapshot is ready!)
  if (!settings.smartSnapElements || uiTreeIndex?.hasNodes) return;
  const movedDist = Math.hypot(cssX - lastInspectCursor.x, cssY - lastInspectCursor.y);
  const now = performance.now();

  const runInspect = () => {
    if (phase !== "idle") return;
    lastInspectAt = performance.now();
    lastInspectCursor = { x: cursorPos.x, y: cursorPos.y };
    const seq = ++inspectSeq;
    const p = cssToPhys(cursorPos.x, cursorPos.y);
    const ax = (session?.virtualX ?? 0) + p.x;
    const ay = (session?.virtualY ?? 0) + p.y;
    const curMon = getMonitorForPoint(cursorPos.x, cursorPos.y);

    void lukit.screen
      .inspectElementAt(ax, ay)
      .then((res) => {
        if (seq !== inspectSeq || phase !== "idle") return;
        const b = res?.element?.bounds;
        if (!b || b.width < 18 || b.height < 14) return;
        const cssRect = clampRectToBounds(rectPhysToCss(b.x, b.y, b.width, b.height), curMon);
        if (!cssRect || !pointInRect(cssRect, cursorPos.x, cursorPos.y)) return;
        // Ignore full-screen/near-window UIA containers that add no value over visual/window levels
        if (cssRect.w * cssRect.h >= curMon.w * curMon.h * 0.92) return;
        uiaCacheRect = cssRect;
        rebuildRegionStack(cursorPos.x, cursorPos.y, true);
      })
      .catch(() => {});
  };

  // Dwell-only UIA refinement: never saturate IPC while cursor is sweeping rapidly
  if (inspectDebounceTimer) window.clearTimeout(inspectDebounceTimer);
  if (movedDist >= 6 || now - lastInspectAt >= 300) {
    inspectDebounceTimer = window.setTimeout(runInspect, 140);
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
    if (!longOverlayShrunk && session) {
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
        ocrTextResult = null;
        ocrLines = [];
        ocrLoading = false;
        activeTool = "select";
        toolBtnMap.forEach((b) => b.classList.remove("active"));
        phase = "idle";
        updateOcrDrawer();
        void rebuildFilteredLayer().then(() => {
          scheduleFrame({ selection: true, canvas: true, badge: true, mag: true, toolbar: true });
        });
      } else {
        void closeOverlay();
      }
      return;
    }
    if (e.button !== 0 || phase === "long" || phase === "gif") return;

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
    ocrTextResult = null;
    ocrLines = [];
    updateOcrDrawer();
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
          rebuildSubToolbarContent();
        } else if (target.kind === "step") {
          const ob = annoDragOrigBounds;
          const nextR = Math.max(10, Math.min(40, Math.round(Math.hypot(lp.x - ob.cx, lp.y - ob.cy))));
          target.strokeWidth = nextR;
          activeStepSize = nextR;
          rebuildSubToolbarContent();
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
      if (selection && selection.w < 5 && selection.h < 5 && hoverSnapRect) {
        selection = { ...hoverSnapRect };
      }
      if (selection && selection.w >= 5 && selection.h >= 5) {
        phase = "selected";
        scheduleFrame({ selection: true, canvas: true, badge: true, mag: true, toolbar: true });
        if (session?.mode === "ocr") {
          void runOcrOnSelection();
          return;
        }
        if (session?.mode === "long") {
          void startLongCapture();
          return;
        }
        if (session?.mode === "gif") {
          void startGifRecord();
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
        void copySelectionBitmap();
      }
    }
  });

  window.addEventListener("contextmenu", (e) => e.preventDefault());

  // Wheel in idle mode -> cycle smart regions (long screenshot shrinks overlay to HUD bar so native scrolling works directly!)
  window.addEventListener(
    "wheel",
    (e) => {
      if (phase === "idle" && regionStack.length > 1) {
        e.preventDefault();
        stepRegionLevel(e.deltaY < 0 ? 1 : -1);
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
      stepRegionLevel(e.shiftKey ? -1 : 1);
      if (hoverSnapLabel) {
        showToast(`${hoverSnapLabel} (${regionLevelIdx + 1}/${regionStack.length})`);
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
        void notifyUser(lukit, "已复制取色值", str, settings.showNotification);
      });
    } else if (e.key === "Enter" && phase === "gif") {
      e.preventDefault();
      if (gifStatus === "ready") void beginGifRecording();
      else if (gifStatus === "recording") void finishGifRecord();
    } else if (e.key === "Enter" && phase === "long") {
      e.preventDefault();
      if (longStatus === "ready") void beginLongCapturing();
      else if (longStatus === "capturing") void finishLongCapture();
    } else if (e.key === "Enter" && selection && phase === "selected") {
      void copySelectionBitmap();
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c" && selection) {
      e.preventDefault();
      void copySelectionAsFile();
    } else if (e.ctrlKey && e.key.toLowerCase() === "c" && selection) {
      const selText = window.getSelection()?.toString().trim();
      if (selText) {
        e.preventDefault();
        void lukit.clipboard.write(selText).then(() => showToast("已复制划选文字"));
        return;
      }
      e.preventDefault();
      void copySelectionBitmap();
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "s" && selection) {
      e.preventDefault();
      void quickSaveSelection();
    } else if (e.ctrlKey && e.key.toLowerCase() === "s" && selection) {
      e.preventDefault();
      void saveSelectionAs();
    } else if (e.ctrlKey && e.key.toLowerCase() === "t" && selection) {
      e.preventDefault();
      void pinSelection();
    } else if (e.ctrlKey && e.key.toLowerCase() === "z") {
      e.preventDefault();
      void undo();
    } else if (e.ctrlKey && e.key.toLowerCase() === "y") {
      e.preventDefault();
      void redo();
    } else if (e.key.toLowerCase() === "o" && selection && phase === "selected") {
      void runOcrOnSelection();
    } else if (e.key.toLowerCase() === "l" && selection && phase === "selected") {
      void startLongCapture();
    } else if (e.key.toLowerCase() === "g" && selection && phase === "selected") {
      void startGifRecord();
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

function extractSessionFromParams(raw: unknown): CaptureSessionPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const candidate = (obj.captureSession ?? obj.session ?? obj) as Partial<CaptureSessionPayload>;
  if (
    typeof candidate.sessionId === "string" &&
    typeof candidate.frameUrl === "string" &&
    typeof candidate.width === "number" &&
    typeof candidate.height === "number"
  ) {
    return candidate as CaptureSessionPayload;
  }
  return null;
}

function getWindowContextParams(): unknown {
  return lukit.getWindowContext().params;
}

async function captureSelfSession(
  mode: CaptureSessionPayload["mode"] = "capture"
): Promise<CaptureSessionPayload> {
  const [displaysRes, capture] = await Promise.all([
    lukit.screen.listDisplays(),
    lukit.screen.capture({
      target: "virtual",
      format: "raw_rgba",
      encoding: "frame",
      hideWindow: false,
      restoreWindow: false,
    }),
  ]);
  if (!capture.frameId || !capture.frameUrl) {
    throw new Error("宿主未返回零拷贝截屏帧");
  }
  const vb = displaysRes.virtualBounds;
  const displays: DisplayBounds[] = (displaysRes.displays ?? []).map((d) => ({
    id: d.id,
    x: d.bounds.x,
    y: d.bounds.y,
    width: d.bounds.width,
    height: d.bounds.height,
    scaleFactor: d.scaleFactor || 1,
    isPrimary: Boolean(d.isPrimary),
  }));
  const primary = displays.find((d) => d.isPrimary) ?? displays[0];
  return {
    sessionId: `self-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    frameId: capture.frameId,
    frameUrl: capture.frameUrl,
    width: capture.width,
    height: capture.height,
    virtualX: vb?.x ?? 0,
    virtualY: vb?.y ?? 0,
    scaleFactor: primary?.scaleFactor ?? window.devicePixelRatio ?? 1,
    displays,
    windows: [],
    mode,
    createdAt: Date.now(),
  };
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
  await lukit.window.setIgnoreCursorEvents(false, getSelfLabel()).catch(() => {});

  let nextSession: CaptureSessionPayload | null = fastSession;

  try {
    if (nextSession) {
      // 主题与设置并行同步，不阻塞首帧拉取
      const [, loadedSettings] = await Promise.all([
        syncTheme(lukit),
        settings ? Promise.resolve(settings) : loadSettings(lukit),
      ]);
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
      // 2. 兼容旧版宿主或快捷键直开 overlay：先尝试读取新鲜的缓存会话，若无则直接原地截屏（绝不自动退出！）
      const [, loadedSettings, blob] = await Promise.all([
        syncTheme(lukit),
        settings ? Promise.resolve(settings) : loadSettings(lukit),
        lukit.storage.readBlob("active-capture-session").catch(() => ({ exists: false, base64: "" })),
      ]);
      if (seq !== sessionLoadSeq) return;
      settings = loadedSettings;
      colorFmt = settings.colorFormat;

      const hashRaw = window.location.hash.startsWith("#")
        ? window.location.hash.slice(1)
        : window.location.hash;
      const hashModeRaw = new URLSearchParams(hashRaw).get("mode");
      const hashMode: CaptureSessionPayload["mode"] | null =
        hashModeRaw === "ocr" ||
        hashModeRaw === "long" ||
        hashModeRaw === "gif" ||
        hashModeRaw === "capture"
          ? hashModeRaw
          : null;

      // 快捷键直开 overlay（带 #mode=...）时直接原地抓最新全屏帧，不复用旧缓存；仅普通无参回退时尝试读取新鲜缓存
      if (!hashMode && blob.exists && blob.base64) {
        try {
          const decoded = new TextDecoder().decode(
            Uint8Array.from(atob(blob.base64), (c) => c.charCodeAt(0))
          );
          const parsed = JSON.parse(decoded) as CaptureSessionPayload;
          if (
            parsed &&
            typeof parsed.sessionId === "string" &&
            typeof parsed.frameUrl === "string" &&
            Date.now() - (parsed.createdAt || 0) < 15000
          ) {
            nextSession = parsed;
          }
        } catch {
          nextSession = null;
        }
      }

      if (!nextSession) {
        // 快捷键直开 overlay 场景：自身 excludeFromCapture=true，可直接原地抓取全虚拟桌面帧（零闪现宿主搜索框）
        nextSession = await captureSelfSession(hashMode ?? "capture");
        if (seq !== sessionLoadSeq) {
          void lukit.screen.releaseFrame({ frameId: nextSession.frameId }).catch(() => {});
          return;
        }
      }

      if (nextSession.sessionId === lastLoadedSessionId && rawRgba !== null) {
        bgCanvas.style.visibility = "visible";
        return;
      }
      inFlightSessionId = nextSession.sessionId;
    }

    // Cleanly reset prior interactive state & release any previous frame before painting new session
    const prevFrameId = session?.frameId;
    resetInteractiveState();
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
    if (typeof createImageBitmap === "function") {
      try {
        const bmp = await createImageBitmap(origImageData);
        if (seq !== sessionLoadSeq) {
          bmp.close();
          return;
        }
        bgCtx.clearRect(0, 0, bgCanvas.width, bgCanvas.height);
        bgCtx.drawImage(bmp, 0, 0);
        bmp.close();
      } catch {
        bgCtx.putImageData(origImageData, 0, 0);
      }
    } else {
      bgCtx.putImageData(origImageData, 0, 0);
    }

    if (screenCanvas.width !== session.width || screenCanvas.height !== session.height) {
      screenCanvas.width = session.width;
      screenCanvas.height = session.height;
    }

    // Reveal painted desktop frame atomically with UI
    bgCanvas.style.visibility = "visible";
    scrimFullEl.classList.remove("hidden");

    // Build per-monitor CSS bounds for multi-monitor clamping
    refreshMonitorRectsCss();

    windowsList = session.windows ?? [];

    // Render first frame immediately without waiting for listWindows() or getCursor()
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

  // Non-blocking background task 1: query initial cursor & snap
  lukit.screen
    .getCursor()
    .then((cur) => {
      if (seq !== sessionLoadSeq || !cur.cursor) return;
      const cssPt = rectPhysToCss(cur.cursor.x, cur.cursor.y, 1, 1);
      cursorPos = { x: cssPt.x, y: cssPt.y };
      if (phase === "idle") {
        updateSmartSnap(cursorPos.x, cursorPos.y);
      }
      scheduleFrame({ selection: true, badge: true, mag: true });
    })
    .catch(() => {});

  // Non-blocking background task 2: fetch full-screen UIA Tree Snapshot (with automatic listWindows fallback)
  if (settings.smartSnapWindows) {
    const snapBounds = {
      x: session.virtualX,
      y: session.virtualY,
      width: session.width,
      height: session.height,
    };
    const fallbackListWindows = () => {
      if (windowsList.length > 0) return;
      lukit.screen
        .listWindows({ includeMinimized: false })
        .then((res) => {
          if (seq !== sessionLoadSeq) return;
          windowsList = (res.windows ?? []).filter((w) => {
            const titleLower = (w.title || "").trim().toLowerCase();
            const procLower = (w.processName || "").trim().toLowerCase();
            if (IGNORED_WINDOW_TITLES.has(titleLower)) return false;
            if (IGNORED_PROCESS_NAMES.has(procLower)) return false;
            return w.bounds.width >= 24 && w.bounds.height >= 24;
          });
          if (phase === "idle") {
            lastVisualQueryPos = { x: -9999, y: -9999 };
            updateSmartSnap(cursorPos.x, cursorPos.y);
          }
        })
        .catch(() => {});
    };

    if (typeof lukit.screen.getUiTreeSnapshot === "function") {
      lukit.screen
        .getUiTreeSnapshot({
          bounds: snapBounds,
          maxWindows: 10,
          maxDepth: 10,
          maxNodes: 1800,
          timeoutMs: 140,
          includeNames: false,
          includeOffscreen: false,
          minSize: 8,
          includeTaskbar: true,
        })
        .then((snap) => {
          if (seq !== sessionLoadSeq) return;
          const idx = new UiTreeSpatialIndex(snap, IGNORED_WINDOW_TITLES, IGNORED_PROCESS_NAMES);
          uiTreeIndex = idx;
          if (idx.windows.length > 0) {
            windowsList = idx.windows;
          } else {
            fallbackListWindows();
          }
          if (phase === "idle") {
            lastVisualQueryPos = { x: -9999, y: -9999 };
            updateSmartSnap(cursorPos.x, cursorPos.y);
          }
        })
        .catch(() => {
          if (seq === sessionLoadSeq) fallbackListWindows();
        });
    } else {
      fallbackListWindows();
    }
  }

  // Non-blocking background task 3: build Rust WASM visual/text region index in dedicated Web Worker (0ms UI block!)
  const initW = session.width;
  const initH = session.height;
  const rgbaRef = rawRgba;
  window.requestAnimationFrame(() => {
    if (seq !== sessionLoadSeq || !rgbaRef) return;
    void wasmRegionInitAsync(rgbaRef, initW, initH)
      .then((ok) => {
        if (seq !== sessionLoadSeq) return;
        wasmRegionReady = ok;
        if (ok && phase === "idle") {
          lastVisualQueryPos = { x: -9999, y: -9999 };
          updateSmartSnap(cursorPos.x, cursorPos.y);
        }
      })
      .catch(() => {});
  });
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
      if (phase !== "long") {
        void lukit.window.setIgnoreCursorEvents(false, getSelfLabel()).catch(() => {});
      }
      const ctxSession = extractSessionFromParams(getWindowContextParams());
      if (ctxSession) {
        void activateSession(ctxSession);
        return;
      }
      // 若已有有效会话在加载或展示中，忽略冗余 shown 事件；否则短暂等待 60ms 让 postMessage/onEnter 到达后再兜底自采
      if (inFlightSessionId !== null || (session !== null && rawRgba !== null)) {
        return;
      }
      if (shownFallbackTimer !== null) window.clearTimeout(shownFallbackTimer);
      shownFallbackTimer = window.setTimeout(() => {
        shownFallbackTimer = null;
        if (inFlightSessionId === null && (session === null || rawRgba === null)) {
          void activateSession();
        }
      }, 60);
    } else if (ev.state === "hidden") {
      if (shownFallbackTimer !== null) {
        window.clearTimeout(shownFallbackTimer);
        shownFallbackTimer = null;
      }
      // 长截图收缩窗口期间忽略非主动隐藏事件，避免误清拼接状态
      if (phase !== "long") {
        void releaseSessionResources();
      }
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
    shownFallbackTimer = window.setTimeout(() => {
      shownFallbackTimer = null;
      if (inFlightSessionId === null && (session === null || rawRgba === null)) {
        void activateSession();
      }
    }, 60);
  }
}

bootOverlayOnce();
