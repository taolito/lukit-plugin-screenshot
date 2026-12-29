import {
  createLukitClient,
  type DesktopWindowInfo,
  type ElementRectInfo,
  type LukitClient,
} from "@taolito/lukit-plugin-sdk";

export type ColorFormat = "HEX" | "RGB" | "HSL";

export interface PluginSettings {
  colorFormat: ColorFormat;
  quickSaveDirId: string | null;
  quickSaveDirPath: string | null;
  filePrefix: string;
  gifFps: 10 | 15;
  longScrollDeltaY: number;
  longScrollIntervalMs: number;
  autoCopyAfterPin: boolean;
  showNotification: boolean;
  smartSnapWindows: boolean;
  smartSnapElements: boolean;
  ocrAutoCopyAndClose: boolean;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  colorFormat: "HEX",
  quickSaveDirId: null,
  quickSaveDirPath: null,
  filePrefix: "Screenshot",
  gifFps: 10,
  longScrollDeltaY: -360,
  longScrollIntervalMs: 320,
  autoCopyAfterPin: false,
  showNotification: true,
  smartSnapWindows: true,
  smartSnapElements: true,
  ocrAutoCopyAndClose: false,
};

export interface DisplayBounds {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor: number;
  isPrimary: boolean;
}

export interface CaptureSessionPayload {
  sessionId: string;
  frameId: string;
  frameUrl: string;
  width: number;
  height: number;
  virtualX: number;
  virtualY: number;
  scaleFactor: number;
  displays: DisplayBounds[];
  windows: DesktopWindowInfo[];
  /** P0-1 抓屏同步返回的物理光标坐标 */
  cursor?: { x: number; y: number } | null;
  /** P0-1 抓屏并行探测的零遮罩初始悬停 UI 元素（含祖先链与兄弟节点） */
  initialElement?: ElementRectInfo | null;
  /** P0-1/P1 宿主是否已在后台预热内存空间索引（IndexedUiSnapshot） */
  uiSnapshotPreloading?: boolean;
  mode: "capture" | "ocr" | "long" | "gif";
  createdAt: number;
}

let cachedClient: LukitClient | null = null;

export function getSelfLabel(lukit: LukitClient): string | undefined {
  return lukit.getWindowContext().label || undefined;
}

export function getLukit(opts?: { bindEscapeKey?: boolean }): LukitClient {
  if (!cachedClient) {
    cachedClient = createLukitClient({
      defaultTimeoutMs: 60000,
      bindEscapeKey: opts?.bindEscapeKey ?? false,
    });
  }
  return cachedClient;
}

export async function syncTheme(lukit: LukitClient): Promise<void> {
  try {
    const info = await lukit.theme.get();
    const resolved = info.resolvedTheme === "light" ? "light" : "dark";
    document.documentElement.setAttribute("data-resolved-theme", resolved);
  } catch {
    document.documentElement.setAttribute("data-resolved-theme", "dark");
  }
}

export async function loadSettings(lukit: LukitClient): Promise<PluginSettings> {
  try {
    const data = await lukit.fs.read();
    const saved = (data?.settings ?? {}) as Partial<PluginSettings>;
    return { ...DEFAULT_SETTINGS, ...saved };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(
  lukit: LukitClient,
  patch: Partial<PluginSettings>
): Promise<PluginSettings> {
  let existing: Record<string, unknown> = {};
  try {
    existing = (await lukit.fs.read()) ?? {};
  } catch {
    existing = {};
  }
  const current: PluginSettings = {
    ...DEFAULT_SETTINGS,
    ...((existing.settings ?? {}) as Partial<PluginSettings>),
  };
  const next: PluginSettings = { ...current, ...patch };
  try {
    await lukit.fs.write({ ...existing, settings: next });
  } catch {
    // ignore storage errors in preview environments
  }
  return next;
}

export function buildTimestampName(prefix: string, ext: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(
    now.getHours()
  )}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const safePrefix = (prefix || "Screenshot").replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5]/g, "_");
  return `${safePrefix}_${stamp}.${ext}`;
}

/** 使用 Chromium 原生 FileReader 将 Blob 异步编码为 Base64，避免大体积 PNG/GIF/MP4 在 JS 堆做 O(N²) 字符串拼接 */
export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const str = typeof reader.result === "string" ? reader.result : "";
      const comma = str.indexOf(",");
      resolve(comma >= 0 ? str.slice(comma + 1) : str);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Blob Base64 编码失败"));
    reader.readAsDataURL(blob);
  });
}

export function bytesToBase64(bytes: Uint8Array, mime = "application/octet-stream"): Promise<string> {
  const view =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes.buffer as ArrayBuffer)
      : bytes.slice().buffer;
  return blobToBase64(new Blob([view], { type: mime }));
}

export function decodeBase64Utf8(b64: string): string {
  const clean = b64.includes(",") ? b64.split(",")[1] : b64;
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export async function notifyUser(
  lukit: LukitClient,
  title: string,
  body: string,
  enabled = true
): Promise<void> {
  if (!enabled) return;
  try {
    await lukit.notification.send({ title, body });
  } catch {
    // ignore
  }
}

export function renderTextToImageDataUrl(rawText: string): {
  dataUrl: string;
  width: number;
  height: number;
} {
  const text = rawText.replace(/\r\n/g, "\n").trim();
  const isLight = document.documentElement.getAttribute("data-resolved-theme") === "light";
  const dpr = Math.max(2, Math.min(3, Math.ceil(window.devicePixelRatio || 2)));
  const fontSize = 15;
  const lineHeight = 23;
  const padX = 20;
  const padY = 16;
  const maxContentW = 680;
  const minContentW = 160;
  const maxLines = 220;
  const font = `500 ${fontSize}px "Segoe UI Variable", "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif`;

  const measureCanvas = document.createElement("canvas");
  const mctx = measureCanvas.getContext("2d")!;
  mctx.font = font;

  const wrapped: string[] = [];
  let maxMeasuredW = 0;

  for (const para of text.split("\n")) {
    if (wrapped.length >= maxLines) break;
    if (para.length === 0) {
      wrapped.push("");
      continue;
    }
    let line = "";
    for (const ch of Array.from(para)) {
      const test = line + ch;
      const w = mctx.measureText(test).width;
      if (w > maxContentW && line.length > 0) {
        wrapped.push(line);
        maxMeasuredW = Math.max(maxMeasuredW, mctx.measureText(line).width);
        line = ch;
        if (wrapped.length >= maxLines) break;
      } else {
        line = test;
      }
    }
    if (line && wrapped.length < maxLines) {
      wrapped.push(line);
      maxMeasuredW = Math.max(maxMeasuredW, mctx.measureText(line).width);
    }
  }
  const totalParas = text.split("\n").length;
  if (wrapped.length >= maxLines && totalParas > maxLines) {
    wrapped[wrapped.length - 1] = `…（内容较长，已显示前 ${maxLines} 行）`;
    maxMeasuredW = Math.max(maxMeasuredW, mctx.measureText(wrapped[wrapped.length - 1]).width);
  }
  if (wrapped.length === 0) {
    wrapped.push(" ");
  }

  const cssW = Math.ceil(Math.max(minContentW, Math.min(maxContentW, maxMeasuredW)) + padX * 2);
  const cssH = Math.ceil(wrapped.length * lineHeight + padY * 2);

  const canvas = document.createElement("canvas");
  canvas.width = cssW * dpr;
  canvas.height = cssH * dpr;
  const ctx = canvas.getContext("2d")!;
  ctx.scale(dpr, dpr);

  const r = 10;
  ctx.beginPath();
  ctx.moveTo(r, 0);
  ctx.lineTo(cssW - r, 0);
  ctx.quadraticCurveTo(cssW, 0, cssW, r);
  ctx.lineTo(cssW, cssH - r);
  ctx.quadraticCurveTo(cssW, cssH, cssW - r, cssH);
  ctx.lineTo(r, cssH);
  ctx.quadraticCurveTo(0, cssH, 0, cssH - r);
  ctx.lineTo(0, r);
  ctx.quadraticCurveTo(0, 0, r, 0);
  ctx.closePath();

  ctx.fillStyle = isLight ? "#ffffff" : "#1e222b";
  ctx.fill();
  ctx.lineWidth = 1;
  ctx.strokeStyle = isLight ? "rgba(15, 23, 42, 0.14)" : "rgba(255, 255, 255, 0.14)";
  ctx.stroke();

  ctx.font = font;
  ctx.fillStyle = isLight ? "#141923" : "#f3f5f8";
  ctx.textBaseline = "top";
  for (let i = 0; i < wrapped.length; i++) {
    ctx.fillText(wrapped[i], padX, padY + i * lineHeight + 3);
  }

  return {
    dataUrl: canvas.toDataURL("image/png"),
    width: cssW,
    height: cssH,
  };
}

export async function setPluginWindowPinned(
  lukit: LukitClient,
  label: string | undefined,
  pinned = true
): Promise<void> {
  try {
    const winApi = lukit.window as unknown as {
      setPinned?: (opts: { target: "plugin"; label?: string; pinned: boolean }) => Promise<unknown>;
    };
    const payload = {
      target: "plugin" as const,
      ...(label ? { label } : {}),
      pinned,
    };
    if (typeof winApi.setPinned === "function") {
      await winApi.setPinned(payload);
      return;
    }
    const w = window as unknown as {
      __lukitNativeInvoke?: (action: string, payload?: Record<string, unknown>) => Promise<unknown>;
    };
    if (typeof w.__lukitNativeInvoke === "function") {
      await w.__lukitNativeInvoke("window.setPinned", payload);
    }
  } catch {
    // ignore
  }
}

export interface OpenPinWindowOptions {
  dataUrl: string;
  width: number;
  height: number;
  /** 传入尺寸单位：css 会乘以当前 DPR 转为物理像素；physical 直接按物理像素使用 */
  unit?: "css" | "physical";
  /** 可选指定物理坐标；省略时以当前光标为中心打开 */
  x?: number;
  y?: number;
  /** 可选自动缩放上限（物理像素）；仅在未指定精确坐标时生效 */
  maxPhysW?: number;
  maxPhysH?: number;
  /** 可选缩放因子，用于计算初始逻辑窗口大小 */
  scaleFactor?: number;
}

/** 统一创建置顶贴图窗口（兼容截图贴图、剪贴板图片贴图、文字渲染贴图） */
export async function openPinWindow(
  lukit: LukitClient,
  opts: OpenPinWindowOptions
): Promise<void> {
  const blobKey = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  await lukit.storage.writeBlob({ key: blobKey, dataUrl: opts.dataUrl });

  const sf = opts.scaleFactor || window.devicePixelRatio || 1;
  const isPhys = opts.unit === "physical";
  const hasExplicitPos = opts.x !== undefined && opts.y !== undefined;

  let physW = Math.max(24, Math.round(isPhys ? opts.width : opts.width * sf));
  let physH = Math.max(24, Math.round(isPhys ? opts.height : opts.height * sf));

  if (!hasExplicitPos) {
    const rawW = Math.max(120, physW);
    const rawH = Math.max(60, physH);
    const fitScale = Math.min(1, (opts.maxPhysW ?? 1400) / rawW, (opts.maxPhysH ?? 960) / rawH);
    physW = Math.max(60, Math.round(rawW * fitScale));
    physH = Math.max(40, Math.round(rawH * fitScale));
  }

  let px = opts.x;
  let py = opts.y;
  if (px === undefined || py === undefined) {
    const cursorInfo = await lukit.screen.getCursor().catch(() => ({ cursor: null }));
    if (cursorInfo.cursor) {
      px = Math.round(cursorInfo.cursor.x - physW / 2);
      py = Math.round(cursorInfo.cursor.y - physH / 2);
    }
  }

  const hashParams = new URLSearchParams({
    key: blobKey,
    w: String(physW),
    h: String(physH),
    ...(px !== undefined && py !== undefined ? { x: String(px), y: String(py) } : {}),
  });

  const opened = await lukit.window.open({
    pageId: "pin",
    instanceId: blobKey,
    entry: `pin.html#${hashParams.toString()}`,
    mode: "custom",
    ...(hasExplicitPos
      ? {
          width: Math.max(24, Math.round(physW / sf)) + 28,
          height: Math.max(24, Math.round(physH / sf)) + 28,
        }
      : {}),
    transparent: true,
    decorations: false,
    alwaysOnTop: true,
    resizable: true,
    excludeFromCapture: true,
    hideOnBlur: false,
    focus: true,
    hideMainWindow: false,
    reusable: false,
    performanceProfile: "balanced",
  });
  if (opened?.label) {
    await lukit.window
      .setAlwaysOnTop(true, { label: opened.label, aboveTaskbar: true })
      .catch(() => {});
    await setPluginWindowPinned(lukit, opened.label, true);
  }
}

/** 异步 PNG 编码（canvas.toBlob 后台压缩 + FileReader 原生 Base64，零主线程阻塞） */
export async function canvasToPngBase64(canvas: HTMLCanvasElement): Promise<string> {
  const blob = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob(resolve, "image/png");
    } catch {
      resolve(null);
    }
  });
  if (blob && blob.size > 0) {
    return blobToBase64(blob);
  }
  const dataUrl = canvas.toDataURL("image/png");
  const comma = dataUrl.indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
}

export async function canvasToPngDataUrl(canvas: HTMLCanvasElement): Promise<string> {
  const b64 = await canvasToPngBase64(canvas);
  return `data:image/png;base64,${b64}`;
}

export interface PinRuntimeBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  ignoreCursor: boolean;
}

export interface PinRuntimeState {
  passthroughLabels: string[];
  hiddenPins: Record<string, PinRuntimeBounds>;
}

const PIN_RUNTIME_STATE_KEY = "pin-runtime-state";

export function extractPinInstanceId(label?: string | null): string | null {
  if (!label) return null;
  const m = label.match(/(pin-\d+-[a-z0-9]+)$/i);
  return m ? m[1] : null;
}

export async function loadPinRuntimeState(lukit: LukitClient): Promise<PinRuntimeState> {
  try {
    const blob = await lukit.storage.readBlob(PIN_RUNTIME_STATE_KEY);
    if (blob.exists && blob.base64) {
      const parsed = JSON.parse(decodeBase64Utf8(blob.base64)) as Partial<PinRuntimeState>;
      return {
        passthroughLabels: Array.isArray(parsed.passthroughLabels)
          ? parsed.passthroughLabels.filter((x): x is string => typeof x === "string")
          : [],
        hiddenPins:
          parsed.hiddenPins && typeof parsed.hiddenPins === "object" ? parsed.hiddenPins : {},
      };
    }
  } catch {
    // ignore
  }
  return { passthroughLabels: [], hiddenPins: {} };
}

export async function savePinRuntimeState(
  lukit: LukitClient,
  state: PinRuntimeState
): Promise<void> {
  try {
    await lukit.storage.writeBlob({
      key: PIN_RUNTIME_STATE_KEY,
      text: JSON.stringify(state),
    });
  } catch {
    // ignore
  }
}
