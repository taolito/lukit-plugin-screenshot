interface ScreenshotCoreExports {
  memory: WebAssembly.Memory;
  wasm_alloc(size: number): number;
  wasm_dealloc(ptr: number, size: number): void;
  region_init(rgbaPtr: number, width: number, height: number): number;
  region_detect_at(
    px: number,
    py: number,
    boundX: number,
    boundY: number,
    boundW: number,
    boundH: number,
    outPtr: number,
    maxRects: number
  ): number;
  region_free(): void;
  apply_mosaic(
    ptr: number,
    imgW: number,
    imgH: number,
    rx: number,
    ry: number,
    rw: number,
    rh: number,
    blockSize: number
  ): void;
  apply_blur(
    ptr: number,
    imgW: number,
    imgH: number,
    rx: number,
    ry: number,
    rw: number,
    rh: number,
    radius: number
  ): void;
  rotate_90_cw(srcPtr: number, w: number, h: number, dstPtr: number): void;
  flip_horizontal(ptr: number, w: number, h: number): void;
  find_vertical_overlap(
    prevPtr: number,
    w: number,
    prevH: number,
    nextPtr: number,
    nextH: number,
    minOverlap: number,
    maxOverlap: number
  ): number;
  stitch_vertical(
    topPtr: number,
    w: number,
    topH: number,
    botPtr: number,
    botH: number,
    overlap: number,
    outPtr: number
  ): number;
  find_horizontal_overlap(
    prevPtr: number,
    prevW: number,
    h: number,
    nextPtr: number,
    nextW: number,
    minOverlap: number,
    maxOverlap: number
  ): number;
  find_vertical_overlap_bidirectional(
    prevPtr: number,
    w: number,
    prevH: number,
    nextPtr: number,
    nextH: number,
    minOverlap: number,
    maxOverlap: number,
    dirMode: number
  ): number;
  find_horizontal_overlap_bidirectional(
    prevPtr: number,
    prevW: number,
    h: number,
    nextPtr: number,
    nextW: number,
    minOverlap: number,
    maxOverlap: number,
    dirMode: number
  ): number;
  stitch_horizontal(
    leftPtr: number,
    leftW: number,
    h: number,
    rightPtr: number,
    rightW: number,
    overlap: number,
    outPtr: number
  ): number;
  gif_begin(width: number, height: number): number;
  gif_add_frame(rgbaPtr: number, byteLen: number, delayCs: number): number;
  gif_finish(): number;
  gif_output_ptr(): number;
}

export const VISUAL_KIND_EDGE = 0;
export const VISUAL_KIND_FLOOD = 1;
export const VISUAL_KIND_TEXT_LINE = 2;
export const VISUAL_KIND_TEXT_BLOCK = 3;
export const VISUAL_KIND_ICON = 4;

export interface VisualRegionRect {
  x: number;
  y: number;
  w: number;
  h: number;
  kind: number;
  score: number;
}

let wasmPromise: Promise<ScreenshotCoreExports> | null = null;
let loadedCore: ScreenshotCoreExports | null = null;
let regionOutPtr = 0;
const REGION_MAX_RECTS = 6;
const REGION_OUT_BYTES = REGION_MAX_RECTS * 5 * 4;

export async function loadWasmCore(): Promise<ScreenshotCoreExports> {
  if (loadedCore) return loadedCore;
  if (wasmPromise) return wasmPromise;
  wasmPromise = (async () => {
    const url = new URL("./pkg/screenshot_core.wasm", window.location.href).toString();
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to load screenshot_core.wasm: HTTP ${resp.status}`);
    }
    const bytes = await resp.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    loadedCore = instance.exports as unknown as ScreenshotCoreExports;
    return loadedCore;
  })();
  return wasmPromise;
}

/** 初始化 Rust WASM 视觉区域识别引擎（截屏打开时调用 1 次） */
export async function wasmRegionInit(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): Promise<boolean> {
  const core = await loadWasmCore();
  const len = rgba.byteLength;
  const ptr = core.wasm_alloc(len);
  if (!ptr) return false;
  try {
    new Uint8Array(core.memory.buffer, ptr, len).set(rgba);
    const ok = core.region_init(ptr, width, height) === 1;
    if (ok && regionOutPtr === 0) {
      regionOutPtr = core.wasm_alloc(REGION_OUT_BYTES);
    }
    return ok;
  } finally {
    core.wasm_dealloc(ptr, len);
  }
}

/** 同步零分配探测物理坐标 (px, py) 下的嵌套视觉区域（耗时 < 0.6ms） */
export function wasmDetectVisualRegionsSync(
  px: number,
  py: number,
  bounds: { x: number; y: number; w: number; h: number }
): VisualRegionRect[] {
  if (!loadedCore || regionOutPtr === 0) return [];
  const count = loadedCore.region_detect_at(
    Math.max(0, Math.round(px)),
    Math.max(0, Math.round(py)),
    Math.max(0, Math.round(bounds.x)),
    Math.max(0, Math.round(bounds.y)),
    Math.max(1, Math.round(bounds.w)),
    Math.max(1, Math.round(bounds.h)),
    regionOutPtr,
    REGION_MAX_RECTS
  );
  if (count === 0) return [];
  const view = new Uint32Array(loadedCore.memory.buffer, regionOutPtr, count * 5);
  const out: VisualRegionRect[] = [];
  for (let i = 0; i < count; i++) {
    const packed = view[i * 5 + 4];
    out.push({
      x: view[i * 5],
      y: view[i * 5 + 1],
      w: view[i * 5 + 2],
      h: view[i * 5 + 3],
      kind: packed >>> 16,
      score: packed & 0xffff,
    });
  }
  return out;
}

export function wasmRegionFree(): void {
  if (!loadedCore) return;
  loadedCore.region_free();
  if (regionOutPtr !== 0) {
    loadedCore.wasm_dealloc(regionOutPtr, REGION_OUT_BYTES);
    regionOutPtr = 0;
  }
}

export async function wasmApplyMosaic(
  imageData: ImageData,
  rect: { x: number; y: number; w: number; h: number },
  blockSize = 12
): Promise<ImageData> {
  const core = await loadWasmCore();
  const len = imageData.data.byteLength;
  const ptr = core.wasm_alloc(len);
  try {
    new Uint8Array(core.memory.buffer, ptr, len).set(imageData.data);
    core.apply_mosaic(
      ptr,
      imageData.width,
      imageData.height,
      Math.max(0, Math.round(rect.x)),
      Math.max(0, Math.round(rect.y)),
      Math.max(1, Math.round(rect.w)),
      Math.max(1, Math.round(rect.h)),
      Math.max(2, Math.round(blockSize))
    );
    const out = new Uint8ClampedArray(len);
    out.set(new Uint8Array(core.memory.buffer, ptr, len));
    return new ImageData(out, imageData.width, imageData.height);
  } finally {
    core.wasm_dealloc(ptr, len);
  }
}

export async function wasmApplyBlur(
  imageData: ImageData,
  rect: { x: number; y: number; w: number; h: number },
  radius = 8
): Promise<ImageData> {
  const core = await loadWasmCore();
  const len = imageData.data.byteLength;
  const ptr = core.wasm_alloc(len);
  try {
    new Uint8Array(core.memory.buffer, ptr, len).set(imageData.data);
    core.apply_blur(
      ptr,
      imageData.width,
      imageData.height,
      Math.max(0, Math.round(rect.x)),
      Math.max(0, Math.round(rect.y)),
      Math.max(1, Math.round(rect.w)),
      Math.max(1, Math.round(rect.h)),
      Math.max(1, Math.round(radius))
    );
    const out = new Uint8ClampedArray(len);
    out.set(new Uint8Array(core.memory.buffer, ptr, len));
    return new ImageData(out, imageData.width, imageData.height);
  } finally {
    core.wasm_dealloc(ptr, len);
  }
}

export async function wasmRotate90Cw(imageData: ImageData): Promise<ImageData> {
  const core = await loadWasmCore();
  const len = imageData.data.byteLength;
  const srcPtr = core.wasm_alloc(len);
  const dstPtr = core.wasm_alloc(len);
  try {
    new Uint8Array(core.memory.buffer, srcPtr, len).set(imageData.data);
    core.rotate_90_cw(srcPtr, imageData.width, imageData.height, dstPtr);
    const out = new Uint8ClampedArray(len);
    out.set(new Uint8Array(core.memory.buffer, dstPtr, len));
    return new ImageData(out, imageData.height, imageData.width);
  } finally {
    core.wasm_dealloc(srcPtr, len);
    core.wasm_dealloc(dstPtr, len);
  }
}

export async function wasmFlipHorizontal(imageData: ImageData): Promise<ImageData> {
  const core = await loadWasmCore();
  const len = imageData.data.byteLength;
  const ptr = core.wasm_alloc(len);
  try {
    new Uint8Array(core.memory.buffer, ptr, len).set(imageData.data);
    core.flip_horizontal(ptr, imageData.width, imageData.height);
    const out = new Uint8ClampedArray(len);
    out.set(new Uint8Array(core.memory.buffer, ptr, len));
    return new ImageData(out, imageData.width, imageData.height);
  } finally {
    core.wasm_dealloc(ptr, len);
  }
}

export async function wasmFindVerticalOverlap(
  prevRgba: Uint8Array | Uint8ClampedArray,
  width: number,
  prevH: number,
  nextRgba: Uint8Array | Uint8ClampedArray,
  nextH: number,
  minOverlap = 16,
  maxOverlap = Math.floor(Math.min(prevH, nextH) * 0.88)
): Promise<number> {
  const core = await loadWasmCore();
  const prevPtr = core.wasm_alloc(prevRgba.byteLength);
  const nextPtr = core.wasm_alloc(nextRgba.byteLength);
  try {
    new Uint8Array(core.memory.buffer, prevPtr, prevRgba.byteLength).set(prevRgba);
    new Uint8Array(core.memory.buffer, nextPtr, nextRgba.byteLength).set(nextRgba);
    return core.find_vertical_overlap(
      prevPtr,
      width,
      prevH,
      nextPtr,
      nextH,
      Math.max(4, minOverlap),
      Math.max(minOverlap + 1, maxOverlap)
    );
  } finally {
    core.wasm_dealloc(prevPtr, prevRgba.byteLength);
    core.wasm_dealloc(nextPtr, nextRgba.byteLength);
  }
}

export async function wasmStitchVertical(
  topRgba: Uint8Array | Uint8ClampedArray,
  width: number,
  topH: number,
  botRgba: Uint8Array | Uint8ClampedArray,
  botH: number,
  overlap: number
): Promise<{ rgba: Uint8ClampedArray; height: number }> {
  const core = await loadWasmCore();
  const ov = Math.min(Math.max(0, overlap), topH, botH);
  const outH = topH + botH - ov;
  const outLen = width * outH * 4;
  const topPtr = core.wasm_alloc(topRgba.byteLength);
  const botPtr = core.wasm_alloc(botRgba.byteLength);
  const outPtr = core.wasm_alloc(outLen);
  try {
    new Uint8Array(core.memory.buffer, topPtr, topRgba.byteLength).set(topRgba);
    new Uint8Array(core.memory.buffer, botPtr, botRgba.byteLength).set(botRgba);
    const actualH = core.stitch_vertical(topPtr, width, topH, botPtr, botH, ov, outPtr);
    const out = new Uint8ClampedArray(width * actualH * 4);
    out.set(new Uint8Array(core.memory.buffer, outPtr, out.byteLength));
    return { rgba: out, height: actualH };
  } finally {
    core.wasm_dealloc(topPtr, topRgba.byteLength);
    core.wasm_dealloc(botPtr, botRgba.byteLength);
    core.wasm_dealloc(outPtr, outLen);
  }
}

export async function wasmEncodeGif(
  width: number,
  height: number,
  frames: Array<{ rgba: Uint8Array | Uint8ClampedArray; delayCs: number }>
): Promise<Uint8Array> {
  const core = await loadWasmCore();
  if (!core.gif_begin(width, height)) {
    throw new Error("GIF encoder initialization failed");
  }
  const expectedLen = width * height * 4;
  const framePtr = core.wasm_alloc(expectedLen);
  try {
    for (const f of frames) {
      if (f.rgba.byteLength !== expectedLen) continue;
      new Uint8Array(core.memory.buffer, framePtr, expectedLen).set(f.rgba);
      core.gif_add_frame(framePtr, expectedLen, Math.max(2, Math.round(f.delayCs)));
    }
  } finally {
    core.wasm_dealloc(framePtr, expectedLen);
  }
  const totalBytes = core.gif_finish();
  if (totalBytes === 0) {
    throw new Error("GIF encoder produced empty output");
  }
  const outPtr = core.gif_output_ptr();
  const result = new Uint8Array(totalBytes);
  result.set(new Uint8Array(core.memory.buffer, outPtr, totalBytes));
  return result;
}


export async function wasmFindHorizontalOverlap(
  prev: Uint8ClampedArray,
  prevW: number,
  h: number,
  next: Uint8ClampedArray,
  nextW: number,
  minOverlap?: number,
  maxOverlap?: number
): Promise<number> {
  const core = await loadWasmCore();
  const pLen = prev.byteLength;
  const nLen = next.byteLength;
  const pPtr = core.wasm_alloc(pLen);
  const nPtr = core.wasm_alloc(nLen);
  try {
    new Uint8Array(core.memory.buffer, pPtr, pLen).set(prev);
    new Uint8Array(core.memory.buffer, nPtr, nLen).set(next);
    const minOv = minOverlap ?? Math.max(12, Math.floor(Math.min(prevW, nextW) * 0.08));
    const maxOv = maxOverlap ?? Math.max(minOv + 1, Math.min(prevW, nextW) - 10);
    return core.find_horizontal_overlap(pPtr, prevW, h, nPtr, nextW, minOv, maxOv);
  } finally {
    core.wasm_dealloc(pPtr, pLen);
    core.wasm_dealloc(nPtr, nLen);
  }
}

export async function wasmStitchHorizontal(
  left: Uint8ClampedArray,
  leftW: number,
  h: number,
  right: Uint8ClampedArray,
  rightW: number,
  overlap: number
): Promise<{ rgba: Uint8ClampedArray; width: number }> {
  const core = await loadWasmCore();
  const outW = leftW + rightW - overlap;
  const lLen = left.byteLength;
  const rLen = right.byteLength;
  const oLen = outW * h * 4;
  const lPtr = core.wasm_alloc(lLen);
  const rPtr = core.wasm_alloc(rLen);
  const oPtr = core.wasm_alloc(oLen);
  try {
    new Uint8Array(core.memory.buffer, lPtr, lLen).set(left);
    new Uint8Array(core.memory.buffer, rPtr, rLen).set(right);
    const finalW = core.stitch_horizontal(lPtr, leftW, h, rPtr, rightW, overlap, oPtr);
    const out = new Uint8ClampedArray(finalW * h * 4);
    out.set(new Uint8Array(core.memory.buffer, oPtr, out.byteLength));
    return { rgba: out, width: finalW };
  } finally {
    core.wasm_dealloc(lPtr, lLen);
    core.wasm_dealloc(rPtr, rLen);
    core.wasm_dealloc(oPtr, oLen);
  }
}

export interface BidirectionalOverlapResult {
  status: "stationary" | "forward" | "backward" | "none";
  overlap: number;
}

function decodeBidirectionalOverlap(raw: number): BidirectionalOverlapResult {
  if (raw === 0) return { status: "stationary", overlap: 0 };
  if (raw > 0) return { status: "forward", overlap: raw };
  if (raw < -1) return { status: "backward", overlap: -raw - 1 };
  return { status: "none", overlap: 0 };
}

export async function wasmFindVerticalOverlapBidirectional(
  prevRgba: Uint8Array | Uint8ClampedArray,
  width: number,
  prevH: number,
  nextRgba: Uint8Array | Uint8ClampedArray,
  nextH: number,
  dirMode: 0 | 1 | 2 = 0
): Promise<BidirectionalOverlapResult> {
  const core = await loadWasmCore();
  const prevPtr = core.wasm_alloc(prevRgba.byteLength);
  const nextPtr = core.wasm_alloc(nextRgba.byteLength);
  try {
    new Uint8Array(core.memory.buffer, prevPtr, prevRgba.byteLength).set(prevRgba);
    new Uint8Array(core.memory.buffer, nextPtr, nextRgba.byteLength).set(nextRgba);
    const minOv = Math.max(16, Math.floor(Math.min(prevH, nextH) * 0.10));
    const maxOv = Math.max(minOv + 2, Math.min(prevH, nextH) - 4);
    const raw = core.find_vertical_overlap_bidirectional(
      prevPtr,
      width,
      prevH,
      nextPtr,
      nextH,
      minOv,
      maxOv,
      dirMode
    );
    return decodeBidirectionalOverlap(raw);
  } finally {
    core.wasm_dealloc(prevPtr, prevRgba.byteLength);
    core.wasm_dealloc(nextPtr, nextRgba.byteLength);
  }
}

export async function wasmFindHorizontalOverlapBidirectional(
  prevRgba: Uint8Array | Uint8ClampedArray,
  prevW: number,
  height: number,
  nextRgba: Uint8Array | Uint8ClampedArray,
  nextW: number,
  dirMode: 0 | 1 | 2 = 0
): Promise<BidirectionalOverlapResult> {
  const core = await loadWasmCore();
  const prevPtr = core.wasm_alloc(prevRgba.byteLength);
  const nextPtr = core.wasm_alloc(nextRgba.byteLength);
  try {
    new Uint8Array(core.memory.buffer, prevPtr, prevRgba.byteLength).set(prevRgba);
    new Uint8Array(core.memory.buffer, nextPtr, nextRgba.byteLength).set(nextRgba);
    const minOv = Math.max(16, Math.floor(Math.min(prevW, nextW) * 0.10));
    const maxOv = Math.max(minOv + 2, Math.min(prevW, nextW) - 4);
    const raw = core.find_horizontal_overlap_bidirectional(
      prevPtr,
      prevW,
      height,
      nextPtr,
      nextW,
      minOv,
      maxOv,
      dirMode
    );
    return decodeBidirectionalOverlap(raw);
  } finally {
    core.wasm_dealloc(prevPtr, prevRgba.byteLength);
    core.wasm_dealloc(nextPtr, nextRgba.byteLength);
  }
}

// ==================== Web Worker Offload for Visual Region Engine ====================
// Moves 60-180ms region_init() and cursor region_detect_at() off the UI main thread.
// Falls back transparently to main-thread WASM if Worker creation fails.

let regionWorker: Worker | null = null;
let regionWorkerFailed = false;
let regionWorkerReqSeq = 0;
let regionUsingMainFallback = false;

const pendingInitResolvers = new Map<number, (res: { ok: boolean; fetchFailed?: boolean }) => void>();
const pendingDetectResolvers = new Map<number, (rects: VisualRegionRect[]) => void>();

function getWasmAssetUrl(): string {
  return new URL("./pkg/screenshot_core.wasm", window.location.href).toString();
}

function getOrCreateRegionWorker(): Worker | null {
  if (regionWorkerFailed) return null;
  if (regionWorker) return regionWorker;
  if (typeof Worker === "undefined") {
    regionWorkerFailed = true;
    return null;
  }
  try {
    const worker = new Worker(new URL("./region-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "init-result") {
        const resolve = pendingInitResolvers.get(msg.reqId);
        if (resolve) {
          pendingInitResolvers.delete(msg.reqId);
          resolve({ ok: Boolean(msg.ok), fetchFailed: Boolean(msg.fetchFailed) });
        }
      } else if (msg.type === "detect-result") {
        const resolve = pendingDetectResolvers.get(msg.reqId);
        if (resolve) {
          pendingDetectResolvers.delete(msg.reqId);
          resolve(Array.isArray(msg.rects) ? msg.rects : []);
        }
      }
    };
    worker.onerror = () => {
      regionWorkerFailed = true;
      try {
        worker.terminate();
      } catch {
        // ignore
      }
      if (regionWorker === worker) {
        regionWorker = null;
      }
      for (const resolve of pendingInitResolvers.values()) resolve({ ok: false });
      pendingInitResolvers.clear();
      for (const resolve of pendingDetectResolvers.values()) resolve([]);
      pendingDetectResolvers.clear();
    };
    regionWorker = worker;
    return worker;
  } catch {
    regionWorkerFailed = true;
    return null;
  }
}

/** 预热视觉区域识别 Worker，提前在后台线程加载并编译 screenshot_core.wasm */
export function warmupRegionWorker(): void {
  const worker = getOrCreateRegionWorker();
  if (!worker) return;
  try {
    worker.postMessage({ type: "warmup", wasmUrl: getWasmAssetUrl() });
  } catch {
    // ignore
  }
}

/** 在 Web Worker 后台线程初始化视觉区域索引（优先 Worker 自主 fetch frameUrl 实现主线程 0 字节拷贝）；失败自动降级 */
export async function wasmRegionInitAsync(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  frameUrl?: string
): Promise<boolean> {
  const worker = getOrCreateRegionWorker();
  if (worker) {
    regionUsingMainFallback = false;
    if (frameUrl) {
      const reqId = ++regionWorkerReqSeq;
      const res = await new Promise<{ ok: boolean; fetchFailed?: boolean }>((resolve) => {
        pendingInitResolvers.set(reqId, resolve);
        try {
          worker.postMessage({
            type: "init",
            reqId,
            wasmUrl: getWasmAssetUrl(),
            frameUrl,
            width,
            height,
          });
        } catch {
          pendingInitResolvers.delete(reqId);
          resolve({ ok: false, fetchFailed: true });
        }
      });
      if (res.ok) return true;
      if (!res.fetchFailed && !regionWorkerFailed) return false;
    }

    if (!regionWorkerFailed) {
      const reqId = ++regionWorkerReqSeq;
      const copy = new Uint8Array(rgba.byteLength);
      copy.set(rgba);
      const res = await new Promise<{ ok: boolean }>((resolve) => {
        pendingInitResolvers.set(reqId, resolve);
        try {
          worker.postMessage(
            {
              type: "init",
              reqId,
              wasmUrl: getWasmAssetUrl(),
              rgba: copy.buffer,
              width,
              height,
            },
            [copy.buffer]
          );
        } catch {
          pendingInitResolvers.delete(reqId);
          resolve({ ok: false });
        }
      });
      if (res.ok) return true;
      if (!regionWorkerFailed) return false;
    }
  }
  regionUsingMainFallback = true;
  return wasmRegionInit(rgba, width, height);
}

/** 异步查询物理坐标 (px, py) 下的视觉区域（Worker 线程执行，主线程零阻塞） */
export function wasmDetectVisualRegionsAsync(
  px: number,
  py: number,
  bounds: { x: number; y: number; w: number; h: number }
): Promise<VisualRegionRect[]> {
  if (regionUsingMainFallback || regionWorkerFailed) {
    return Promise.resolve(wasmDetectVisualRegionsSync(px, py, bounds));
  }
  const worker = getOrCreateRegionWorker();
  if (!worker) {
    return Promise.resolve(wasmDetectVisualRegionsSync(px, py, bounds));
  }
  const reqId = ++regionWorkerReqSeq;
  return new Promise<VisualRegionRect[]>((resolve) => {
    pendingDetectResolvers.set(reqId, resolve);
    try {
      worker.postMessage({
        type: "detect",
        reqId,
        px,
        py,
        boundX: bounds.x,
        boundY: bounds.y,
        boundW: bounds.w,
        boundH: bounds.h,
      });
    } catch {
      pendingDetectResolvers.delete(reqId);
      resolve([]);
    }
  });
}

/** 释放视觉区域索引内存（同时清理 Worker 与主线程兜底态） */
export function wasmRegionFreeAsync(): void {
  for (const resolve of pendingDetectResolvers.values()) resolve([]);
  pendingDetectResolvers.clear();
  if (regionWorker) {
    try {
      regionWorker.postMessage({ type: "free" });
    } catch {
      // ignore
    }
  }
  if (regionUsingMainFallback) {
    wasmRegionFree();
    regionUsingMainFallback = false;
  }
}
