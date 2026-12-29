import {
  createLukitClient,
  type DesktopWindowInfo,
  type ElementRectInfo,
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
  /** P0-1 抓屏同步返回的物理光标坐标（来自 screen.capture 或 listDisplays，首帧免额外 getCursor IPC） */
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
  opts: {
    scale: number;
    pad: number;
    invert: boolean;
    sharpen?: number;
    boostContrast?: boolean;
  }
): { canvas: HTMLCanvasElement; scale: number; pad: number; avgLuma: number } {
  const sw = Math.max(1, src.width);
  const sh = Math.max(1, src.height);
  const scale = opts.scale;
  const pad = opts.pad;
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));

  // 1. 原分辨率 Rec.709 亮度灰度化：在缩放/反色前彻底消除 Windows ClearType RGB 次像素彩边
  const sctx = src.getContext("2d", { willReadFrequently: true });
  let avgLuma = 220;
  const grayCanvas = document.createElement("canvas");
  grayCanvas.width = sw;
  grayCanvas.height = sh;
  const gctx = grayCanvas.getContext("2d", { willReadFrequently: true })!;

  if (sctx) {
    const srcImg = sctx.getImageData(0, 0, sw, sh);
    const sd = srcImg.data;
    const totalPixels = sw * sh;
    const luma = new Uint8Array(totalPixels);
    const hist = new Uint32Array(256);
    let sumLuma = 0;

    for (let p = 0, i = 0; p < totalPixels; p++, i += 4) {
      const y = Math.min(
        255,
        Math.max(0, Math.round(0.2126 * sd[i] + 0.7152 * sd[i + 1] + 0.0722 * sd[i + 2]))
      );
      luma[p] = y;
      hist[y]++;
      sumLuma += y;
    }
    if (totalPixels > 0) avgLuma = sumLuma / totalPixels;

    // 2. 在纯灰度域执行反色与柔和百分位对比度归一（保留 1px 细竖笔画，不硬二值化）
    const lowCut = Math.floor(totalPixels * (opts.boostContrast ? 0.03 : 0.015));
    const highCut = Math.floor(totalPixels * (opts.boostContrast ? 0.97 : 0.985));
    let acc = 0;
    let pLow = 0;
    let pHigh = 255;
    for (let b = 0; b < 256; b++) {
      acc += hist[b];
      if (acc >= lowCut) {
        pLow = b;
        break;
      }
    }
    acc = 0;
    for (let b = 0; b < 256; b++) {
      acc += hist[b];
      if (acc >= highCut) {
        pHigh = b;
        break;
      }
    }

    const span = Math.max(24, pHigh - pLow);
    const outMin = opts.boostContrast ? 0 : 8;
    const outRange = opts.boostContrast ? 255 : 244;
    const grayImg = gctx.createImageData(sw, sh);
    const gd = grayImg.data;

    for (let p = 0, i = 0; p < totalPixels; p++, i += 4) {
      let norm = ((luma[p] - pLow) / span) * outRange + outMin;
      if (norm < 0) norm = 0;
      else if (norm > 255) norm = 255;
      const v = opts.invert ? Math.round(255 - norm) : Math.round(norm);
      gd[i] = v;
      gd[i + 1] = v;
      gd[i + 2] = v;
      gd[i + 3] = 255;
    }
    gctx.putImageData(grayImg, 0, 0);
  } else {
    gctx.drawImage(src, 0, 0);
  }

  // 3. 自适应缩放 + 纯白留白边框（防止 WinRT OCR 边缘漏字/误识）
  const out = document.createElement("canvas");
  out.width = dw + pad * 2;
  out.height = dh + pad * 2;
  const ctx = out.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = opts.invert || avgLuma >= 120 ? "#ffffff" : "#181a1f";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(grayCanvas, 0, 0, sw, sh, pad, pad, dw, dh);

  // 4. 轻度非锐化掩模（Unsharp Mask）：恢复小号无衬线体细竖画（l / I / 1 / t / F）边缘锐度
  const sharpenAmt = opts.sharpen ?? 0;
  if (sharpenAmt > 0 && dw >= 3 && dh >= 3) {
    const imgData = ctx.getImageData(pad, pad, dw, dh);
    const d = imgData.data;
    const copy = new Uint8Array(dw * dh);
    for (let p = 0, i = 0; p < copy.length; p++, i += 4) {
      copy[p] = d[i];
    }
    for (let y = 1; y < dh - 1; y++) {
      const row = y * dw;
      for (let x = 1; x < dw - 1; x++) {
        const idx = row + x;
        const center = copy[idx];
        const blur =
          (4 * center +
            2 * (copy[idx - 1] + copy[idx + 1] + copy[idx - dw] + copy[idx + dw]) +
            copy[idx - dw - 1] +
            copy[idx - dw + 1] +
            copy[idx + dw - 1] +
            copy[idx + dw + 1]) >>
          4;
        const v = Math.min(255, Math.max(0, Math.round(center + sharpenAmt * (center - blur))));
        const o = idx * 4;
        d[o] = v;
        d[o + 1] = v;
        d[o + 2] = v;
        d[o + 3] = 255;
      }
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

const RE_CJK_SPACE_CJK = /([\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef])\s+(?=[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef])/g;
const RE_CJK_SPACE_PUNCT = /([\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef])\s+([,:;!?()\[\]{}，。：；！？（）【】《》“”‘’、])/g;
const RE_PUNCT_SPACE_CJK = /([,:;!?()\[\]{}，。：；！？（）【】《》“”‘’、])\s+(?=[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef])/g;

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
 * 检测 OCR 结果是否存在明显的 ClearType / 细笔画误识噪声（如 "F ] uent"、"l" 被切碎为孤立符号）
 */
function hasSuspiciousOcrArtifacts(text: string): boolean {
  if (!text) return true;
  // 英文词内部被异常拆成孤立括号/竖线/斜杠（典型如 "F ] uent"、"He | lo"）
  if (/[A-Za-z]\s+[\]\[\|\/\\`~^!]\s+[A-Za-z]/.test(text)) return true;
  // 未闭合的孤立括号紧邻字母
  if (/(?:^|\s)[\]\[\|](?:\s|$)/.test(text)) return true;
  // 英文单词中间夹杂单个孤立生僻/误识汉字后紧跟小写英文片段（如 "Lukit 闩 uent"）
  if (/(?:^|\s)[A-Za-z]+\s+[\u4e00-\u9fff]\s+[a-z]{2,}/.test(text)) return true;
  // 大量连续单字母碎片（例如 "L u k i t"）
  if (/(?:^|\s)[A-Za-z](?:\s+[A-Za-z]){3,}(?:\s|$)/.test(text)) return true;
  return false;
}

/**
 * 启发式 OCR 质量评分：用于多变体回退时在多个候选结果中择优
 */
function scoreOcrCandidate(text: string): number {
  if (!text) return -999;
  let score = 0;
  const cjkMatches = text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g);
  const wordMatches = text.match(/[A-Za-z]{2,}/g);
  const digitMatches = text.match(/[0-9]/g);
  const isolatedArtifactMatches = text.match(/[A-Za-z]\s+[\]\[\|\/\\`~^!]\s+[A-Za-z]/g);
  const sandwichedCjkMatches = text.match(/(?:^|\s)[A-Za-z]+\s+[\u4e00-\u9fff]\s+[a-z]{2,}/g);
  const straySymbolMatches = text.match(/(?:^|\s)[\]\[\|\\`~^](?:\s|$)/g);
  const singleAlphaMatches = text.match(/(?:^|\s)[A-Za-z](?=\s|$)/g);

  score += (cjkMatches?.length ?? 0) * 2.4;
  if (wordMatches) {
    for (const w of wordMatches) {
      score += w.length * 1.5 + (w.length >= 4 ? 2.0 : 0);
    }
  }
  score += (digitMatches?.length ?? 0) * 1.2;
  score -= (isolatedArtifactMatches?.length ?? 0) * 22;
  score -= (sandwichedCjkMatches?.length ?? 0) * 24;
  score -= (straySymbolMatches?.length ?? 0) * 10;
  // 适度惩罚过多孤立单字母（正常英文常见仅 a / I）
  if ((singleAlphaMatches?.length ?? 0) >= 2) {
    score -= (singleAlphaMatches!.length - 1) * 4;
  }
  return score;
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
 * 1) 原分辨率 Rec.709 灰度化去 ClearType 次像素彩边 + 百分位对比度归一
 * 2) 自适应 2x 缩放 + 轻度 USM 锐化 + 纯白留白边框
 * 3) 多变体启发式质量评分回退（消除单轮误识短路）
 * 4) 严格按从上到下/从左到右阅读顺序合并行碎片并清理中文多余空格
 */
export async function smartOcrRecognize(
  lukit: LukitClient,
  srcCanvas: HTMLCanvasElement
): Promise<OcrResult> {
  const sw = Math.max(1, srcCanvas.width);
  const sh = Math.max(1, srcCanvas.height);
  const isSmallUi = sh < 80 && sw < 1600;
  const primaryScale = sw < 1400 && sh < 1400 ? 2 : 1;
  const pad = primaryScale > 1 ? 24 : 20;

  // 先快速探测原图灰度均亮
  const probePrep = prepareOcrCanvas(srcCanvas, {
    scale: primaryScale,
    pad,
    invert: false,
    sharpen: 0,
  });
  const isDarkBg = probePrep.avgLuma < 122;

  const tryCall = async (
    dataUrl: string,
    scale: number,
    p: number,
    lang?: string
  ): Promise<OcrResult | null> => {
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

  const candidates: OcrResult[] = [];
  const consider = (res: OcrResult | null): boolean => {
    if (!res) return false;
    candidates.push(res);
    // 命中干净无噪声结果时直接快速返回，零额外延迟
    return !hasSuspiciousOcrArtifacts(res.text);
  };

  // 策略 1：主路径（深色底先灰度反色 + 2x USM 锐化；浅色底直接灰度 + 2x USM 锐化）
  const primaryPrep = isDarkBg
    ? prepareOcrCanvas(srcCanvas, {
        scale: primaryScale,
        pad,
        invert: true,
        sharpen: 0,
      })
    : probePrep;
  const primaryDataUrl = await canvasToPngDataUrl(primaryPrep.canvas);

  const r1 = await tryCall(primaryDataUrl, primaryPrep.scale, primaryPrep.pad, "zh-Hans-CN");
  if (consider(r1)) return r1!;

  // 策略 2：当首轮为空或出现可疑符号碎片（如 "F ] uent"），尝试增强对比度 + 2.5x 锐化变体
  const altScale = isSmallUi ? 2.5 : primaryScale;
  const enhancedPrep = prepareOcrCanvas(srcCanvas, {
    scale: altScale,
    pad: 28,
    invert: isDarkBg,
    sharpen: 0,
    boostContrast: true,
  });
  const enhancedDataUrl = await canvasToPngDataUrl(enhancedPrep.canvas);
  const r2 = await tryCall(enhancedDataUrl, enhancedPrep.scale, enhancedPrep.pad, "zh-Hans-CN");
  if (consider(r2)) return r2!;

  // 策略 3：尝试系统默认语言与反向极性/en-US 交叉验证，按质量启发式评分择优
  const r3 = await tryCall(primaryDataUrl, primaryPrep.scale, primaryPrep.pad);
  if (consider(r3)) return r3!;

  const r4 = await tryCall(primaryDataUrl, primaryPrep.scale, primaryPrep.pad, "en-US");
  consider(r4);

  if (candidates.length === 0) {
    // 兜底：尝试相反极性（处理半透明磨砂或中灰背景）
    const flipPrep = prepareOcrCanvas(srcCanvas, {
      scale: primaryScale,
      pad,
      invert: !isDarkBg,
      sharpen: 0,
      boostContrast: true,
    });
    const flipDataUrl = await canvasToPngDataUrl(flipPrep.canvas);
    const r5 = await tryCall(flipDataUrl, flipPrep.scale, flipPrep.pad, "zh-Hans-CN");
    consider(r5);
    if (candidates.length === 0) {
      const r6 = await tryCall(flipDataUrl, flipPrep.scale, flipPrep.pad, "en-US");
      consider(r6);
    }
  }

  if (candidates.length > 0) {
    let best = candidates[0];
    let bestScore = scoreOcrCandidate(best.text);
    for (let i = 1; i < candidates.length; i++) {
      const sc = scoreOcrCandidate(candidates[i].text);
      if (sc > bestScore) {
        bestScore = sc;
        best = candidates[i];
      }
    }
    return best;
  }

  const raw = await lukit.ocr.recognize({ dataUrl: primaryDataUrl });
  const remapped = remapOcrLines(raw.lines ?? [], primaryPrep.scale, primaryPrep.pad, sw, sh);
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
  const rawW = Math.max(120, Math.round(width * sf));
  const rawH = Math.max(60, Math.round(height * sf));
  const fitScale = Math.min(1, 1400 / rawW, 960 / rawH);
  const physW = Math.max(60, Math.round(rawW * fitScale));
  const physH = Math.max(40, Math.round(rawH * fitScale));
  const cx = cursorInfo.cursor ? Math.round(cursorInfo.cursor.x - physW / 2) : undefined;
  const cy = cursorInfo.cursor ? Math.round(cursorInfo.cursor.y - physH / 2) : undefined;
  const hashParams = new URLSearchParams({
    key: blobKey,
    w: String(physW),
    h: String(physH),
    ...(cx !== undefined && cy !== undefined ? { x: String(cx), y: String(cy) } : {}),
  });

  const opened = await lukit.window.open({
    pageId: "pin",
    instanceId: blobKey,
    entry: `pin.html#${hashParams.toString()}`,
    mode: "custom",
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
    await setPluginWindowPinned(lukit, opened.label, true);
  }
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
  const m = label.match(/(pin-\d+-[a-z0-9]+)$/i);
  return m ? m[1] : null;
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
