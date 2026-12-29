import type { CaptureSessionPayload } from "../sdk";
import { drawAnnotation, drawAnnotationSelection } from "./annotations";
import { normalizeRect } from "./geometry";
import type { Annotation, Rect } from "./types";

export interface SelectionFrameDeps {
  getSession: () => CaptureSessionPayload | null;
  getSelection: () => Rect | null;
  getHoverSnapRect: () => Rect | null;
  getBgCanvas: () => HTMLCanvasElement;
  getBgCtx: () => CanvasRenderingContext2D;
  getScreenCanvas: () => HTMLCanvasElement;
  getScreenCtx: () => CanvasRenderingContext2D;
  getAnnotations: () => Annotation[];
  getDraftAnnotation: () => Annotation | null;
  getSelectedAnnotation: () => Annotation | null;
  isAnnotationInteractive: (a: Annotation) => boolean;
  scaleX: () => number;
  scaleY: () => number;
  rectCssToPhys: (r: Rect) => Rect;
  getMonitorUiScaleForRect: (r: Rect) => number;
  syncOcrLayerToSelection: (selection: Rect | null) => void;
}

export interface SelectionFrameController {
  mount: (parent: HTMLElement) => void;
  updateFrameDOM: () => void;
  showFullScrim: () => void;
  renderAnnotations: () => void;
  resetVisuals: () => void;
  clearBackbuffers: () => void;
}

export function createSelectionFrameController(
  deps: SelectionFrameDeps
): SelectionFrameController {
  let scrimFullEl: HTMLDivElement | null = null;
  let scrimTopEl: HTMLDivElement | null = null;
  let scrimBottomEl: HTMLDivElement | null = null;
  let scrimLeftEl: HTMLDivElement | null = null;
  let scrimRightEl: HTMLDivElement | null = null;
  let selectionFrameEl: HTMLDivElement | null = null;
  let selectionHandlesEl: HTMLDivElement[] = [];

  let selectionFrameWasHidden = true;
  let lastFrameKey = "";
  let lastHandlesVisible: boolean | null = null;
  let lastAnnoDirtyRect: Rect | null = null;
  let annoCanvasHasPixels = false;

  function setScrimEdgesVisible(visible: boolean): void {
    if (!scrimTopEl || !scrimBottomEl || !scrimLeftEl || !scrimRightEl) return;
    scrimTopEl.classList.toggle("hidden", !visible);
    scrimBottomEl.classList.toggle("hidden", !visible);
    scrimLeftEl.classList.toggle("hidden", !visible);
    scrimRightEl.classList.toggle("hidden", !visible);
  }

  function setSelectionAnimEnabled(enabled: boolean): void {
    selectionFrameEl?.classList.toggle("is-anim", enabled);
    if (scrimTopEl && scrimBottomEl && scrimLeftEl && scrimRightEl) {
      scrimTopEl.classList.toggle("is-anim", enabled);
      scrimBottomEl.classList.toggle("is-anim", enabled);
      scrimLeftEl.classList.toggle("is-anim", enabled);
      scrimRightEl.classList.toggle("is-anim", enabled);
    }
  }

  function mount(parent: HTMLElement): void {
    scrimFullEl = document.createElement("div");
    scrimFullEl.className = "selection-scrim-full";
    parent.appendChild(scrimFullEl);

    const makeScrimEdge = () => {
      const el = document.createElement("div");
      el.className = "selection-scrim-edge hidden";
      parent.appendChild(el);
      return el;
    };
    scrimTopEl = makeScrimEdge();
    scrimBottomEl = makeScrimEdge();
    scrimLeftEl = makeScrimEdge();
    scrimRightEl = makeScrimEdge();

    selectionFrameEl = document.createElement("div");
    selectionFrameEl.className = "selection-frame hidden";
    selectionHandlesEl = [];
    const handlePositions: Array<[string, string]> = [
      ["0%", "0%"],
      ["50%", "0%"],
      ["100%", "0%"],
      ["100%", "50%"],
      ["100%", "100%"],
      ["50%", "100%"],
      ["0%", "100%"],
      ["0%", "50%"],
    ];
    for (const [lx, ly] of handlePositions) {
      const hEl = document.createElement("div");
      hEl.className = "selection-handle hidden";
      hEl.style.left = lx;
      hEl.style.top = ly;
      selectionFrameEl.appendChild(hEl);
      selectionHandlesEl.push(hEl);
    }
    parent.appendChild(selectionFrameEl);
  }

  function showFullScrim(): void {
    scrimFullEl?.classList.remove("hidden");
  }

  function updateFrameDOM(): void {
    if (!selectionFrameEl || !scrimFullEl || !scrimTopEl || !scrimBottomEl || !scrimLeftEl || !scrimRightEl) {
      return;
    }

    const bgCanvas = deps.getBgCanvas();
    if (bgCanvas.style.visibility !== "visible") {
      bgCanvas.style.visibility = "visible";
    }

    const selection = deps.getSelection();
    const activeRect = selection ?? deps.getHoverSnapRect();
    if (activeRect && activeRect.w > 1 && activeRect.h > 1) {
      const rx = Math.round(activeRect.x);
      const ry = Math.round(activeRect.y);
      const rw = Math.max(1, Math.round(activeRect.w));
      const rh = Math.max(1, Math.round(activeRect.h));
      const uiScale = deps.getMonitorUiScaleForRect(activeRect);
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
        selectionFrameEl.classList.remove("hidden");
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

      deps.syncOcrLayerToSelection(selection);
    } else {
      if (!selectionFrameWasHidden) {
        setSelectionAnimEnabled(false);
        selectionFrameEl.classList.add("hidden");
        selectionFrameWasHidden = true;
        lastFrameKey = "";
      }
      setScrimEdgesVisible(false);
      scrimFullEl.classList.remove("hidden");
      deps.syncOcrLayerToSelection(null);
    }
  }

  function ensureAnnotationCanvasSized(): void {
    const session = deps.getSession();
    const screenCanvas = deps.getScreenCanvas();
    if (!session || !screenCanvas) return;
    if (screenCanvas.width !== session.width || screenCanvas.height !== session.height) {
      screenCanvas.width = session.width;
      screenCanvas.height = session.height;
      lastAnnoDirtyRect = null;
    }
  }

  function clearAnnotationDirtyRect(): void {
    if (!annoCanvasHasPixels) return;
    const screenCanvas = deps.getScreenCanvas();
    const screenCtx = deps.getScreenCtx();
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

  function renderAnnotations(): void {
    const annotations = deps.getAnnotations();
    const draftAnno = deps.getDraftAnnotation();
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
    const screenCtx = deps.getScreenCtx();
    const sx = deps.scaleX();
    const sy = deps.scaleY();
    clearAnnotationDirtyRect();
    annoCanvasHasPixels = true;

    const selection = deps.getSelection();
    if (selection && selection.w > 1 && selection.h > 1) {
      const pr = deps.rectCssToPhys(selection);
      lastAnnoDirtyRect = pr;
      screenCtx.save();
      screenCtx.beginPath();
      screenCtx.rect(pr.x, pr.y, pr.w, pr.h);
      screenCtx.clip();
      for (const a of annotations) {
        drawAnnotation(screenCtx, a, sx, sy);
      }
      const selAnno = deps.getSelectedAnnotation();
      if (selAnno && deps.isAnnotationInteractive(selAnno)) {
        drawAnnotationSelection(screenCtx, selAnno, sx, sy);
      }
      if (draftAnno) {
        if (draftAnno.kind === "mosaic" || draftAnno.kind === "blur") {
          const dr = deps.rectCssToPhys(normalizeRect(draftAnno.x1, draftAnno.y1, draftAnno.x2, draftAnno.y2));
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

  function resetVisuals(): void {
    const screenCanvas = deps.getScreenCanvas();
    const screenCtx = deps.getScreenCtx();
    if (screenCtx && screenCanvas) {
      screenCtx.clearRect(0, 0, screenCanvas.width, screenCanvas.height);
      annoCanvasHasPixels = false;
      screenCanvas.style.visibility = "visible";
      screenCanvas.style.cursor = "crosshair";
    }
    setSelectionAnimEnabled(false);
    selectionFrameEl?.classList.add("hidden");
    selectionFrameWasHidden = true;
    lastFrameKey = "";
    lastHandlesVisible = null;
    lastAnnoDirtyRect = null;
    setScrimEdgesVisible(false);
    scrimFullEl?.classList.add("hidden");
  }

  function clearBackbuffers(): void {
    // 保持 bgCanvas 物理尺寸复用 GPU 后备存储，仅清空透明并隐藏，避免重开时重分配 2K/4K 纹理及旧帧闪现
    const bgCanvas = deps.getBgCanvas();
    const bgCtx = deps.getBgCtx();
    if (bgCanvas) {
      if (bgCtx && bgCanvas.width > 0 && bgCanvas.height > 0) {
        bgCtx.clearRect(0, 0, bgCanvas.width, bgCanvas.height);
      }
      bgCanvas.style.visibility = "hidden";
    }
    const screenCanvas = deps.getScreenCanvas();
    if (screenCanvas) {
      if (screenCanvas.width > 1 || screenCanvas.height > 1) {
        screenCanvas.width = 1;
        screenCanvas.height = 1;
      }
      lastAnnoDirtyRect = null;
      annoCanvasHasPixels = false;
    }
  }

  return {
    mount,
    updateFrameDOM,
    showFullScrim,
    renderAnnotations,
    resetVisuals,
    clearBackbuffers,
  };
}
