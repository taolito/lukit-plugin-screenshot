import { ICONS } from "../icons";
import { COLORS, type Annotation, type OverlayPhase, type Rect, type ToolKind } from "./types";

export interface OverlayToolStyleState {
  activeTool: ToolKind;
  activeColor: string;
  activeStroke: number;
  activeFontSize: number;
  activeStepSize: number;
  activeMosaicSize: number;
}

export interface OverlayToolbarDeps {
  getPhase: () => OverlayPhase;
  getSelection: () => Rect | null;
  getHoverSnapRect: () => Rect | null;
  getHoverSnapLabel: () => string;
  getRegionStackLength: () => number;
  getRegionLevelIdx: () => number;
  getCursorPos: () => { x: number; y: number };
  getStyleState: () => OverlayToolStyleState;
  getSelectedAnnotation: () => Annotation | null;
  getUndoCount: () => number;
  getRedoCount: () => number;
  rectCssToPhys: (r: Rect) => Rect;
  getMonitorForPoint: (x: number, y: number) => Rect;
  getMonitorForRect: (r: Rect) => Rect;
  getMonitorUiScaleAt: (x: number, y: number) => number;
  getMonitorUiScaleForRect: (r: Rect) => number;
  onSelectTool: (tool: ToolKind) => void;
  onChangeSize: (kind: ToolKind, val: number, selAnno: Annotation | null) => void;
  onChangeColor: (color: string) => void;
  onRecordUndoSnapshot: () => void;
  onDeleteSelectedAnnotation: () => Promise<void>;
  onUndo: () => Promise<void>;
  onRedo: () => Promise<void>;
  onPin: () => Promise<void>;
  onOcr: () => Promise<void>;
  onLongCapture: () => Promise<void>;
  onGifRecord: () => Promise<void>;
  onCopyAsFile: () => Promise<void>;
  onSaveAs: () => Promise<void>;
  onCancel: () => Promise<void>;
  onCopyBitmap: () => Promise<void>;
}

export interface OverlayToolbarController {
  mount: (parent: HTMLElement) => void;
  bindTooltip: (el: HTMLElement, text: string) => void;
  hideTooltip: () => void;
  showToast: (msg: string, ms?: number) => void;
  getToolSizeSpec: (kind: ToolKind) => { label: string; min: number; max: number; value: number };
  syncSubToolbarSizeValue: (val: number) => void;
  rebuildSubToolbar: () => void;
  syncActiveToolHighlight: (tool: ToolKind) => void;
  updateUndoRedoButtons: () => void;
  updateSizeBadge: () => void;
  updateVisibilityAndPosition: () => void;
  hideAll: () => void;
}

export function createOverlayToolbarController(
  deps: OverlayToolbarDeps
): OverlayToolbarController {
  let tooltipEl: HTMLDivElement | null = null;
  let sizeBadgeEl: HTMLDivElement | null = null;
  let toolbarEl: HTMLDivElement | null = null;
  let subToolbarEl: HTMLDivElement | null = null;
  let toastEl: HTMLDivElement | null = null;
  let toastTimer: number | null = null;

  const toolBtnMap = new Map<ToolKind, HTMLButtonElement>();
  let undoBtnEl: HTMLButtonElement | null = null;
  let redoBtnEl: HTMLButtonElement | null = null;
  let subSizeSliderEl: HTMLInputElement | null = null;
  let subSizeNumEl: HTMLInputElement | null = null;

  // Cached UI dimensions & last written styles (avoid forced layout reflow and redundant style mutations at 60Hz)
  let cachedBarW = 0;
  let cachedBarH = 36;
  let cachedSubW = 0;
  let cachedSubH = 34;
  let cachedBadgeW = 104;
  let cachedBadgeH = 22;
  let lastBarMaxW = "";
  let lastBarTransform = "";
  let lastSubTransform = "";
  let lastBadgeTransform = "";
  let lastUndoDisabled: boolean | null = null;
  let lastRedoDisabled: boolean | null = null;

  function estimateBadgeWidth(text: string): number {
    let px = 18;
    for (let i = 0; i < text.length; i++) {
      px += text.charCodeAt(i) > 0x2e80 ? 12 : 7;
    }
    return Math.max(88, Math.ceil(px));
  }

  function showTooltipFor(target: HTMLElement, text: string): void {
    if (!tooltipEl || !text) return;
    tooltipEl.textContent = text;
    tooltipEl.classList.remove("hidden");
    const rect = target.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const mon = deps.getMonitorForPoint(cx, cy);
    const s = deps.getMonitorUiScaleAt(cx, cy);
    const tw = (tooltipEl.offsetWidth || 80) * s;
    const th = (tooltipEl.offsetHeight || 22) * s;
    const gap = 6 * s;
    const left = Math.max(mon.x + gap, Math.min(mon.x + mon.w - tw - gap, cx - tw / 2));
    const above = rect.top - th - gap;
    const top = above >= mon.y + gap ? above : Math.min(mon.y + mon.h - th - gap, rect.bottom + gap);
    tooltipEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0) scale(${s})`;
  }

  function hideTooltip(): void {
    tooltipEl?.classList.add("hidden");
  }

  function bindTooltip(el: HTMLElement, text: string): void {
    el.dataset.tip = text;
    el.addEventListener("mouseenter", () => showTooltipFor(el, el.dataset.tip || ""));
    el.addEventListener("mouseleave", hideTooltip);
    el.addEventListener("mousedown", hideTooltip);
  }

  function showToast(msg: string, ms = 1600): void {
    if (!toastEl) return;
    toastEl.textContent = msg;
    const selection = deps.getSelection();
    const cursorPos = deps.getCursorPos();
    const mon = selection
      ? deps.getMonitorForRect(selection)
      : deps.getMonitorForPoint(cursorPos.x, cursorPos.y);
    const toastScale = deps.getMonitorUiScaleAt(mon.x + mon.w / 2, mon.y + 24);
    toastEl.style.setProperty("--ui-scale", String(toastScale));
    toastEl.style.left = `${Math.round(mon.x + mon.w / 2)}px`;
    toastEl.style.top = `${Math.round(mon.y + 24 * toastScale)}px`;
    toastEl.classList.add("visible");
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      toastTimer = null;
      toastEl?.classList.remove("visible");
    }, ms);
  }

  function getToolSizeSpec(kind: ToolKind): { label: string; min: number; max: number; value: number } {
    const st = deps.getStyleState();
    if (kind === "text") return { label: "字号", min: 10, max: 96, value: st.activeFontSize };
    if (kind === "step") return { label: "大小", min: 10, max: 40, value: st.activeStepSize };
    if (kind === "mosaic" || kind === "blur") {
      return { label: "强度", min: 4, max: 48, value: st.activeMosaicSize };
    }
    return { label: "粗细", min: 1, max: 32, value: st.activeStroke };
  }

  function syncSubToolbarSizeValue(val: number): void {
    const s = String(val);
    if (subSizeSliderEl && subSizeSliderEl.value !== s) subSizeSliderEl.value = s;
    if (subSizeNumEl && subSizeNumEl.value !== s) subSizeNumEl.value = s;
  }

  function rebuildSubToolbar(): void {
    if (!subToolbarEl) return;
    cachedSubW = 0;
    subSizeSliderEl = null;
    subSizeNumEl = null;
    subToolbarEl.innerHTML = "";
    const st = deps.getStyleState();
    const selAnno = deps.getSelectedAnnotation();
    const effectiveKind: ToolKind = selAnno ? selAnno.kind : st.activeTool;
    if (effectiveKind === "select") return;

    const spec = getToolSizeSpec(effectiveKind);
    const curVal = selAnno
      ? selAnno.kind === "text"
        ? selAnno.fontSize ?? st.activeFontSize
        : selAnno.strokeWidth
      : spec.value;
    const curColor = selAnno ? selAnno.color : st.activeColor;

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
      const sa = deps.getSelectedAnnotation();
      if (sa && !sliderSnapRecorded) {
        deps.onRecordUndoSnapshot();
        sliderSnapRecorded = true;
      }
      const v = Number(slider.value);
      num.value = String(v);
      deps.onChangeSize(effectiveKind, v, sa);
    });

    let numSnapRecorded = false;
    num.addEventListener("focus", () => {
      numSnapRecorded = false;
    });
    num.addEventListener("input", (e) => {
      e.stopPropagation();
      const v = Number(num.value);
      if (!Number.isFinite(v) || v < spec.min) return;
      const sa = deps.getSelectedAnnotation();
      if (sa && !numSnapRecorded) {
        deps.onRecordUndoSnapshot();
        numSnapRecorded = true;
      }
      const clamped = Math.min(spec.max, Math.round(v));
      slider.value = String(clamped);
      deps.onChangeSize(effectiveKind, clamped, sa);
    });
    num.addEventListener("change", () => {
      const sa = deps.getSelectedAnnotation();
      if (sa && !numSnapRecorded) {
        deps.onRecordUndoSnapshot();
        numSnapRecorded = true;
      }
      const v = Math.max(spec.min, Math.min(spec.max, Math.round(Number(num.value) || spec.value)));
      num.value = String(v);
      slider.value = String(v);
      deps.onChangeSize(effectiveKind, v, sa);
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
          deps.onChangeColor(c);
          rebuildSubToolbar();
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
        void deps.onDeleteSelectedAnnotation();
      });
      subToolbarEl.appendChild(delBtn);
    }
  }

  function mount(parent: HTMLElement): void {
    tooltipEl = document.createElement("div");
    tooltipEl.className = "overlay-tooltip hidden";
    parent.appendChild(tooltipEl);

    sizeBadgeEl = document.createElement("div");
    sizeBadgeEl.className = "overlay-size-badge hidden";
    parent.appendChild(sizeBadgeEl);

    toolbarEl = document.createElement("div");
    toolbarEl.className = "floating-toolbar hidden";
    toolBtnMap.clear();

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
        const cur = deps.getStyleState().activeTool;
        deps.onSelectTool(cur === t.id ? "select" : t.id);
      });
      toolBtnMap.set(t.id, btn);
      toolbarEl.appendChild(btn);
    }

    const addSep = () => {
      const s = document.createElement("div");
      s.className = "tool-sep";
      toolbarEl!.appendChild(s);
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
      toolbarEl!.appendChild(b);
      return b;
    };

    addSep();
    undoBtnEl = addAct(ICONS.undo, "撤销 (Ctrl+Z)", "", () => void deps.onUndo());
    redoBtnEl = addAct(ICONS.redo, "重做 (Ctrl+Y)", "", () => void deps.onRedo());

    addSep();
    addAct(ICONS.pin, "置顶贴图 (Ctrl+T)", "", () => void deps.onPin());
    addAct(ICONS.ocr, "离线文字识别 OCR (O)", "", () => void deps.onOcr());
    addAct(ICONS.long, "滚动长截图 (L)", "", () => void deps.onLongCapture());
    addAct(ICONS.gif, "录制 (G)", "", () => void deps.onGifRecord());

    addSep();
    addAct(ICONS.copyFile, "复制为文件 (Ctrl+Shift+C)", "", () => void deps.onCopyAsFile());
    addAct(ICONS.save, "另存为 (Ctrl+S)", "", () => void deps.onSaveAs());
    addAct(ICONS.cancel, "取消 (Esc)", "danger", () => void deps.onCancel());
    addAct(ICONS.confirm, "复制位图并完成 (Enter)", "confirm", () => void deps.onCopyBitmap());

    parent.appendChild(toolbarEl);

    subToolbarEl = document.createElement("div");
    subToolbarEl.className = "sub-toolbar hidden";
    rebuildSubToolbar();
    parent.appendChild(subToolbarEl);

    toastEl = document.createElement("div");
    toastEl.className = "overlay-toast";
    parent.appendChild(toastEl);
  }

  function syncActiveToolHighlight(tool: ToolKind): void {
    toolBtnMap.forEach((btn, id) => {
      btn.classList.toggle("active", id === tool);
    });
  }

  function updateUndoRedoButtons(): void {
    const undoDis = deps.getUndoCount() === 0;
    const redoDis = deps.getRedoCount() === 0;
    if (undoBtnEl && lastUndoDisabled !== undoDis) {
      lastUndoDisabled = undoDis;
      undoBtnEl.disabled = undoDis;
    }
    if (redoBtnEl && lastRedoDisabled !== redoDis) {
      lastRedoDisabled = redoDis;
      redoBtnEl.disabled = redoDis;
    }
  }

  function updateSizeBadge(): void {
    if (!sizeBadgeEl) return;
    const selection = deps.getSelection();
    const rect = selection ?? deps.getHoverSnapRect();
    if (!rect || rect.w <= 2 || rect.h <= 2) {
      sizeBadgeEl.classList.add("hidden");
      lastBadgeTransform = "";
      return;
    }
    const pr = deps.rectCssToPhys(rect);
    const mon = deps.getMonitorForRect(rect);
    const label = deps.getHoverSnapLabel();
    const stackLen = deps.getRegionStackLength();
    const levelInfo =
      !selection && label
        ? stackLen > 1
          ? `${label} ${deps.getRegionLevelIdx() + 1}/${stackLen}`
          : label
        : "";
    const nextText = levelInfo ? `${pr.w} × ${pr.h} · ${levelInfo}` : `${pr.w} × ${pr.h}`;
    const wasHidden = sizeBadgeEl.classList.contains("hidden");
    if (sizeBadgeEl.textContent !== nextText) {
      sizeBadgeEl.textContent = nextText;
      if (!wasHidden) cachedBadgeW = estimateBadgeWidth(nextText);
    }
    if (wasHidden) {
      sizeBadgeEl.classList.remove("hidden");
      cachedBadgeW = sizeBadgeEl.offsetWidth || estimateBadgeWidth(nextText);
      cachedBadgeH = sizeBadgeEl.offsetHeight || 22;
    }
    const s = deps.getMonitorUiScaleForRect(rect);
    const bw = cachedBadgeW * s;
    const bh = cachedBadgeH * s;
    const pad = 8 * s;
    const gap = 6 * s;
    const left = Math.max(mon.x + pad, Math.min(mon.x + mon.w - bw - pad, rect.x));
    const top = rect.y - bh - gap >= mon.y + gap ? rect.y - bh - gap : rect.y + gap;
    sizeBadgeEl.classList.toggle("is-anim", !selection && !wasHidden);
    const nextTransform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0px) scale(${s})`;
    if (nextTransform !== lastBadgeTransform) {
      lastBadgeTransform = nextTransform;
      sizeBadgeEl.style.transform = nextTransform;
    }
  }

  function updateVisibilityAndPosition(): void {
    if (!toolbarEl || !subToolbarEl) return;
    const selection = deps.getSelection();
    const phase = deps.getPhase();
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
      lastBarTransform = "";
      lastSubTransform = "";
      return;
    }

    const wasBarHidden = toolbarEl.classList.contains("hidden");
    toolbarEl.classList.remove("hidden");
    updateUndoRedoButtons();

    const mon = deps.getMonitorForRect(selection);
    const s = deps.getMonitorUiScaleForRect(selection);
    const margin = 8 * s;
    const maxAllowedUnscaledW = Math.max(240, (mon.w - margin * 2) / s);
    const nextMaxW = `${Math.floor(maxAllowedUnscaledW)}px`;
    if (nextMaxW !== lastBarMaxW) {
      lastBarMaxW = nextMaxW;
      toolbarEl.style.maxWidth = nextMaxW;
    }

    if (wasBarHidden || cachedBarW === 0) {
      cachedBarW = toolbarEl.offsetWidth || 500;
      cachedBarH = toolbarEl.offsetHeight || 36;
    }
    const barW = Math.min(cachedBarW, maxAllowedUnscaledW) * s;
    const barH = cachedBarH * s;
    const gap = 8 * s;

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
      barTop = Math.min(mon.y + mon.h - barH - margin, selection.y + selection.h - barH - 10 * s);
    }

    const nextBarTransform = `translate3d(${Math.round(barLeft)}px, ${Math.round(barTop)}px, 0) scale(${s})`;
    if (nextBarTransform !== lastBarTransform) {
      lastBarTransform = nextBarTransform;
      toolbarEl.style.transform = nextBarTransform;
    }

    const st = deps.getStyleState();
    const hasSelectedAnno = deps.getSelectedAnnotation() !== null;
    if (st.activeTool !== "select" || hasSelectedAnno) {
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
        belowSub + subH <= mon.y + mon.h - margin ? belowSub : Math.max(mon.y + margin, aboveSub);
      const nextSubTransform = `translate3d(${Math.round(subLeft)}px, ${Math.round(subTop)}px, 0) scale(${s})`;
      if (nextSubTransform !== lastSubTransform) {
        lastSubTransform = nextSubTransform;
        subToolbarEl.style.transform = nextSubTransform;
      }
    } else {
      subToolbarEl.classList.add("hidden");
      lastSubTransform = "";
    }
  }

  function hideAll(): void {
    toolBtnMap.forEach((b) => b.classList.remove("active"));
    if (sizeBadgeEl) {
      sizeBadgeEl.classList.remove("is-anim");
      sizeBadgeEl.classList.add("hidden");
    }
    toolbarEl?.classList.add("hidden");
    subToolbarEl?.classList.add("hidden");
    lastBarTransform = "";
    lastSubTransform = "";
    lastBadgeTransform = "";
    hideTooltip();
    updateUndoRedoButtons();
  }

  return {
    mount,
    bindTooltip,
    hideTooltip,
    showToast,
    getToolSizeSpec,
    syncSubToolbarSizeValue,
    rebuildSubToolbar,
    syncActiveToolHighlight,
    updateUndoRedoButtons,
    updateSizeBadge,
    updateVisibilityAndPosition,
    hideAll,
  };
}
