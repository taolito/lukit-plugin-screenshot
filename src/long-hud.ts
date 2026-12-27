import {
  getLukit,
  syncTheme,
  loadSettings,
  buildTimestampName,
  canvasToPngBase64,
  notifyUser,
  type PluginSettings,
} from "./sdk";
import {
  loadWasmCore,
  wasmFindVerticalOverlapBidirectional,
  wasmStitchVertical,
  wasmFindHorizontalOverlapBidirectional,
  wasmStitchHorizontal,
  wasmEncodeGif,
} from "./wasm-bridge";
import {
  encodeFramesToMp4,
  isMp4EncodingSupported,
  type RecordedRawFrame,
} from "./mp4-encoder";

const lukit = getLukit({ bindEscapeKey: false });
const MAX_LONG_DIM = 16000;

interface AbsRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function getSelfLabel(): string | undefined {
  return lukit.getWindowContext().label || undefined;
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
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w < 16 || h < 16) {
    return null;
  }
  return {
    mode,
    absRect: { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) },
    sf: sf > 0 ? sf : 1,
  };
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    const sub = bytes.subarray(i, Math.min(i + chunk, bytes.length));
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

let hudMode: "long" | "gif" = "long";
let settings: PluginSettings;
let absRect: AbsRect;
let scaleFactor = 1;

// GIF / MP4 standalone recording state
let gifStatus: "ready" | "recording" | "paused" | "encoding" = "ready";
let gifEncodingLabel = "";
let gifFrames: RecordedRawFrame[] = [];
let gifWidth = 0;
let gifHeight = 0;
let gifElapsedMs = 0;
let gifSegmentStartTime = 0;
let gifIntervalMs = 100;
let gifDelayCs = 10;
let gifTimer: number | null = null;
let gifDotEl: HTMLSpanElement | null = null;
let gifBtnStart: HTMLButtonElement | null = null;
let gifBtnPause: HTMLButtonElement | null = null;
let gifBtnSaveMp4: HTMLButtonElement | null = null;
let gifBtnSave: HTMLButtonElement | null = null;
let gifBtnCopy: HTMLButtonElement | null = null;

function getGifActiveElapsedMs(): number {
  if (gifStatus === "recording" && gifSegmentStartTime > 0) {
    return gifElapsedMs + Math.max(0, Date.now() - gifSegmentStartTime);
  }
  return gifElapsedMs;
}

interface CachedDisplay {
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor?: number;
}
let cachedDisplays: CachedDisplay[] = [];
let gifFollowTimer: number | null = null;
let gifFollowBusy = false;
let lastSyncedFrameX: number | null = null;
let lastSyncedFrameY: number | null = null;
let lastSyncedFrameW: number | null = null;
let lastSyncedFrameH: number | null = null;
let hudMoveBusy = false;
let pendingHudMove: { x: number; y: number; w: number; h: number } | null = null;

let longStatus: "ready" | "capturing" = "ready";
let longDirection: "vertical" | "horizontal" = "vertical";
let longScrollPolarity: "auto" | "forward" | "backward" = "auto";
let longAutoScroll = false;
let longAutoPositioned = false;
let isHoveringHud = false;
let longActive = false;
let longBusy = false;
let longFinishing = false;
let longReachedLimit = false;
let longTimer: number | null = null;

let longStitchedRgba: Uint8ClampedArray | null = null;
let longStitchedW = 0;
let longStitchedH = 0;
let longLastFrameRgba: Uint8ClampedArray | null = null;
let longLastFrameW = 0;
let longLastFrameH = 0;
let longFrameCount = 0;

let longFrameLabel: string | null = null;
let longFrameOpenSeq = 0;

let statEl: HTMLSpanElement | null = null;
let longBtnStart: HTMLButtonElement | null = null;
let longBtnSave: HTMLButtonElement | null = null;
let longBtnCopy: HTMLButtonElement | null = null;
let btnVert: HTMLButtonElement | null = null;
let btnHoriz: HTMLButtonElement | null = null;
let btnAuto: HTMLButtonElement | null = null;

async function captureRegionRawRgbaAbs(rect: AbsRect): Promise<{
  rgba: Uint8ClampedArray;
  w: number;
  h: number;
}> {
  const cap = await lukit.screen.capture({
    region: { x: rect.x, y: rect.y, width: rect.w, height: rect.h },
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

// 仅过滤真正静止的帧，避免深色模式稀疏文字小幅滚动被误判为静止而丢帧
function isFrameNearlyIdentical(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  w: number,
  h: number
): boolean {
  if (a.byteLength !== b.byteLength || w < 16 || h < 16) return false;
  const marginX = Math.min(40, Math.floor(w / 14));
  const marginY = Math.min(40, Math.floor(h / 14));
  const x0 = marginX;
  const x1 = Math.max(x0 + 8, w - marginX);
  const y0 = marginY;
  const y1 = Math.max(y0 + 8, h - marginY);
  const stepX = Math.max(1, Math.floor((x1 - x0) / 80));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 64));

  let diffSum = 0;
  let changedPx = 0;
  let totalPx = 0;
  for (let y = y0; y < y1; y += stepY) {
    const rowOff = y * w * 4;
    for (let x = x0; x < x1; x += stepX) {
      const idx = rowOff + x * 4;
      const d =
        Math.abs(a[idx] - b[idx]) +
        Math.abs(a[idx + 1] - b[idx + 1]) +
        Math.abs(a[idx + 2] - b[idx + 2]);
      diffSum += d;
      if (d > 20) changedPx++;
      totalPx++;
    }
  }
  if (totalPx === 0) return true;
  const meanChannelDiff = diffSum / (totalPx * 3);
  const changedRatio = changedPx / totalPx;
  return meanChannelDiff < 0.35 && changedRatio < 0.002;
}

async function openLongFrameWindow(
  rect: AbsRect,
  opts?: { forceRecordingBorder?: boolean }
): Promise<string | null> {
  const openSeq = ++longFrameOpenSeq;
  const pad = 3; // 2px 边框 + 1px 外描边完全落在截取区域之外
  const fx = rect.x - pad;
  const fy = rect.y - pad;
  const fw = rect.w + pad * 2;
  const fh = rect.h + pad * 2;
  try {
    const selfLabel = getSelfLabel();
    const isEditable =
      !opts?.forceRecordingBorder &&
      ((hudMode === "gif" && gifStatus === "ready") || (hudMode === "long" && longStatus === "ready"));
    const instanceId = opts?.forceRecordingBorder
      ? "border-rec"
      : isEditable
        ? "border-edit"
        : "border";
    const frameEntry = isEditable
      ? `long-frame.html#mode=${hudMode === "gif" ? "gif-ready" : "long-ready"}&hud=${encodeURIComponent(selfLabel ?? "")}`
      : hudMode === "gif"
        ? "long-frame.html#mode=gif"
        : "long-frame.html#mode=long";
    const info = await lukit.window.open({
      pageId: "long-frame",
      instanceId,
      entry: frameEntry,
      mode: "custom",
      width: Math.max(32, Math.round(fw / scaleFactor)),
      height: Math.max(32, Math.round(fh / scaleFactor)),
      transparent: true,
      decorations: false,
      alwaysOnTop: true,
      resizable: false,
      skipTaskbar: true,
      excludeFromCapture: true,
      ignoreCursorEvents: !isEditable,
      focus: false,
      hideOnBlur: false,
      hideMainWindow: false,
      reusable: false,
      performanceProfile: "low-memory",
    });
    if (!info?.label || (selfLabel && info.label === selfLabel)) {
      return null;
    }
    if (openSeq !== longFrameOpenSeq || !longActive || longFinishing) {
      await lukit.window.close(info.label).catch(() => {});
      return null;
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
    // 注意：仅在创建期通过 ignoreCursorEvents 指定穿透态，不在已显示透明窗口上动态翻转 false->true，
    // 避免 Windows WebView2 DirectComposition 叠加 WS_EX_LAYERED 后导致边框整窗不可见！
    await lukit.window.setExcludeFromCapture(true, info.label).catch(() => {});
    lastSyncedFrameX = fx;
    lastSyncedFrameY = fy;
    lastSyncedFrameW = fw;
    lastSyncedFrameH = fh;
    if (isEditable) {
      startGifFrameFollowLoop();
    }
    return info.label;
  } catch {
    // 非致命
    return null;
  }
}

function flushPendingHudMove(): void {
  if (hudMoveBusy || !pendingHudMove) return;
  const target = pendingHudMove;
  pendingHudMove = null;
  const selfLabel = getSelfLabel();
  if (!selfLabel) return;
  hudMoveBusy = true;
  void lukit.window
    .setBounds({
      label: selfLabel,
      x: target.x,
      y: target.y,
      width: target.w,
      height: target.h,
      unit: "physical",
    })
    .catch(() => {})
    .finally(() => {
      hudMoveBusy = false;
      if (pendingHudMove) {
        flushPendingHudMove();
      }
    });
}

function syncHudPositionFromFrame(
  physicalX: number,
  physicalY: number,
  physicalWidth?: number,
  physicalHeight?: number,
  frameSf?: number
): void {
  const rx = Math.round(physicalX);
  const ry = Math.round(physicalY);
  const padBorder = 3;
  const rw =
    typeof physicalWidth === "number" && Number.isFinite(physicalWidth) && physicalWidth >= 32
      ? Math.round(physicalWidth)
      : absRect.w + padBorder * 2;
  const rh =
    typeof physicalHeight === "number" && Number.isFinite(physicalHeight) && physicalHeight >= 32
      ? Math.round(physicalHeight)
      : absRect.h + padBorder * 2;

  if (
    lastSyncedFrameX === rx &&
    lastSyncedFrameY === ry &&
    lastSyncedFrameW === rw &&
    lastSyncedFrameH === rh
  ) {
    return;
  }
  const sizeChanged = lastSyncedFrameW !== rw || lastSyncedFrameH !== rh;
  lastSyncedFrameX = rx;
  lastSyncedFrameY = ry;
  lastSyncedFrameW = rw;
  lastSyncedFrameH = rh;

  absRect = {
    x: rx + padBorder,
    y: ry + padBorder,
    w: Math.max(32, rw - padBorder * 2),
    h: Math.max(32, rh - padBorder * 2),
  };
  if (sizeChanged) {
    if (hudMode === "gif" && gifStatus === "ready") {
      updateGifHudUi();
    } else if (hudMode === "long" && longStatus === "ready") {
      updateStatUi();
    }
  }

  const cx = absRect.x + absRect.w / 2;
  const cy = absRect.y + absRect.h / 2;
  const matchedDisplay =
    cachedDisplays.length > 0
      ? (cachedDisplays.find(
          (d) => cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height
        ) ?? cachedDisplays[0])
      : null;

  const sf =
    (matchedDisplay?.scaleFactor && matchedDisplay.scaleFactor > 0 ? matchedDisplay.scaleFactor : 0) ||
    (frameSf && frameSf > 0 ? frameSf : 0) ||
    scaleFactor ||
    1;
  scaleFactor = sf;

  const hudCssW = hudMode === "gif" ? 650 : 620;
  const hudCssH = 46;
  const hudPhysW = Math.round(hudCssW * sf);
  const hudPhysH = Math.round(hudCssH * sf);
  const gap = Math.round(10 * sf);

  let hudAbsX = absRect.x;
  let hudAbsY = absRect.y - hudPhysH - gap;

  if (matchedDisplay) {
    const monX = matchedDisplay.x;
    const monY = matchedDisplay.y;
    const monW = matchedDisplay.width;
    const monH = matchedDisplay.height;
    hudAbsX = Math.max(monX + gap, Math.min(monX + monW - hudPhysW - gap, absRect.x));
    hudAbsY =
      absRect.y - hudPhysH - gap >= monY + 4
        ? absRect.y - hudPhysH - gap
        : absRect.y + absRect.h + gap + hudPhysH <= monY + monH - 4
          ? absRect.y + absRect.h + gap
          : monY + gap;
  } else {
    hudAbsY = absRect.y - hudPhysH - gap >= 4 ? absRect.y - hudPhysH - gap : absRect.y + absRect.h + gap;
  }

  pendingHudMove = { x: hudAbsX, y: hudAbsY, w: hudPhysW, h: hudPhysH };
  flushPendingHudMove();
}

function stopGifFrameFollowLoop(): void {
  if (gifFollowTimer !== null) {
    window.clearInterval(gifFollowTimer);
    gifFollowTimer = null;
  }
  gifFollowBusy = false;
  pendingHudMove = null;
}

function startGifFrameFollowLoop(): void {
  stopGifFrameFollowLoop();
  gifFollowTimer = window.setInterval(() => {
    const editableNow =
      (hudMode === "gif" && gifStatus === "ready") ||
      (hudMode === "long" && longStatus === "ready");
    if (!editableNow || !longActive || !longFrameLabel || gifFollowBusy) {
      return;
    }
    gifFollowBusy = true;
    const targetLabel = longFrameLabel;
    void lukit.window
      .getBounds(targetLabel)
      .then((b) => {
        const stillEditable =
          (hudMode === "gif" && gifStatus === "ready") ||
          (hudMode === "long" && longStatus === "ready");
        if (!stillEditable || !longActive) return;
        if (b && Number.isFinite(b.physicalX) && Number.isFinite(b.physicalY)) {
          syncHudPositionFromFrame(
            b.physicalX,
            b.physicalY,
            b.physicalWidth,
            b.physicalHeight,
            b.scaleFactor
          );
        }
      })
      .catch(() => {})
      .finally(() => {
        gifFollowBusy = false;
      });
  }, 40);
}

async function closeLongFrameWindow(): Promise<void> {
  longFrameOpenSeq++;
  const targets = new Set<string>();
  if (longFrameLabel) {
    targets.add(longFrameLabel);
    longFrameLabel = null;
  }
  targets.add("plugin-win-screenshot-long-frame-border");
  targets.add("plugin-win-screenshot-long-frame-border-edit");
  targets.add("plugin-win-screenshot-long-frame-border-rec");
  try {
    const listed = await lukit.window.list();
    for (const item of listed.items ?? []) {
      if (item.label && item.label.includes("long-frame")) {
        targets.add(item.label);
      }
    }
  } catch {
    // ignore
  }
  const selfLabel = getSelfLabel();
  for (const lbl of targets) {
    if (selfLabel && lbl === selfLabel) continue;
    await lukit.window.close(lbl).catch(() => {});
  }
}

function updateStatUi(): void {
  const isReady = longStatus === "ready";
  if (btnVert) btnVert.classList.toggle("active", longDirection === "vertical");
  if (btnHoriz) btnHoriz.classList.toggle("active", longDirection === "horizontal");
  if (longBtnStart) longBtnStart.style.display = isReady ? "" : "none";
  if (btnAuto) {
    btnAuto.style.display = isReady ? "none" : "";
    btnAuto.textContent = longAutoScroll ? "暂停自动滚" : "自动滚";
    btnAuto.classList.toggle("active", longAutoScroll);
  }
  if (longBtnSave) longBtnSave.style.display = isReady ? "none" : "";
  if (longBtnCopy) longBtnCopy.style.display = isReady ? "none" : "";
  if (!statEl) return;
  if (longFinishing) {
    statEl.textContent = "正在生成长图...";
    return;
  }
  if (isReady) {
    const dirName = longDirection === "vertical" ? "竖向" : "横向";
    statEl.textContent = `长截图(${dirName}) · 就绪 ${absRect.w}×${absRect.h}`;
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
  statEl.textContent = `长截图${dirTag} · ${longFrameCount} 帧 · ${dimText}${suffix}`;
}

function resetStitchBuffer(nextDir: "vertical" | "horizontal"): void {
  if (longDirection === nextDir) return;
  longDirection = nextDir;
  longStitchedRgba = null;
  longLastFrameRgba = null;
  longFrameCount = 0;
  longStitchedW = 0;
  longStitchedH = 0;
  longReachedLimit = false;
  longScrollPolarity = "auto";
  updateStatUi();
}

async function captureAndStitchOneFrame(): Promise<void> {
  if (!longActive || longBusy || longFinishing || longReachedLimit) return;
  longBusy = true;
  try {
    const frame = await captureRegionRawRgbaAbs(absRect);
    if (!longActive || longFinishing) return;

    if (!longStitchedRgba) {
      longStitchedRgba = frame.rgba;
      longStitchedW = frame.w;
      longStitchedH = frame.h;
      longLastFrameRgba = frame.rgba;
      longLastFrameW = frame.w;
      longLastFrameH = frame.h;
      longFrameCount = 1;
      updateStatUi();
      return;
    }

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
      if (match.status === "forward" && match.overlap > 0 && match.overlap <= frame.h - 4) {
        const nextH = longStitchedH + frame.h - match.overlap;
        if (nextH > MAX_LONG_DIM) {
          longReachedLimit = true;
          longAutoScroll = false;
          updateStatUi();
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
        updateStatUi();
      } else if (match.status === "backward" && match.overlap > 0 && match.overlap <= frame.h - 4) {
        const nextH = longStitchedH + frame.h - match.overlap;
        if (nextH > MAX_LONG_DIM) {
          longReachedLimit = true;
          longAutoScroll = false;
          updateStatUi();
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
        updateStatUi();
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
      if (match.status === "forward" && match.overlap > 0 && match.overlap <= frame.w - 4) {
        const nextW = longStitchedW + frame.w - match.overlap;
        if (nextW > MAX_LONG_DIM) {
          longReachedLimit = true;
          longAutoScroll = false;
          updateStatUi();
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
        updateStatUi();
      } else if (match.status === "backward" && match.overlap > 0 && match.overlap <= frame.w - 4) {
        const nextW = longStitchedW + frame.w - match.overlap;
        if (nextW > MAX_LONG_DIM) {
          longReachedLimit = true;
          longAutoScroll = false;
          updateStatUi();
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
        updateStatUi();
      }
    }
  } catch {
    // ignore transient frame error
  } finally {
    longBusy = false;
  }
}

async function runLongStep(): Promise<void> {
  longTimer = null;
  if (!longActive || longFinishing) return;
  await captureAndStitchOneFrame();
  if (!longActive || longFinishing) return;

  if (longAutoScroll && !longReachedLimit) {
    const shouldScroll = !longAutoPositioned || !isHoveringHud;
    if (shouldScroll) {
      const centerAbsX = absRect.x + Math.round(absRect.w / 2);
      const centerAbsY = absRect.y + Math.round(absRect.h / 2);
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
        // ignore wheel error
      }
    }
    if (longActive && !longFinishing) {
      longTimer = window.setTimeout(() => void runLongStep(), settings.longScrollIntervalMs);
    }
  } else if (!longReachedLimit) {
    longTimer = window.setTimeout(() => void runLongStep(), 140);
  }
}

async function closeSelfAndBorder(): Promise<void> {
  longActive = false;
  stopGifFrameFollowLoop();
  if (longTimer) {
    window.clearTimeout(longTimer);
    longTimer = null;
  }
  if (gifTimer) {
    window.clearTimeout(gifTimer);
    gifTimer = null;
  }
  await closeLongFrameWindow();
  const selfLabel = getSelfLabel();
  await lukit.window.close(selfLabel).catch(async () => {
    await lukit.window.hide(selfLabel ? { target: "plugin", label: selfLabel } : { target: "plugin" }).catch(() => {});
  });
}

async function beginLongCapture(): Promise<void> {
  if (longStatus !== "ready" || longFinishing) return;
  stopGifFrameFollowLoop();

  const pad = 3;
  const oldEditLabel = longFrameLabel;
  if (oldEditLabel) {
    try {
      const b = await lukit.window.getBounds(oldEditLabel);
      if (b && Number.isFinite(b.physicalX) && Number.isFinite(b.physicalY)) {
        const nextW =
          Number.isFinite(b.physicalWidth) && b.physicalWidth >= 32
            ? Math.max(32, Math.round(b.physicalWidth - pad * 2))
            : absRect.w;
        const nextH =
          Number.isFinite(b.physicalHeight) && b.physicalHeight >= 32
            ? Math.max(32, Math.round(b.physicalHeight - pad * 2))
            : absRect.h;
        syncHudPositionFromFrame(
          b.physicalX,
          b.physicalY,
          b.physicalWidth,
          b.physicalHeight,
          b.scaleFactor
        );
        absRect = {
          x: Math.round(b.physicalX + pad),
          y: Math.round(b.physicalY + pad),
          w: nextW,
          h: nextH,
        };
      }
    } catch {
      // keep existing absRect
    }
  }

  longStatus = "capturing";
  updateStatUi();

  // 新建「出生即穿透」的蓝色长截图边框，再无缝关闭编辑窗，确保鼠标滚轮与点击完全穿透且边框常驻
  const recLabel = await openLongFrameWindow(absRect, { forceRecordingBorder: true });
  if (oldEditLabel && oldEditLabel !== recLabel) {
    await lukit.window.close(oldEditLabel).catch(() => {});
  }

  window.setTimeout(() => {
    if (longActive && !longFinishing && longStatus === "capturing") {
      void runLongStep();
    }
  }, 60);
}

async function finishLongCapture(action: "copy" | "save"): Promise<void> {
  if (longFinishing) return;
  longFinishing = true;
  longActive = false;
  if (longTimer) {
    window.clearTimeout(longTimer);
    longTimer = null;
  }
  updateStatUi();
  await closeLongFrameWindow();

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
        new Uint8ClampedArray(
          longStitchedRgba.buffer as ArrayBuffer,
          longStitchedRgba.byteOffset,
          longStitchedRgba.byteLength
        ),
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

    const dirLabel = longDirection === "vertical" ? "竖向" : "横向";
    const fileName = buildTimestampName(`${settings.filePrefix}_Long`, "png");

    if (action === "save") {
      const hasTwoStageSave =
        typeof lukit.dialog.pickSavePath === "function" &&
        typeof lukit.dialog.writeSaveTarget === "function";
      if (hasTwoStageSave) {
        // 后台线程异步编码长图 PNG 与原生保存框并行，消除点保存后的漫长假死
        const b64Promise = canvasToPngBase64(outCanvas);
        const picked = await lukit.dialog.pickSavePath({
          title: "保存长截图",
          defaultName: fileName,
          filters: [{ name: "PNG 图像", extensions: ["png"] }],
        });
        if (!picked.canceled && picked.saveToken) {
          const base64 = await b64Promise;
          if (!base64 || base64.length < 32) {
            throw new Error(`长图尺寸过大（${srcW}×${srcH}），画布编码失败`);
          }
          const written = await lukit.dialog.writeSaveTarget({
            saveToken: picked.saveToken,
            base64,
          });
          if (written.ok) {
            await notifyUser(
              lukit,
              `${dirLabel}长截图已保存`,
              `${longFrameCount} 帧 · ${outCanvas.width} × ${outCanvas.height} px`,
              settings.showNotification
            );
          }
        }
      } else {
        const base64 = await canvasToPngBase64(outCanvas);
        if (!base64 || base64.length < 32) {
          throw new Error(`长图尺寸过大（${srcW}×${srcH}），画布编码失败`);
        }
        const saved = await lukit.dialog.saveFile({
          title: "保存长截图",
          defaultName: fileName,
          filters: [{ name: "PNG 图像", extensions: ["png"] }],
          base64,
        });
        if (!saved.canceled && saved.path) {
          await notifyUser(
            lukit,
            `${dirLabel}长截图已保存`,
            `${longFrameCount} 帧 · ${outCanvas.width} × ${outCanvas.height} px`,
            settings.showNotification
          );
        }
      }
    } else {
      const base64 = await canvasToPngBase64(outCanvas);
      if (!base64 || base64.length < 32) {
        throw new Error(`长图尺寸过大（${srcW}×${srcH}），画布编码失败`);
      }
      // 优先以位图写入剪贴板；若超长图超出位图缓冲区或写位图失败，自动降级为图片文件写入剪贴板（绝不误弹保存框）
      try {
        await lukit.clipboard.writeImage({ base64 });
        await notifyUser(
          lukit,
          `${dirLabel}长截图已复制`,
          `共拼接 ${longFrameCount} 帧 · ${outCanvas.width} × ${outCanvas.height} px`,
          settings.showNotification
        );
      } catch {
        await lukit.clipboard.writeImageFile({ base64, fileName });
        await notifyUser(
          lukit,
          `${dirLabel}长截图已复制为图片文件`,
          `共拼接 ${longFrameCount} 帧 · ${outCanvas.width} × ${outCanvas.height} px`,
          settings.showNotification
        );
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!(action === "save" && /cancel|取消/i.test(msg))) {
      await notifyUser(
        lukit,
        action === "save" ? "长截图保存失败" : "长截图复制失败",
        msg,
        true
      );
    }
  } finally {
    await closeSelfAndBorder();
  }
}

function updateGifHudUi(): void {
  if (!statEl) return;
  if (gifStatus === "ready") {
    const fps = settings?.gifFps || 10;
    statEl.textContent = `录制 · 就绪 ${absRect.w}×${absRect.h} (${fps}fps)`;
  } else if (gifStatus === "recording") {
    const sec = (getGifActiveElapsedMs() / 1000).toFixed(1);
    statEl.textContent = `录制中 · ${sec}s · ${gifFrames.length} 帧`;
  } else if (gifStatus === "paused") {
    const sec = (getGifActiveElapsedMs() / 1000).toFixed(1);
    statEl.textContent = `已暂停 · ${sec}s · ${gifFrames.length} 帧`;
  } else {
    statEl.textContent = gifEncodingLabel || `编码中 (${gifFrames.length} 帧)...`;
  }
  if (gifDotEl) {
    gifDotEl.classList.toggle("is-paused", gifStatus === "paused");
  }
  const showActiveBtns = gifStatus === "recording" || gifStatus === "paused";
  if (gifBtnStart) gifBtnStart.style.display = gifStatus === "ready" ? "" : "none";
  if (gifBtnPause) {
    gifBtnPause.style.display = showActiveBtns ? "" : "none";
    gifBtnPause.textContent = gifStatus === "paused" ? "继续" : "暂停";
    gifBtnPause.classList.toggle("active", gifStatus === "paused");
  }
  if (gifBtnSaveMp4) {
    gifBtnSaveMp4.style.display = showActiveBtns && isMp4EncodingSupported() ? "" : "none";
  }
  if (gifBtnSave) gifBtnSave.style.display = showActiveBtns ? "" : "none";
  if (gifBtnCopy) gifBtnCopy.style.display = showActiveBtns ? "" : "none";
}

async function beginGifRecording(): Promise<void> {
  if (gifStatus !== "ready") return;
  stopGifFrameFollowLoop();

  // 1. 读取用户拖动/缩放后的最新物理选区，并新建「出生即穿透」的录制态边框窗，
  //    再无缝关闭可编辑边框窗——彻底规避 Windows 下动态切换 setIgnoreCursorEvents(true) 导致透明 WebView2 变透明消失的问题！
  const pad = 3;
  const oldEditLabel = longFrameLabel;
  if (oldEditLabel) {
    try {
      const b = await lukit.window.getBounds(oldEditLabel);
      if (b && Number.isFinite(b.physicalX) && Number.isFinite(b.physicalY)) {
        const nextW =
          Number.isFinite(b.physicalWidth) && b.physicalWidth >= 32
            ? Math.max(32, Math.round(b.physicalWidth - pad * 2))
            : absRect.w;
        const nextH =
          Number.isFinite(b.physicalHeight) && b.physicalHeight >= 32
            ? Math.max(32, Math.round(b.physicalHeight - pad * 2))
            : absRect.h;
        syncHudPositionFromFrame(
          b.physicalX,
          b.physicalY,
          b.physicalWidth,
          b.physicalHeight,
          b.scaleFactor
        );
        absRect = {
          x: Math.round(b.physicalX + pad),
          y: Math.round(b.physicalY + pad),
          w: nextW,
          h: nextH,
        };
      }
    } catch {
      // keep existing absRect
    }
  }

  gifStatus = "recording";
  const recLabel = await openLongFrameWindow(absRect, { forceRecordingBorder: true });
  if (oldEditLabel && oldEditLabel !== recLabel) {
    await lukit.window.close(oldEditLabel).catch(() => {});
  }
  gifFrames = [];
  gifWidth = absRect.w;
  gifHeight = absRect.h;
  gifElapsedMs = 0;
  gifSegmentStartTime = Date.now();
  const fps = Math.max(4, Math.min(20, settings?.gifFps || 10));
  gifIntervalMs = Math.round(1000 / fps);
  gifDelayCs = Math.max(4, Math.round(gifIntervalMs / 10));
  updateGifHudUi();
  void runGifTick();
}

async function runGifTick(): Promise<void> {
  gifTimer = null;
  if (gifStatus !== "recording" || !longActive || longFinishing) return;
  try {
    const frame = await captureRegionRawRgbaAbs(absRect);
    if (gifStatus !== "recording" || !longActive) return;
    if (gifFrames.length === 0) {
      gifWidth = frame.w;
      gifHeight = frame.h;
    }
    if (frame.w === gifWidth && frame.h === gifHeight) {
      gifFrames.push({
        rgba: frame.rgba,
        delayCs: gifDelayCs,
        timestampMs: getGifActiveElapsedMs(),
      });
    }
    updateGifHudUi();
  } catch {
    // ignore single frame drop
  }
  if (gifStatus === "recording" && longActive && gifFrames.length < 360) {
    gifTimer = window.setTimeout(() => void runGifTick(), gifIntervalMs);
  }
}

function toggleGifPause(): void {
  if (longFinishing || !longActive) return;
  if (gifStatus === "recording") {
    gifElapsedMs += Math.max(0, Date.now() - gifSegmentStartTime);
    gifSegmentStartTime = 0;
    gifStatus = "paused";
    if (gifTimer) {
      window.clearTimeout(gifTimer);
      gifTimer = null;
    }
    updateGifHudUi();
  } else if (gifStatus === "paused") {
    gifStatus = "recording";
    gifSegmentStartTime = Date.now();
    updateGifHudUi();
    void runGifTick();
  }
}

async function finishGifRecording(action: "copy" | "save" | "save-mp4"): Promise<void> {
  if ((gifStatus !== "recording" && gifStatus !== "paused") || longFinishing) return;
  if (gifStatus === "recording" && gifSegmentStartTime > 0) {
    gifElapsedMs += Math.max(0, Date.now() - gifSegmentStartTime);
    gifSegmentStartTime = 0;
  }
  longFinishing = true;
  gifStatus = "encoding";
  gifEncodingLabel =
    action === "save-mp4"
      ? `MP4 编码中 (0/${gifFrames.length} 帧)...`
      : `GIF 编码中 (${gifFrames.length} 帧)...`;
  if (gifTimer) {
    window.clearTimeout(gifTimer);
    gifTimer = null;
  }
  updateGifHudUi();
  await closeLongFrameWindow();
  try {
    if (gifFrames.length === 0) {
      return;
    }

    if (action === "save-mp4") {
      const fps = Math.max(4, Math.min(20, settings?.gifFps || 10));
      const mp4Bytes = await encodeFramesToMp4(
        gifWidth,
        gifHeight,
        gifFrames,
        fps,
        (encoded, total) => {
          gifEncodingLabel = `MP4 编码中 (${encoded}/${total} 帧)...`;
          updateGifHudUi();
        }
      );
      const b64 = uint8ToBase64(mp4Bytes);
      const fileName = buildTimestampName(`${settings.filePrefix}_Video`, "mp4");
      const sizeText = `${gifFrames.length} 帧 · ${(mp4Bytes.byteLength / 1024).toFixed(1)} KB`;
      const saved = await lukit.dialog.saveFile({
        title: "保存 MP4 视频",
        defaultName: fileName,
        filters: [{ name: "MP4 视频", extensions: ["mp4"] }],
        base64: b64,
      });
      if (!saved.canceled && saved.path) {
        await notifyUser(lukit, "MP4 视频已保存", sizeText, settings.showNotification);
      }
      return;
    }

    const gifBytes = await wasmEncodeGif(gifWidth, gifHeight, gifFrames);
    const b64 = uint8ToBase64(gifBytes);
    const fileName = buildTimestampName(`${settings.filePrefix}_GIF`, "gif");
    const sizeText = `${gifFrames.length} 帧 · ${(gifBytes.byteLength / 1024).toFixed(1)} KB`;

    if (action === "save") {
      const saved = await lukit.dialog.saveFile({
        title: "保存 GIF 动图",
        defaultName: fileName,
        filters: [{ name: "GIF 动图", extensions: ["gif"] }],
        base64: b64,
      });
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
    const isSaveAction = action === "save" || action === "save-mp4";
    if (!(isSaveAction && /cancel|取消/i.test(msg))) {
      const title =
        action === "save-mp4"
          ? "MP4 保存失败"
          : action === "save"
            ? "GIF 保存失败"
            : "GIF 复制失败";
      await notifyUser(lukit, title, msg, true);
    }
  } finally {
    gifFrames = [];
    gifEncodingLabel = "";
    await closeSelfAndBorder();
  }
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

  // 拖拽手柄区域：按住状态区可自由拖动悬浮条，避免遮挡目标内容
  const dragArea = document.createElement("div");
  dragArea.className = "long-hud-drag";
  dragArea.title = "按住可拖动悬浮条";
  dragArea.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    void lukit.window.startDragging(getSelfLabel()).catch(() => {});
  });

  const dot = document.createElement("span");
  dot.className = "status-dot";
  gifDotEl = dot;
  dragArea.appendChild(dot);

  statEl = document.createElement("span");
  statEl.className = "live-hud-stat";
  statEl.textContent = "长截图 · 准备中...";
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

  if (hudMode === "gif") {
    bar.classList.add("is-gif");
    dot.classList.add("is-gif");
    gifBtnStart = mkBtn("开始录制", "confirm", () => void beginGifRecording());
    gifBtnPause = mkBtn("暂停", "", () => toggleGifPause());
    gifBtnSaveMp4 = mkBtn("保存 MP4", "", () => void finishGifRecording("save-mp4"));
    gifBtnSave = mkBtn("保存 GIF", "", () => void finishGifRecording("save"));
    gifBtnCopy = mkBtn("复制 GIF", "confirm", () => void finishGifRecording("copy"));
    mkBtn("取消", "danger", () => void closeSelfAndBorder());
    updateGifHudUi();
  } else {
    btnVert = mkBtn("竖向", "active", () => resetStitchBuffer("vertical"));
    btnHoriz = mkBtn("横向", "", () => resetStitchBuffer("horizontal"));
    longBtnStart = mkBtn("开始长截图", "confirm", () => void beginLongCapture());
    btnAuto = mkBtn("自动滚", "", () => {
      longAutoScroll = !longAutoScroll;
      if (longAutoScroll) {
        longAutoPositioned = false;
        isHoveringHud = false;
      }
      updateStatUi();
      if (longActive && !longFinishing && longStatus === "capturing") {
        if (longTimer) {
          window.clearTimeout(longTimer);
          longTimer = null;
        }
        longTimer = window.setTimeout(() => void runLongStep(), 60);
      }
    });
    longBtnSave = mkBtn("保存", "", () => void finishLongCapture("save"));
    longBtnCopy = mkBtn("复制", "confirm", () => void finishLongCapture("copy"));
    mkBtn("取消", "danger", () => void closeSelfAndBorder());
    updateStatUi();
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

  buildHudBar();

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void closeSelfAndBorder();
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (hudMode === "gif") {
          if (gifStatus === "ready") void beginGifRecording();
          else if (gifStatus === "recording" || gifStatus === "paused") void finishGifRecording("copy");
        } else {
          if (longStatus === "ready") void beginLongCapture();
          else void finishLongCapture("copy");
        }
      } else if (e.code === "Space" && hudMode === "gif" && (gifStatus === "recording" || gifStatus === "paused")) {
        e.preventDefault();
        toggleGifPause();
      }
    },
    true
  );

  lukit.onWindowMessage((ev) => {
    if (!longActive) return;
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
      if (hudMode === "gif" && gifStatus === "ready") {
        void beginGifRecording();
      } else if (hudMode === "long" && longStatus === "ready") {
        void beginLongCapture();
      }
      return;
    }

    const editableNow =
      (hudMode === "gif" && gifStatus === "ready") ||
      (hudMode === "long" && longStatus === "ready");
    if (
      editableNow &&
      payload.type === "frame-moved" &&
      typeof payload.physicalX === "number" &&
      typeof payload.physicalY === "number"
    ) {
      syncHudPositionFromFrame(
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

  // 确保控制条本身绝不穿透
  await lukit.window.setIgnoreCursorEvents(false, getSelfLabel()).catch(() => {});

  longActive = true;
  void openLongFrameWindow(absRect);

  if (hudMode === "gif") {
    updateGifHudUi();
  } else {
    updateStatUi();
  }
}

void boot();
