import {
  createLukitClient,
  type DesktopWindowInfo,
  type LukitClient,
  type OcrLine,
  type OcrResult,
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
  mode: "capture" | "ocr" | "long" | "gif";
  createdAt: number;
}

let cachedClient: LukitClient | null = null;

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
  const current = await loadSettings(lukit);
  const next: PluginSettings = { ...current, ...patch };
  try {
    const existing = await lukit.fs.read().catch(() => ({}));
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

export function arrayBufferToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToUint8Array(b64: string): Uint8Array {
  const clean = b64.includes(",") ? b64.split(",")[1] : b64;
  const binary = atob(clean);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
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

/**
 * 预处理选区 Canvas 以大幅提升 Windows.Media.Ocr.OcrEngine 识别率：
 * 1) 对小尺寸图像自动 2x 放大（小字号文字识别率显著提高）
 * 2) 四周增加纯色留白边距（解决紧贴边界漏字/返回空串）
 * 3) 对暗色背景（浅色文字）提供反色高对比度版本作为自动回退
 */
function prepareOcrCanvas(
  src: HTMLCanvasElement,
  opts: { scale: number; pad: number; invert: boolean }
): { canvas: HTMLCanvasElement; scale: number; pad: number; avgLuma: number } {
  const sw = Math.max(1, src.width);
  const sh = Math.max(1, src.height);
  const scale = opts.scale;
  const pad = opts.pad;
  const dw = Math.round(sw * scale);
  const dh = Math.round(sh * scale);

  // Sample average luminance quickly from source
  const sctx = src.getContext("2d", { willReadFrequently: true });
  let avgLuma = 220;
  if (sctx) {
    const sampleStepX = Math.max(1, Math.floor(sw / 32));
    const sampleStepY = Math.max(1, Math.floor(sh / 32));
    const data = sctx.getImageData(0, 0, sw, sh).data;
    let sum = 0;
    let cnt = 0;
    for (let y = 0; y < sh; y += sampleStepY) {
      for (let x = 0; x < sw; x += sampleStepX) {
        const idx = (y * sw + x) * 4;
        sum += 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
        cnt++;
      }
    }
    if (cnt > 0) avgLuma = sum / cnt;
  }

  const out = document.createElement("canvas");
  out.width = dw + pad * 2;
  out.height = dh + pad * 2;
  const ctx = out.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = opts.invert ? "#ffffff" : avgLuma < 120 ? "#181a1f" : "#ffffff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(src, 0, 0, sw, sh, pad, pad, dw, dh);

  if (opts.invert) {
    const imgData = ctx.getImageData(pad, pad, dw, dh);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      // Invert & slight contrast stretch for crisp black-on-white text
      const r = 255 - d[i];
      const g = 255 - d[i + 1];
      const b = 255 - d[i + 2];
      d[i] = Math.min(255, Math.max(0, Math.round((r - 128) * 1.18 + 128)));
      d[i + 1] = Math.min(255, Math.max(0, Math.round((g - 128) * 1.18 + 128)));
      d[i + 2] = Math.min(255, Math.max(0, Math.round((b - 128) * 1.18 + 128)));
      d[i + 3] = 255;
    }
    ctx.putImageData(imgData, pad, pad);
  }

  return { canvas: out, scale, pad, avgLuma };
}

function remapOcrLines(lines: OcrLine[], scale: number, pad: number, srcW: number, srcH: number): OcrLine[] {
  return lines.map((line) => {
    const mapRect = (r: { x: number; y: number; width: number; height: number }) => ({
      x: Math.max(0, Math.min(srcW, Math.round((r.x - pad) / scale))),
      y: Math.max(0, Math.min(srcH, Math.round((r.y - pad) / scale))),
      width: Math.max(1, Math.min(srcW, Math.round(r.width / scale))),
      height: Math.max(1, Math.min(srcH, Math.round(r.height / scale))),
    });
    return {
      text: line.text,
      bounds: mapRect(line.bounds),
      words: (line.words ?? []).map((w) => ({
        text: w.text,
        bounds: mapRect(w.bounds),
      })),
    };
  });
}

const CJK_CHAR = "[\\u4e00-\\u9fff\\u3400-\\u4dbf\\u3000-\\u303f\\uff00-\\uffef]";
const RE_CJK_SPACE_CJK = new RegExp(`(${CJK_CHAR})\\s+(?=${CJK_CHAR})`, "g");
const RE_CJK_SPACE_PUNCT = new RegExp(`(${CJK_CHAR})\\s+([,:;!?()\\[\\]{}，。：；！？（）【】《》“”‘’、])`, "g");
const RE_PUNCT_SPACE_CJK = new RegExp(`([,:;!?()\\[\\]{}，。：；！？（）【】《》“”‘’、])\\s+(?=${CJK_CHAR})`, "g");

export function cleanCjkSpaces(text: string): string {
  return text
    .replace(RE_CJK_SPACE_CJK, "$1")
    .replace(RE_CJK_SPACE_PUNCT, "$1$2")
    .replace(RE_PUNCT_SPACE_CJK, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function joinFragmentTexts(a: string, b: string): string {
  const left = a.trimEnd();
  const right = b.trimStart();
  if (!left) return right;
  if (!right) return left;
  const lastChar = left[left.length - 1];
  const firstChar = right[0];
  const isAsciiWord = (ch: string) => /[A-Za-z0-9_@./^+-]/.test(ch);
  const sep = isAsciiWord(lastChar) && isAsciiWord(firstChar) ? " " : "";
  return cleanCjkSpaces(`${left}${sep}${right}`);
}

/**
 * 修复 Windows.Media.Ocr 在行内代码块/混排场景下返回的乱序碎片行：
 * 1) 按纵坐标重叠与行中心距离将同一视觉水平行的碎片聚合
 * 2) 行间按从上到下排序，同行内严格按从左到右 (bounds.x) 排序并合并
 * 3) 清理 Windows OCR 在中文字符间插入的多余空格
 */
export function sortAndMergeOcrLines(lines: OcrLine[]): OcrLine[] {
  const valid = lines
    .map((l) => ({
      ...l,
      text: cleanCjkSpaces(l.text || ""),
    }))
    .filter((l) => l.text.length > 0 && l.bounds && l.bounds.width > 0 && l.bounds.height > 0);

  if (valid.length === 0) return [];

  // Sort initially by vertical center so row clustering is stable
  valid.sort((a, b) => {
    const cya = a.bounds.y + a.bounds.height / 2;
    const cyb = b.bounds.y + b.bounds.height / 2;
    if (Math.abs(cya - cyb) > 2) return cya - cyb;
    return a.bounds.x - b.bounds.x;
  });

  interface RowCluster {
    yMin: number;
    yMax: number;
    items: OcrLine[];
  }

  const rows: RowCluster[] = [];
  for (const item of valid) {
    const iy0 = item.bounds.y;
    const iy1 = item.bounds.y + item.bounds.height;
    const icy = (iy0 + iy1) / 2;
    let matchedRow: RowCluster | null = null;
    let bestOverlap = -1;

    for (const row of rows) {
      const rcy = (row.yMin + row.yMax) / 2;
      const rh = Math.max(1, row.yMax - row.yMin);
      const minH = Math.max(1, Math.min(item.bounds.height, rh));
      const overlap = Math.min(iy1, row.yMax) - Math.max(iy0, row.yMin);
      const sameRow =
        overlap >= minH * 0.35 || Math.abs(icy - rcy) <= minH * 0.65;
      if (sameRow && overlap > bestOverlap) {
        bestOverlap = overlap;
        matchedRow = row;
      }
    }

    if (matchedRow) {
      matchedRow.items.push(item);
      matchedRow.yMin = Math.min(matchedRow.yMin, iy0);
      matchedRow.yMax = Math.max(matchedRow.yMax, iy1);
    } else {
      rows.push({ yMin: iy0, yMax: iy1, items: [item] });
    }
  }

  // Sort rows strictly top-to-bottom
  rows.sort((a, b) => (a.yMin + a.yMax) / 2 - (b.yMin + b.yMax) / 2);

  return rows.map((row) => {
    // Sort fragments within the same horizontal line strictly left-to-right
    row.items.sort((a, b) => a.bounds.x - b.bounds.x);
    let mergedText = "";
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const mergedWords: OcrLine["words"] = [];

    for (const frag of row.items) {
      mergedText = joinFragmentTexts(mergedText, frag.text);
      minX = Math.min(minX, frag.bounds.x);
      minY = Math.min(minY, frag.bounds.y);
      maxX = Math.max(maxX, frag.bounds.x + frag.bounds.width);
      maxY = Math.max(maxY, frag.bounds.y + frag.bounds.height);
      if (frag.words && frag.words.length > 0) {
        mergedWords.push(...frag.words);
      }
    }

    return {
      text: mergedText,
      bounds: {
        x: minX,
        y: minY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY),
      },
      words: mergedWords,
    };
  });
}

function normalizeOcrText(res: OcrResult, sortedLines: OcrLine[]): string {
  const joinedLines = sortedLines
    .map((l) => l.text.trim())
    .filter(Boolean)
    .join("\n");
  return (joinedLines || cleanCjkSpaces(res.text || "")).trim();
}

/**
 * 智能多策略离线 OCR：
 * 自动执行留白 + 放大预处理（细单行自动 3x 放大）、暗色模式优先反色增强、
 * 严格按从上到下/从左到右阅读顺序合并行碎片并清理中文多余空格。
 */
export async function smartOcrRecognize(
  lukit: LukitClient,
  srcCanvas: HTMLCanvasElement
): Promise<OcrResult> {
  const sw = Math.max(1, srcCanvas.width);
  const sh = Math.max(1, srcCanvas.height);
  const autoScale = sh < 64 && sw < 1400 ? 3 : sw < 1400 && sh < 1400 ? 2 : 1;
  const pad = 32;

  const normalPrep = prepareOcrCanvas(srcCanvas, { scale: autoScale, pad, invert: false });
  const isDarkBg = normalPrep.avgLuma < 120;

  const tryCall = async (dataUrl: string, scale: number, p: number, lang?: string): Promise<OcrResult | null> => {
    try {
      const res = await lukit.ocr.recognize(lang ? { dataUrl, lang } : { dataUrl });
      const remapped = remapOcrLines(res.lines ?? [], scale, p, sw, sh);
      const sortedLines = sortAndMergeOcrLines(remapped);
      const text = normalizeOcrText(res, sortedLines);
      if (text.length > 0) {
        return {
          ...res,
          text,
          width: sw,
          height: sh,
          lines: sortedLines,
        };
      }
      return null;
    } catch {
      return null;
    }
  };

  // Dark UI (e.g. dark IDE / chat / inline code pills): try inverted black-on-white FIRST for much higher accuracy!
  if (isDarkBg) {
    const invPrep = prepareOcrCanvas(srcCanvas, { scale: autoScale, pad, invert: true });
    const invDataUrl = await canvasToPngDataUrl(invPrep.canvas);
    const d1 = await tryCall(invDataUrl, invPrep.scale, invPrep.pad, "zh-Hans-CN");
    if (d1) return d1;
    const d2 = await tryCall(invDataUrl, invPrep.scale, invPrep.pad);
    if (d2) return d2;
    const d3 = await tryCall(invDataUrl, invPrep.scale, invPrep.pad, "en-US");
    if (d3) return d3;
  }

  const normalDataUrl = await canvasToPngDataUrl(normalPrep.canvas);

  const p1 = await tryCall(normalDataUrl, normalPrep.scale, normalPrep.pad, "zh-Hans-CN");
  if (p1) return p1;

  const p2 = await tryCall(normalDataUrl, normalPrep.scale, normalPrep.pad);
  if (p2) return p2;

  if (!isDarkBg && normalPrep.avgLuma < 150) {
    const invPrep = prepareOcrCanvas(srcCanvas, { scale: autoScale, pad, invert: true });
    const invDataUrl = await canvasToPngDataUrl(invPrep.canvas);
    const p3 = await tryCall(invDataUrl, invPrep.scale, invPrep.pad, "zh-Hans-CN");
    if (p3) return p3;
  }

  const p4 = await tryCall(normalDataUrl, normalPrep.scale, normalPrep.pad, "en-US");
  if (p4) return p4;

  const raw = await lukit.ocr.recognize({ dataUrl: normalDataUrl });
  const remapped = remapOcrLines(raw.lines ?? [], normalPrep.scale, normalPrep.pad, sw, sh);
  const sortedLines = sortAndMergeOcrLines(remapped);
  return {
    ...raw,
    text: normalizeOcrText(raw, sortedLines),
    width: sw,
    height: sh,
    lines: sortedLines,
  };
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
  const maxContentW = 560;
  const minContentW = 160;
  const maxLines = 42;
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

  // 卡片底色与细描边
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

export async function openPinWindowFromDataUrl(
  lukit: LukitClient,
  dataUrl: string,
  width: number,
  height: number
): Promise<void> {
  const blobKey = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  await lukit.storage.writeBlob({ key: blobKey, dataUrl });

  const cursorInfo = await lukit.screen.getCursor().catch(() => ({ cursor: null }));
  const sf = window.devicePixelRatio || 1;
  const physW = Math.max(120, Math.min(Math.round(width * sf), 1400));
  const physH = Math.max(60, Math.min(Math.round(height * sf), 960));
  const cx = cursorInfo.cursor ? Math.round(cursorInfo.cursor.x - physW / 2) : undefined;
  const cy = cursorInfo.cursor ? Math.round(cursorInfo.cursor.y - physH / 2) : undefined;
  const hashParams = new URLSearchParams({
    key: blobKey,
    w: String(physW),
    h: String(physH),
    ...(cx !== undefined && cy !== undefined ? { x: String(cx), y: String(cy) } : {}),
  });

  await lukit.window.open({
    pageId: "pin",
    instanceId: blobKey,
    entry: `pin.html#${hashParams.toString()}`,
    mode: "custom",
    transparent: true,
    decorations: false,
    alwaysOnTop: true,
    resizable: true,
    excludeFromCapture: true,
    focus: true,
    hideMainWindow: false,
    reusable: false,
    performanceProfile: "balanced",
  });
}

/** 异步 PNG 编码（使用 canvas.toBlob 在 Chromium 后台线程压缩，0ms 阻塞 UI 主线程） */
export async function canvasToPngBase64(canvas: HTMLCanvasElement): Promise<string> {
  const blob = await new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob(resolve, "image/png");
    } catch {
      resolve(null);
    }
  });
  if (blob && blob.size > 0) {
    const buf = await blob.arrayBuffer();
    return arrayBufferToBase64(new Uint8Array(buf));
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
  const idx = label.indexOf("pin-");
  return idx >= 0 ? label.slice(idx) : null;
}

export async function loadPinRuntimeState(lukit: LukitClient): Promise<PinRuntimeState> {
  try {
    const blob = await lukit.storage.readBlob(PIN_RUNTIME_STATE_KEY);
    if (blob.exists && blob.base64) {
      const decoded = new TextDecoder().decode(
        Uint8Array.from(atob(blob.base64), (c) => c.charCodeAt(0))
      );
      const parsed = JSON.parse(decoded) as Partial<PinRuntimeState>;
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
