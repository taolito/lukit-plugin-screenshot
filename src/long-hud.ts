import {
  getLukit,
  getSelfLabel as getWindowSelfLabel,
  loadSettings,
  syncTheme,
  type PluginSettings,
} from "./sdk";
import { loadWasmCore } from "./wasm-bridge";
import { createBorderFrameController, type BorderFrameController } from "./live-hud/frame-window";
import type { AbsRect, DisplayBox } from "./live-hud/geometry";
import {
  createLongCaptureController,
  type LongCaptureController,
} from "./live-hud/long-capture";
import { createRecorderController, type RecorderController } from "./live-hud/recorder";

const lukit = getLukit({ bindEscapeKey: false });

function getSelfLabel(): string | undefined {
  return getWindowSelfLabel(lukit);
}

function parseLaunchParams(): {
  mode: "long" | "gif";
  absRect: AbsRect;
  sf: number;
} | null {
  const raw = window.location.hash.startsWith("#")
    ? window.location.hash.slice(1)
    : window.location.hash;
  const sp = new URLSearchParams(raw);
  const mode = sp.get("mode") === "gif" ? "gif" : "long";
  const x = Number(sp.get("x"));
  const y = Number(sp.get("y"));
  const w = Number(sp.get("w"));
  const h = Number(sp.get("h"));
  const sf = Number(sp.get("sf")) || window.devicePixelRatio || 1;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    w < 16 ||
    h < 16
  ) {
    return null;
  }
  return {
    mode,
    absRect: { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) },
    sf: sf > 0 ? sf : 1,
  };
}

let hudMode: "long" | "gif" = "long";
let settings: PluginSettings;
let absRect: AbsRect;
let scaleFactor = 1;
let cachedDisplays: DisplayBox[] = [];
let hudAlive = false;
let isHoveringHud = false;

let frameCtrl: BorderFrameController;
let longCtrl: LongCaptureController | null = null;
let recorderCtrl: RecorderController | null = null;
let hudStatusDotEl: HTMLSpanElement | null = null;

function isEditableNow(): boolean {
  return hudMode === "gif"
    ? Boolean(recorderCtrl?.isReady())
    : Boolean(longCtrl?.isReady());
}

async function closeSelfAndBorder(): Promise<void> {
  hudAlive = false;
  longCtrl?.stop();
  recorderCtrl?.stop();
  await frameCtrl?.closeAll();
  const selfLabel = getSelfLabel();
  await lukit.window.close(selfLabel).catch(async () => {
    await lukit.window
      .hide(selfLabel ? { target: "plugin", label: selfLabel } : { target: "plugin" })
      .catch(() => {});
  });
}

function buildHudBar(): void {
  const root = document.getElementById("long-hud-root");
  if (!root) return;
  root.innerHTML = "";

  const bar = document.createElement("div");
  bar.className = "long-hud-bar";
  bar.addEventListener("mouseenter", () => {
    isHoveringHud = true;
  });
  bar.addEventListener("mouseleave", () => {
    isHoveringHud = false;
  });

  const dragArea = document.createElement("div");
  dragArea.className = "long-hud-drag";
  dragArea.title = "按住可拖动悬浮条";
  dragArea.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    void lukit.window.startDragging(getSelfLabel()).catch(() => {});
  });

  const dot = document.createElement("span");
  dot.className = "status-dot";
  hudStatusDotEl = dot;
  dragArea.appendChild(dot);

  const statEl = document.createElement("span");
  statEl.className = "live-hud-stat";
  statEl.textContent = "准备中...";
  dragArea.appendChild(statEl);
  bar.appendChild(dragArea);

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
    bar.appendChild(b);
    return b;
  };

  if (hudMode === "gif" && recorderCtrl) {
    bar.classList.add("is-gif");
    dot.classList.add("is-gif");
    const btnStart = mkBtn("开始录制", "confirm", () => void recorderCtrl!.begin());
    const btnPause = mkBtn("暂停", "", () => recorderCtrl!.togglePause());
    const btnSaveMp4 = mkBtn("保存 MP4", "", () => void recorderCtrl!.finish("save-mp4"));
    const btnSaveGif = mkBtn("保存 GIF", "", () => void recorderCtrl!.finish("save"));
    const btnCopyGif = mkBtn("复制 GIF", "confirm", () => void recorderCtrl!.finish("copy"));
    mkBtn("取消", "danger", () => void closeSelfAndBorder());
    recorderCtrl.bindUi({
      statEl,
      dotEl: dot,
      btnStart,
      btnPause,
      btnSaveMp4,
      btnSaveGif,
      btnCopyGif,
    });
  } else if (longCtrl) {
    const btnVert = mkBtn("竖向", "active", () => longCtrl!.setDirection("vertical"));
    const btnHoriz = mkBtn("横向", "", () => longCtrl!.setDirection("horizontal"));
    const btnStart = mkBtn("开始长截图", "confirm", () => void longCtrl!.begin());
    const btnAuto = mkBtn("自动滚", "", () => longCtrl!.toggleAutoScroll());
    const btnSave = mkBtn("保存", "", () => void longCtrl!.finish("save"));
    const btnCopy = mkBtn("复制", "confirm", () => void longCtrl!.finish("copy"));
    mkBtn("取消", "danger", () => void closeSelfAndBorder());
    longCtrl.bindUi({
      statEl,
      btnStart,
      btnSave,
      btnCopy,
      btnVert,
      btnHoriz,
      btnAuto,
    });
  }

  root.appendChild(bar);
}

async function boot(): Promise<void> {
  const parsed = parseLaunchParams();
  if (!parsed) {
    await closeSelfAndBorder();
    return;
  }
  hudMode = parsed.mode;
  absRect = parsed.absRect;
  scaleFactor = parsed.sf;

  frameCtrl = createBorderFrameController({
    lukit,
    mode: hudMode,
    getSelfLabel,
    isAlive: () => hudAlive,
    isEditable: isEditableNow,
    getRect: () => absRect,
    setRect: (next) => {
      absRect = next;
    },
    getScaleFactor: () => scaleFactor,
    setScaleFactor: (sf) => {
      scaleFactor = sf;
    },
    getDisplays: () => cachedDisplays,
    onRectSizeChanged: () => {
      if (hudMode === "gif") recorderCtrl?.updateUi();
      else longCtrl?.updateUi();
    },
  });

  if (hudMode === "gif") {
    recorderCtrl = createRecorderController({
      lukit,
      frameCtrl,
      getSettings: () => settings,
      getRect: () => absRect,
      isAlive: () => hudAlive,
      closeAll: closeSelfAndBorder,
    });
  } else {
    longCtrl = createLongCaptureController({
      lukit,
      frameCtrl,
      getSettings: () => settings,
      getRect: () => absRect,
      isAlive: () => hudAlive,
      isHoveringHud: () => isHoveringHud,
      setHoveringHud: (v) => {
        isHoveringHud = v;
      },
      onAutoScrollStatus: (st) => {
        if (!hudStatusDotEl) return;
        hudStatusDotEl.classList.toggle("is-paused", !st.active && st.level === "warn");
      },
      closeAll: closeSelfAndBorder,
    });
  }

  buildHudBar();

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void closeSelfAndBorder();
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (hudMode === "gif" && recorderCtrl) {
          if (recorderCtrl.isReady()) void recorderCtrl.begin();
          else if (recorderCtrl.isActiveRecordingOrPaused()) void recorderCtrl.finish("copy");
        } else if (longCtrl) {
          if (longCtrl.isReady()) void longCtrl.begin();
          else void longCtrl.finish("copy");
        }
      } else if (
        e.code === "Space" &&
        hudMode === "gif" &&
        recorderCtrl?.isActiveRecordingOrPaused()
      ) {
        e.preventDefault();
        recorderCtrl.togglePause();
      }
    },
    true
  );

  // 由 long-frame.ts 通过宿主 onBoundsChange 与 8 向缩放事件主动推送 frame-moved，零定时轮询
  lukit.onWindowMessage((ev) => {
    if (!hudAlive) return;
    const payload = ev.payload as {
      type?: string;
      physicalX?: number;
      physicalY?: number;
      physicalWidth?: number;
      physicalHeight?: number;
      scaleFactor?: number;
    } | null;
    if (!payload) return;

    if (payload.type === "frame-cancel") {
      void closeSelfAndBorder();
      return;
    }
    if (payload.type === "frame-confirm") {
      if (hudMode === "gif" && recorderCtrl?.isReady()) {
        void recorderCtrl.begin();
      } else if (hudMode === "long" && longCtrl?.isReady()) {
        void longCtrl.begin();
      }
      return;
    }

    if (
      isEditableNow() &&
      payload.type === "frame-moved" &&
      typeof payload.physicalX === "number" &&
      typeof payload.physicalY === "number"
    ) {
      frameCtrl.syncHudFromFrameBounds(
        payload.physicalX,
        payload.physicalY,
        payload.physicalWidth,
        payload.physicalHeight,
        payload.scaleFactor
      );
    }
  });

  const [, loadedSettings, , displaysRes] = await Promise.all([
    syncTheme(lukit).catch(() => {}),
    loadSettings(lukit),
    loadWasmCore().catch(() => {}),
    lukit.screen.listDisplays().catch(() => null),
  ]);
  settings = loadedSettings;
  if (displaysRes?.displays?.length) {
    cachedDisplays = displaysRes.displays.map((d) => ({
      x: d.bounds.x,
      y: d.bounds.y,
      width: d.bounds.width,
      height: d.bounds.height,
      scaleFactor: d.scaleFactor,
    }));
  }

  await lukit.window.setIgnoreCursorEvents(false, getSelfLabel()).catch(() => {});

  hudAlive = true;
  void frameCtrl.open();

  if (hudMode === "gif") recorderCtrl?.updateUi();
  else longCtrl?.updateUi();
}

void boot();
