import type { LukitClient } from "@taolito/lukit-plugin-sdk";
import {
  encodeFramesToMp4,
  isMp4EncodingSupported,
  type RecordedRawFrame,
} from "../mp4-encoder";
import {
  buildTimestampName,
  bytesToBase64,
  notifyUser,
  type PluginSettings,
} from "../sdk";
import { wasmEncodeGif } from "../wasm-bridge";
import { captureRegionRawRgbaAbs } from "./capture";
import type { BorderFrameController } from "./frame-window";
import type { AbsRect } from "./geometry";

const MAX_RECORD_FRAMES = 360;

export interface RecorderUiEls {
  statEl: HTMLSpanElement;
  dotEl: HTMLSpanElement;
  btnStart: HTMLButtonElement;
  btnPause: HTMLButtonElement;
  btnSaveMp4: HTMLButtonElement;
  btnSaveGif: HTMLButtonElement;
  btnCopyGif: HTMLButtonElement;
}

export interface RecorderControllerDeps {
  lukit: LukitClient;
  frameCtrl: BorderFrameController;
  getSettings: () => PluginSettings | undefined;
  getRect: () => AbsRect;
  isAlive: () => boolean;
  closeAll: () => Promise<void>;
}

export interface RecorderController {
  bindUi: (els: RecorderUiEls) => void;
  isReady: () => boolean;
  isActiveRecordingOrPaused: () => boolean;
  updateUi: () => void;
  begin: () => Promise<void>;
  togglePause: () => void;
  finish: (action: "copy" | "save" | "save-mp4") => Promise<void>;
  stop: () => void;
}

export function createRecorderController(deps: RecorderControllerDeps): RecorderController {
  let status: "ready" | "recording" | "paused" | "encoding" = "ready";
  let reachedLimit = false;
  let encodingLabel = "";
  let frames: RecordedRawFrame[] = [];
  let width = 0;
  let height = 0;
  let elapsedMs = 0;
  let segmentStartTime = 0;
  let intervalMs = 100;
  let nominalDelayCs = 10;
  let timer: number | null = null;
  let inFlightTick: Promise<void> | null = null;
  let finishing = false;

  let ui: RecorderUiEls | null = null;

  function getActiveElapsedMs(): number {
    if (status === "recording" && segmentStartTime > 0) {
      return elapsedMs + Math.max(0, Date.now() - segmentStartTime);
    }
    return elapsedMs;
  }

  function clearTickTimer(): void {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  }

  function updateUi(): void {
    if (!ui) return;
    if (status === "ready") {
      const fps = deps.getSettings()?.gifFps || 10;
      const rect = deps.getRect();
      ui.statEl.textContent = `录制 · 就绪 ${rect.w}×${rect.h} (${fps}fps)`;
    } else if (status === "recording") {
      ui.statEl.textContent = `录制中 · ${(getActiveElapsedMs() / 1000).toFixed(1)}s · ${frames.length} 帧`;
    } else if (status === "paused") {
      const prefix = reachedLimit ? "已达上限" : "已暂停";
      ui.statEl.textContent = `${prefix} · ${(getActiveElapsedMs() / 1000).toFixed(1)}s · ${frames.length} 帧`;
    } else {
      ui.statEl.textContent = encodingLabel || `编码中 (${frames.length} 帧)...`;
    }

    ui.dotEl.classList.toggle("is-paused", status === "paused");
    const showActiveBtns = status === "recording" || status === "paused";
    ui.btnStart.style.display = status === "ready" ? "" : "none";
    ui.btnPause.style.display = showActiveBtns && !reachedLimit ? "" : "none";
    ui.btnPause.textContent = status === "paused" ? "继续" : "暂停";
    ui.btnPause.classList.toggle("active", status === "paused");
    ui.btnSaveMp4.style.display = showActiveBtns && isMp4EncodingSupported() ? "" : "none";
    ui.btnSaveGif.style.display = showActiveBtns ? "" : "none";
    ui.btnCopyGif.style.display = showActiveBtns ? "" : "none";
  }

  async function captureOneFrame(): Promise<void> {
    if (status !== "recording" || !deps.isAlive() || finishing) return;
    try {
      const frame = await captureRegionRawRgbaAbs(deps.lukit, deps.getRect());
      if (status !== "recording" || !deps.isAlive() || finishing) return;
      if (frames.length === 0) {
        width = frame.w;
        height = frame.h;
      }
      if (frame.w === width && frame.h === height) {
        frames.push({
          rgba: frame.rgba,
          delayCs: nominalDelayCs,
          timestampMs: getActiveElapsedMs(),
        });
      }
      if (frames.length >= MAX_RECORD_FRAMES) {
        elapsedMs += Math.max(0, Date.now() - segmentStartTime);
        segmentStartTime = 0;
        status = "paused";
        reachedLimit = true;
      }
      updateUi();
    } catch {
      // ignore single frame drop
    }
  }

  async function runTick(): Promise<void> {
    clearTickTimer();
    if (status !== "recording" || !deps.isAlive() || finishing || inFlightTick) return;
    const tickStart = performance.now();
    const p = captureOneFrame();
    inFlightTick = p;
    try {
      await p;
    } finally {
      if (inFlightTick === p) inFlightTick = null;
    }
    if (status === "recording" && deps.isAlive() && !finishing && frames.length < MAX_RECORD_FRAMES) {
      // 扣除抓帧本身耗时，按真实目标 FPS 节拍触发下一帧（避免 15fps 退化成 ~10fps）
      const nextDelay = Math.max(4, Math.round(intervalMs - (performance.now() - tickStart)));
      timer = window.setTimeout(() => void runTick(), nextDelay);
    }
  }

  async function begin(): Promise<void> {
    if (status !== "ready" || finishing) return;
    const lockedRect = await deps.frameCtrl.transitionToRecordingBorder();
    if (!deps.isAlive() || finishing) return;

    status = "recording";
    reachedLimit = false;
    frames = [];
    width = lockedRect.w;
    height = lockedRect.h;
    elapsedMs = 0;
    segmentStartTime = Date.now();
    const fps = Math.max(4, Math.min(20, deps.getSettings()?.gifFps || 10));
    intervalMs = Math.round(1000 / fps);
    nominalDelayCs = Math.max(4, Math.round(intervalMs / 10));
    updateUi();
    void runTick();
  }

  function togglePause(): void {
    if (finishing || !deps.isAlive() || reachedLimit) return;
    if (status === "recording") {
      elapsedMs += Math.max(0, Date.now() - segmentStartTime);
      segmentStartTime = 0;
      status = "paused";
      clearTickTimer();
      updateUi();
    } else if (status === "paused") {
      status = "recording";
      segmentStartTime = Date.now();
      updateUi();
      void runTick();
    }
  }

  /** 按真实采集时间戳差值回填每帧 GIF 停留时长，保证导出 GIF 播放速度与真实录制一致 */
  function computeRealGifFrames(): Array<{ rgba: Uint8ClampedArray; delayCs: number }> {
    return frames.map((f, i) => {
      let delayCs = nominalDelayCs;
      if (i + 1 < frames.length) {
        const dtMs = frames[i + 1].timestampMs - f.timestampMs;
        if (dtMs > 0) {
          delayCs = Math.max(2, Math.min(200, Math.round(dtMs / 10)));
        }
      }
      return { rgba: f.rgba, delayCs };
    });
  }

  async function finish(action: "copy" | "save" | "save-mp4"): Promise<void> {
    if ((status !== "recording" && status !== "paused") || finishing) return;
    if (status === "recording" && segmentStartTime > 0) {
      elapsedMs += Math.max(0, Date.now() - segmentStartTime);
      segmentStartTime = 0;
    }
    finishing = true;
    status = "encoding";
    clearTickTimer();
    encodingLabel =
      action === "save-mp4"
        ? `MP4 编码中 (0/${frames.length} 帧)...`
        : `GIF 编码中 (${frames.length} 帧)...`;
    updateUi();

    await deps.frameCtrl.closeAll();
    if (inFlightTick) {
      await inFlightTick.catch(() => {});
    }

    const settings = deps.getSettings();
    const filePrefix = settings?.filePrefix || "Screenshot";
    const showNotif = settings?.showNotification ?? true;

    try {
      if (frames.length === 0) return;

      if (action === "save-mp4") {
        const fps = Math.max(4, Math.min(20, settings?.gifFps || 10));
        const mp4Bytes = await encodeFramesToMp4(width, height, frames, fps, (encoded, total) => {
          encodingLabel = `MP4 编码中 (${encoded}/${total} 帧)...`;
          updateUi();
        });
        const b64 = await bytesToBase64(mp4Bytes, "video/mp4");
        const fileName = buildTimestampName(`${filePrefix}_Video`, "mp4");
        const sizeText = `${frames.length} 帧 · ${(mp4Bytes.byteLength / 1024).toFixed(1)} KB`;
        const saved = await deps.lukit.dialog.saveFile({
          title: "保存 MP4 视频",
          defaultName: fileName,
          filters: [{ name: "MP4 视频", extensions: ["mp4"] }],
          base64: b64,
        });
        if (!saved.canceled && saved.path) {
          await notifyUser(deps.lukit, "MP4 视频已保存", sizeText, showNotif);
        }
        return;
      }

      const gifBytes = await wasmEncodeGif(width, height, computeRealGifFrames());
      const b64 = await bytesToBase64(gifBytes, "image/gif");
      const fileName = buildTimestampName(`${filePrefix}_GIF`, "gif");
      const sizeText = `${frames.length} 帧 · ${(gifBytes.byteLength / 1024).toFixed(1)} KB`;

      if (action === "save") {
        const saved = await deps.lukit.dialog.saveFile({
          title: "保存 GIF 动图",
          defaultName: fileName,
          filters: [{ name: "GIF 动图", extensions: ["gif"] }],
          base64: b64,
        });
        if (!saved.canceled && saved.path) {
          await notifyUser(deps.lukit, "GIF 已保存", sizeText, showNotif);
        }
      } else {
        await deps.lukit.clipboard.writeImageFile({ base64: b64, fileName });
        await notifyUser(deps.lukit, "GIF 已复制到剪贴板", `${fileName}（${sizeText}）`, showNotif);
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
        await notifyUser(deps.lukit, title, msg, true);
      }
    } finally {
      frames = [];
      encodingLabel = "";
      await deps.closeAll();
    }
  }

  return {
    bindUi(els) {
      ui = els;
      updateUi();
    },
    isReady: () => status === "ready",
    isActiveRecordingOrPaused: () => status === "recording" || status === "paused",
    updateUi,
    begin,
    togglePause,
    finish,
    stop: clearTickTimer,
  };
}
