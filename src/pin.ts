import {
  getLukit,
  getSelfLabel as getWindowSelfLabel,
  syncTheme,
  loadSettings,
  buildTimestampName,
  canvasToPngDataUrl,
  renderTextToImageDataUrl,
  openPinWindow,
  extractPinInstanceId,
  loadPinRuntimeState,
  savePinRuntimeState,
  setPluginWindowPinned,
} from "./sdk";
import { smartOcrRecognize } from "./ocr";
import { registerTrayMenuClickHandler, syncTrayMenu } from "./tray-menu";

const lukit = getLukit({ bindEscapeKey: false });
const PIN_GLOW_PAD_CSS = 14;

function getSelfLabel(): string | undefined {
  return getWindowSelfLabel(lukit);
}

function getGlowPadPhys(): number {
  return Math.round(PIN_GLOW_PAD_CSS * (window.devicePixelRatio || 1));
}

interface PinState {
  blobKey: string;
  dataUrl: string;
  naturalWidth: number;
  naturalHeight: number;
  zoom: number;
  opacity: number;
  ignoreCursor: boolean;
  ocrVisible: boolean;
}

const state: PinState = {
  blobKey: "",
  dataUrl: "",
  naturalWidth: 400,
  naturalHeight: 300,
  zoom: 1,
  opacity: 1,
  ignoreCursor: false,
  ocrVisible: false,
};

let hudTimer: number | null = null;

function showHud(text: string): void {
  const hud = document.getElementById("pin-hud");
  if (!hud) return;
  hud.textContent = text;
  hud.classList.add("visible");
  if (hudTimer) window.clearTimeout(hudTimer);
  hudTimer = window.setTimeout(() => hud.classList.remove("visible"), 1400);
}

function parseEntryParams(): URLSearchParams {
  const merged = new URLSearchParams();
  if (window.location.search.length > 1) {
    new URLSearchParams(window.location.search.slice(1)).forEach((v, k) => merged.set(k, v));
  }
  if (window.location.hash.length > 1) {
    new URLSearchParams(window.location.hash.slice(1)).forEach((v, k) => merged.set(k, v));
  }
  return merged;
}

function extractKeyFromLabel(label?: string | null): string {
  return extractPinInstanceId(label) ?? "";
}

async function loadPinImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("无法加载贴图图片"));
    img.src = dataUrl;
  });
}

async function imageToCanvas(dataUrl: string): Promise<HTMLCanvasElement> {
  const img = await loadPinImage(dataUrl);
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext("2d");
  if (!ctx) throw new Error("Canvas context unavailable");
  ctx.drawImage(img, 0, 0);
  return c;
}

function updateImageElement(): void {
  const img = document.getElementById("pin-img") as HTMLImageElement | null;
  if (img) img.src = state.dataUrl;
}

async function applyZoom(nextZoom: number): Promise<void> {
  const clamped = Math.min(5, Math.max(0.2, Math.round(nextZoom * 20) / 20));
  state.zoom = clamped;
  const padPhys = getGlowPadPhys();
  const targetW = Math.max(24, Math.round(state.naturalWidth * state.zoom)) + padPhys * 2;
  const targetH = Math.max(24, Math.round(state.naturalHeight * state.zoom)) + padPhys * 2;
  try {
    await lukit.window.setBounds({
      label: getSelfLabel(),
      width: targetW,
      height: targetH,
      unit: "physical",
    });
  } catch {
    // ignore
  }
  showHud(`缩放 ${Math.round(state.zoom * 100)}%`);
}

async function applyOpacity(nextOpacity: number): Promise<void> {
  const clamped = Math.min(1, Math.max(0.15, Math.round(nextOpacity * 20) / 20));
  state.opacity = clamped;
  try {
    await lukit.window.setOpacity(clamped, getSelfLabel());
  } catch {
    document.documentElement.style.opacity = String(clamped);
  }
  showHud(`透明度 ${Math.round(clamped * 100)}%`);
}

async function rotate90(): Promise<void> {
  if (!state.dataUrl) return;
  const img = await loadPinImage(state.dataUrl);
  const c = document.createElement("canvas");
  c.width = img.naturalHeight;
  c.height = img.naturalWidth;
  const ctx = c.getContext("2d");
  if (!ctx) return;
  ctx.translate(c.width, 0);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(img, 0, 0);
  state.naturalWidth = c.width;
  state.naturalHeight = c.height;
  state.dataUrl = await canvasToPngDataUrl(c);
  updateImageElement();
  clearOcrLayer();
  await applyZoom(state.zoom);
  showHud("顺时针旋转 90°");
}

async function flipH(): Promise<void> {
  if (!state.dataUrl) return;
  const img = await loadPinImage(state.dataUrl);
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  const ctx = c.getContext("2d");
  if (!ctx) return;
  ctx.translate(c.width, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(img, 0, 0);
  state.dataUrl = await canvasToPngDataUrl(c);
  updateImageElement();
  clearOcrLayer();
  showHud("水平镜像");
}

function clearOcrLayer(): void {
  state.ocrVisible = false;
  const layer = document.getElementById("pin-ocr-layer");
  if (layer) layer.innerHTML = "";
}

async function toggleOcrOverlay(): Promise<void> {
  const layer = document.getElementById("pin-ocr-layer");
  if (!layer || !state.dataUrl) return;
  if (state.ocrVisible) {
    clearOcrLayer();
    showHud("已隐藏 OCR 划词层");
    return;
  }
  showHud("正在离线识别文字...");
  try {
    const canvas = await imageToCanvas(state.dataUrl);
    const res = await smartOcrRecognize(lukit, canvas);
    layer.innerHTML = "";
    const w = res.width || state.naturalWidth || 1;
    const h = res.height || state.naturalHeight || 1;
    for (const line of res.lines) {
      const box = document.createElement("div");
      box.className = "pin-ocr-box";
      box.style.left = `${(line.bounds.x / w) * 100}%`;
      box.style.top = `${(line.bounds.y / h) * 100}%`;
      box.style.width = `${(line.bounds.width / w) * 100}%`;
      box.style.height = `${(line.bounds.height / h) * 100}%`;
      box.textContent = line.text;
      box.title = "拖选文字或双击复制本行";
      box.addEventListener("dblclick", async (e) => {
        e.stopPropagation();
        await lukit.clipboard.write(line.text);
        showHud("已复制该行文字");
      });
      layer.appendChild(box);
    }
    state.ocrVisible = true;
    showHud(
      res.lines.length > 0
        ? `识别完成：${res.lines.length} 行（可划选或双击复制）`
        : "未检测到文字"
    );
  } catch (err) {
    showHud(`OCR 失败: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function saveAs(): Promise<void> {
  const settings = await loadSettings(lukit);
  try {
    const res = await lukit.dialog.saveFile({
      title: "保存贴图",
      defaultName: buildTimestampName(settings.filePrefix, "png"),
      filters: [{ name: "PNG 图像", extensions: ["png"] }],
      dataUrl: state.dataUrl,
    });
    if (!res.canceled && res.path) {
      showHud("已保存贴图");
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/cancel|取消/i.test(msg)) {
      showHud(`保存失败: ${msg}`);
    }
  }
}

async function copyBitmap(): Promise<void> {
  await lukit.clipboard.writeImage({ dataUrl: state.dataUrl });
  showHud("已复制图片");
}

async function copyAsFile(): Promise<void> {
  const settings = await loadSettings(lukit);
  const fileName = buildTimestampName(settings.filePrefix, "png");
  await lukit.clipboard.writeImageFile({ dataUrl: state.dataUrl, fileName });
  showHud("已复制为图片文件");
}

async function syncSelfPassthroughRuntime(ignoreCursor: boolean): Promise<void> {
  const selfLabel = getSelfLabel();
  if (!selfLabel) return;
  const runtime = await loadPinRuntimeState(lukit);
  const nextSet = new Set(runtime.passthroughLabels);
  if (ignoreCursor) {
    nextSet.add(selfLabel);
  } else {
    nextSet.delete(selfLabel);
  }
  runtime.passthroughLabels = Array.from(nextSet);
  await savePinRuntimeState(lukit, runtime);
}

async function hidePin(): Promise<void> {
  const selfLabel = getSelfLabel();
  if (!selfLabel) return;
  const runtime = await loadPinRuntimeState(lukit);
  const b = await lukit.window.getBounds(selfLabel).catch(() => null);
  if (b) {
    runtime.hiddenPins[selfLabel] = {
      x: b.physicalX,
      y: b.physicalY,
      width: Math.max(24, b.physicalWidth),
      height: Math.max(24, b.physicalHeight),
      ignoreCursor: state.ignoreCursor,
    };
    await savePinRuntimeState(lukit, runtime);
  }
  await lukit.window.hide({ target: "plugin", label: selfLabel }).catch(() => {});
}

async function closePin(): Promise<void> {
  const selfLabel = getSelfLabel();
  if (selfLabel) {
    const runtime = await loadPinRuntimeState(lukit);
    runtime.passthroughLabels = runtime.passthroughLabels.filter((l) => l !== selfLabel);
    delete runtime.hiddenPins[selfLabel];
    await savePinRuntimeState(lukit, runtime);
  }
  if (state.blobKey) {
    await lukit.storage.deleteBlob(state.blobKey).catch(() => {});
  }
  await lukit.window.close(selfLabel);
}

async function openContextMenu(): Promise<void> {
  try {
    const selectedText = (window.getSelection()?.toString() || "").trim();
    const res = await lukit.window.showContextMenu([
      ...(selectedText ? [{ id: "pin-selected-text", label: "选中文字转图片贴图" }] : []),
      { id: "copy", label: "复制图片 (Ctrl+C)" },
      { id: "copy-file", label: "复制为文件 (Ctrl+Shift+C)" },
      { id: "save", label: "另存为... (Ctrl+S)" },
      { id: "sep-1", separator: true },
      { id: "ocr", label: state.ocrVisible ? "隐藏 OCR 划词层 (O)" : "贴图内 OCR 识字 (O)" },
      { id: "rotate", label: "顺时针旋转 90° (R)" },
      { id: "flip", label: "水平镜像 (H)" },
      { id: "reset", label: "重置 100% 大小 (0)" },
      { id: "sep-2", separator: true },
      { id: "op-100", label: "透明度 100%" },
      { id: "op-75", label: "透明度 75%" },
      { id: "op-45", label: "透明度 45%" },
      { id: "ghost", label: state.ignoreCursor ? "关闭鼠标穿透" : "鼠标穿透模式" },
      { id: "hide", label: "隐藏贴图" },
      { id: "sep-3", separator: true },
      { id: "close", label: "关闭贴图 (Esc)" },
    ], { label: getSelfLabel() });
    const id = res?.selectedId;
    if (id === "pin-selected-text" && selectedText) {
      const rendered = renderTextToImageDataUrl(selectedText);
      await openPinWindow(lukit, {
        dataUrl: rendered.dataUrl,
        width: rendered.width,
        height: rendered.height,
        unit: "css",
      });
      showHud("已将选中文字钉到前台");
    } else if (id === "copy") await copyBitmap();
    else if (id === "copy-file") await copyAsFile();
    else if (id === "save") await saveAs();
    else if (id === "ocr") await toggleOcrOverlay();
    else if (id === "rotate") await rotate90();
    else if (id === "flip") await flipH();
    else if (id === "reset") await applyZoom(1);
    else if (id === "op-100") await applyOpacity(1);
    else if (id === "op-75") await applyOpacity(0.75);
    else if (id === "op-45") await applyOpacity(0.45);
    else if (id === "ghost") {
      state.ignoreCursor = !state.ignoreCursor;
      await setPluginWindowPinned(lukit, getSelfLabel(), true);
      await lukit.window.setIgnoreCursorEvents(state.ignoreCursor, getSelfLabel());
      await syncSelfPassthroughRuntime(state.ignoreCursor);
      showHud(state.ignoreCursor ? "已开启鼠标穿透" : "已关闭鼠标穿透");
    } else if (id === "hide") {
      await hidePin();
    } else if (id === "close") {
      await closePin();
    }
  } catch {
    // ignore
  }
}

async function init(): Promise<void> {
  await syncTheme(lukit);
  const root = document.getElementById("pin-root");
  if (!root) return;

  const params = parseEntryParams();
  const winCtx = lukit.getWindowContext();
  state.blobKey =
    params.get("key") ||
    extractKeyFromLabel(winCtx.label) ||
    (winCtx.featureCode && winCtx.featureCode !== "pin" ? winCtx.featureCode : "");
  const initW = Number(params.get("w")) || 400;
  const initH = Number(params.get("h")) || 300;
  const initX = params.has("x") ? Number(params.get("x")) : undefined;
  const initY = params.has("y") ? Number(params.get("y")) : undefined;
  state.naturalWidth = initW;
  state.naturalHeight = initH;

  // Snap to exact 1:1 physical pixels on any monitor/DPI (offsetting by transparent glow halo so image stays pixel-aligned)
  try {
    const selfLabel = getSelfLabel();
    const padPhys = getGlowPadPhys();
    await lukit.window.setBounds({
      label: selfLabel,
      ...(initX !== undefined && Number.isFinite(initX) ? { x: initX - padPhys } : {}),
      ...(initY !== undefined && Number.isFinite(initY) ? { y: initY - padPhys } : {}),
      width: Math.max(24, initW) + padPhys * 2,
      height: Math.max(24, initH) + padPhys * 2,
      unit: "physical",
    });
    await lukit.window.setAlwaysOnTop(true, { label: selfLabel, aboveTaskbar: true }).catch(() => {});
    await setPluginWindowPinned(lukit, selfLabel, true);
  } catch {
    // ignore
  }

  if (state.blobKey) {
    const blob = await lukit.storage.readBlob(state.blobKey);
    if (blob.exists && blob.base64) {
      state.dataUrl = blob.base64.startsWith("data:")
        ? blob.base64
        : `data:image/png;base64,${blob.base64}`;
    }
  }

  root.innerHTML = `
    <div class="pin-frame">
      <img id="pin-img" class="pin-image" src="${state.dataUrl}" alt="贴图" />
      <div id="pin-ocr-layer" class="pin-ocr-layer"></div>
    </div>
    <div id="pin-hud" class="pin-hud"></div>
  `;

  const imgEl = document.getElementById("pin-img") as HTMLImageElement | null;
  if (imgEl) {
    imgEl.onload = () => {
      if (imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
        const initRatio = initW > 0 ? initW / imgEl.naturalWidth : 1;
        state.naturalWidth = imgEl.naturalWidth;
        state.naturalHeight = imgEl.naturalHeight;
        if (Number.isFinite(initRatio) && initRatio >= 0.2 && initRatio <= 5) {
          state.zoom = Math.round(initRatio * 20) / 20;
        }
      }
    };
  }

  lukit.onLifecycle((ev) => {
    if (ev.state === "shown") {
      void setPluginWindowPinned(lukit, getSelfLabel(), true);
    }
  });

  lukit.onWindowMessage((ev) => {
    const payload = ev?.payload as { type?: string; ignoreCursor?: boolean } | null;
    if (payload && payload.type === "pin-set-passthrough" && typeof payload.ignoreCursor === "boolean") {
      state.ignoreCursor = payload.ignoreCursor;
      showHud(state.ignoreCursor ? "已开启鼠标穿透" : "已解除鼠标穿透");
    }
  });

  window.addEventListener("lukit:window-opacity", (ev: Event) => {
    const detail = (ev as CustomEvent<{ opacity: number }>).detail;
    if (detail && typeof detail.opacity === "number") {
      state.opacity = detail.opacity;
    }
  });

  root.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement)?.classList.contains("pin-ocr-box")) return;
    void lukit.window.startDragging(getSelfLabel());
  });

  root.addEventListener("dblclick", (e) => {
    if ((e.target as HTMLElement)?.classList.contains("pin-ocr-box")) return;
    void closePin();
  });

  root.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    void openContextMenu();
  });

  window.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const step = e.deltaY < 0 ? 0.1 : -0.1;
      if (e.ctrlKey) {
        void applyOpacity(state.opacity + step);
      } else {
        void applyZoom(state.zoom + step);
      }
    },
    { passive: false }
  );

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      void closePin();
    } else if (e.key.toLowerCase() === "r") {
      void rotate90();
    } else if (e.key.toLowerCase() === "h") {
      void flipH();
    } else if (e.key.toLowerCase() === "o") {
      void toggleOcrOverlay();
    } else if (e.key === "0") {
      void applyZoom(1);
    } else if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "c") {
      e.preventDefault();
      void copyAsFile();
    } else if (e.ctrlKey && e.key.toLowerCase() === "c") {
      e.preventDefault();
      void copyBitmap();
    } else if (e.ctrlKey && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void saveAs();
    }
  });
}

registerTrayMenuClickHandler(lukit);
void syncTrayMenu(lukit).catch(() => {});
void init();
