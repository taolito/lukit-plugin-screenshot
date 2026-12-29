import type {
  CaptureRegion,
  LukitClient,
  OcrCapabilities,
  OcrLine,
  OcrResult,
} from "@taolito/lukit-plugin-sdk";
import { canvasToPngDataUrl } from "./sdk";

const RE_CJK_SPACE_CJK =
  /([\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef])\s+(?=[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef])/g;
const RE_CJK_SPACE_PUNCT =
  /([\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef])\s+([,:;!?()\[\]{}，。：；！？（）【】《》“”‘’、])/g;
const RE_PUNCT_SPACE_CJK =
  /([,:;!?()\[\]{}，。：；！？（）【】《》“”‘’、])\s+(?=[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef])/g;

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
 * 预处理选区 Canvas 以提升系统 WinRT OcrEngine 识别率：
 * 1) 原分辨率 Rec.709 亮度灰度化，消除 Windows ClearType RGB 次像素彩边
 * 2) 柔和百分位对比度归一 + 深色底自动反色
 * 3) 自适应 2x 放大 + 四周纯白留白边框，防止贴边漏字
 */
function prepareWinRtOcrCanvas(
  src: HTMLCanvasElement,
  opts: {
    scale: number;
    pad: number;
    invert: boolean;
    boostContrast?: boolean;
  }
): { canvas: HTMLCanvasElement; scale: number; pad: number; avgLuma: number } {
  const sw = Math.max(1, src.width);
  const sh = Math.max(1, src.height);
  const { scale, pad } = opts;
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));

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

  const out = document.createElement("canvas");
  out.width = dw + pad * 2;
  out.height = dh + pad * 2;
  const ctx = out.getContext("2d", { willReadFrequently: true })!;
  ctx.fillStyle = opts.invert || avgLuma >= 120 ? "#ffffff" : "#181a1f";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(grayCanvas, 0, 0, sw, sh, pad, pad, dw, dh);

  return { canvas: out, scale, pad, avgLuma };
}

function remapOcrLines(
  lines: OcrLine[],
  scale: number,
  pad: number,
  srcW: number,
  srcH: number
): OcrLine[] {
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

function hasSuspiciousOcrArtifacts(text: string): boolean {
  if (!text) return true;
  if (/[A-Za-z]\s+[\]\[\|\/\\`~^!]\s+[A-Za-z]/.test(text)) return true;
  if (/(?:^|\s)[\]\[\|](?:\s|$)/.test(text)) return true;
  if (/(?:^|\s)[A-Za-z]+\s+[\u4e00-\u9fff]\s+[a-z]{2,}/.test(text)) return true;
  if (/(?:^|\s)[A-Za-z](?:\s+[A-Za-z]){3,}(?:\s|$)/.test(text)) return true;
  return false;
}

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
  if ((singleAlphaMatches?.length ?? 0) >= 2) {
    score -= (singleAlphaMatches!.length - 1) * 4;
  }
  return score;
}

/**
 * 按视觉水平行聚合碎片行并按阅读顺序（从上到下、从左到右）合并，清理中文间多余空格。
 */
export function sortAndMergeOcrLines(lines: OcrLine[]): OcrLine[] {
  const valid = lines
    .map((l) => ({
      ...l,
      text: cleanCjkSpaces(l.text || ""),
    }))
    .filter((l) => l.text.length > 0 && l.bounds && l.bounds.width > 0 && l.bounds.height > 0);

  if (valid.length === 0) return [];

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
      const sameRow = overlap >= minH * 0.35 || Math.abs(icy - rcy) <= minH * 0.65;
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

  rows.sort((a, b) => (a.yMin + a.yMax) / 2 - (b.yMin + b.yMax) / 2);

  return rows.map((row) => {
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

async function queryOcrCapabilities(lukit: LukitClient): Promise<OcrCapabilities | null> {
  try {
    if (typeof lukit.ocr.getCapabilities === "function") {
      return await lukit.ocr.getCapabilities();
    }
  } catch {
    // 旧版宿主或权限不支持时默认走系统预处理策略
  }
  return null;
}

export interface SmartOcrOptions {
  /** 无标注且使用无需预处理的深度学习引擎（RapidOCR）时，可直接零拷贝裁剪帧识别 */
  zeroCopyFrame?: {
    frameId: string;
    region: CaptureRegion;
  } | null;
}

/**
 * 智能自适应离线 OCR：
 * - 若宿主主引擎无需预处理（如 RapidOCR / PP-OCR），优先直通原图或零拷贝 frameId 一次识别；
 * - 若为系统 WinRT OCR（或 Sidecar 运行时降级到系统引擎），自动执行 Rec.709 灰度去彩边、
 *   对比度归一、2x 放大留白与多语言启发式择优。
 */
export async function smartOcrRecognize(
  lukit: LukitClient,
  srcCanvasOrGetter: HTMLCanvasElement | (() => HTMLCanvasElement),
  opts?: SmartOcrOptions
): Promise<OcrResult> {
  let cachedCanvas: HTMLCanvasElement | null =
    typeof srcCanvasOrGetter === "function" ? null : srcCanvasOrGetter;
  const getCanvas = (): HTMLCanvasElement => {
    if (!cachedCanvas) {
      cachedCanvas = (srcCanvasOrGetter as () => HTMLCanvasElement)();
    }
    return cachedCanvas;
  };

  const caps = await queryOcrCapabilities(lukit);
  if (caps && !caps.needsPreprocessing) {
    try {
      const zeroCopy = opts?.zeroCopyFrame;
      const directRes = zeroCopy
        ? await lukit.ocr.recognize({
            frameId: zeroCopy.frameId,
            region: zeroCopy.region,
          })
        : await lukit.ocr.recognize({ dataUrl: await canvasToPngDataUrl(getCanvas()) });

      // 若确实由免预处理引擎（如 rapidocr）完成识别，直接返回结果；若运行时降级到了 system 则继续走 WinRT 优化路径
      if (directRes.engine !== "system") {
        const sortedLines = sortAndMergeOcrLines(directRes.lines ?? []);
        const outW = zeroCopy ? zeroCopy.region.width : getCanvas().width;
        const outH = zeroCopy ? zeroCopy.region.height : getCanvas().height;
        return {
          ...directRes,
          text: normalizeOcrText(directRes, sortedLines),
          width: Math.max(1, outW),
          height: Math.max(1, outH),
          lines: sortedLines,
        };
      }
    } catch {
      // 回退到下方系统 OCR 预处理管线
    }
  }

  const srcCanvas = getCanvas();
  const sw = Math.max(1, srcCanvas.width);
  const sh = Math.max(1, srcCanvas.height);

  const isSmallUi = sh < 80 && sw < 1600;
  const primaryScale = sw < 1400 && sh < 1400 ? 2 : 1;
  const pad = primaryScale > 1 ? 24 : 20;

  const probePrep = prepareWinRtOcrCanvas(srcCanvas, {
    scale: primaryScale,
    pad,
    invert: false,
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
    return !hasSuspiciousOcrArtifacts(res.text);
  };

  const primaryPrep = isDarkBg
    ? prepareWinRtOcrCanvas(srcCanvas, { scale: primaryScale, pad, invert: true })
    : probePrep;
  const primaryDataUrl = await canvasToPngDataUrl(primaryPrep.canvas);

  const r1 = await tryCall(primaryDataUrl, primaryPrep.scale, primaryPrep.pad, "zh-Hans-CN");
  if (consider(r1)) return r1!;

  const altScale = isSmallUi ? 2.5 : primaryScale;
  const enhancedPrep = prepareWinRtOcrCanvas(srcCanvas, {
    scale: altScale,
    pad: 28,
    invert: isDarkBg,
    boostContrast: true,
  });
  const enhancedDataUrl = await canvasToPngDataUrl(enhancedPrep.canvas);
  const r2 = await tryCall(enhancedDataUrl, enhancedPrep.scale, enhancedPrep.pad, "zh-Hans-CN");
  if (consider(r2)) return r2!;

  const r3 = await tryCall(primaryDataUrl, primaryPrep.scale, primaryPrep.pad);
  if (consider(r3)) return r3!;

  const r4 = await tryCall(primaryDataUrl, primaryPrep.scale, primaryPrep.pad, "en-US");
  consider(r4);

  if (candidates.length === 0) {
    const flipPrep = prepareWinRtOcrCanvas(srcCanvas, {
      scale: primaryScale,
      pad,
      invert: !isDarkBg,
      boostContrast: true,
    });
    const flipDataUrl = await canvasToPngDataUrl(flipPrep.canvas);
    consider(await tryCall(flipDataUrl, flipPrep.scale, flipPrep.pad, "zh-Hans-CN"));
    if (candidates.length === 0) {
      consider(await tryCall(flipDataUrl, flipPrep.scale, flipPrep.pad, "en-US"));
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
