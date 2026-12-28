interface RegionWasmExports {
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
}

interface VisualRegionRect {
  x: number;
  y: number;
  w: number;
  h: number;
  kind: number;
  score: number;
}

type WorkerInMessage =
  | { type: "warmup"; wasmUrl: string }
  | {
      type: "init";
      reqId: number;
      wasmUrl: string;
      frameUrl?: string;
      rgba?: ArrayBuffer;
      width: number;
      height: number;
    }
  | {
      type: "detect";
      reqId: number;
      px: number;
      py: number;
      boundX: number;
      boundY: number;
      boundW: number;
      boundH: number;
    }
  | { type: "free" };

const REGION_MAX_RECTS = 6;
const REGION_OUT_BYTES = REGION_MAX_RECTS * 5 * 4;

let loadedCore: RegionWasmExports | null = null;
let corePromise: Promise<RegionWasmExports> | null = null;
let regionOutPtr = 0;
let regionReady = false;

async function ensureCore(wasmUrl: string): Promise<RegionWasmExports> {
  if (loadedCore) return loadedCore;
  if (corePromise) return corePromise;
  corePromise = (async () => {
    const resp = await fetch(wasmUrl);
    if (!resp.ok) {
      throw new Error(`Worker failed to load screenshot_core.wasm: HTTP ${resp.status}`);
    }
    const bytes = await resp.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    loadedCore = instance.exports as unknown as RegionWasmExports;
    return loadedCore;
  })().catch((err) => {
    corePromise = null;
    throw err;
  });
  return corePromise;
}

function freeRegionState(): void {
  regionReady = false;
  if (!loadedCore) return;
  try {
    loadedCore.region_free();
  } catch {
    // ignore
  }
  if (regionOutPtr !== 0) {
    try {
      loadedCore.wasm_dealloc(regionOutPtr, REGION_OUT_BYTES);
    } catch {
      // ignore
    }
    regionOutPtr = 0;
  }
}

self.onmessage = async (ev: MessageEvent<WorkerInMessage>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === "warmup") {
    try {
      await ensureCore(msg.wasmUrl);
    } catch {
      // ignore warmup error; init will retry or fall back
    }
    return;
  }

  if (msg.type === "free") {
    freeRegionState();
    return;
  }

  if (msg.type === "init") {
    try {
      let buf: ArrayBuffer | undefined = msg.rgba;
      if (!buf && msg.frameUrl) {
        try {
          const resp = await fetch(msg.frameUrl);
          if (!resp.ok) {
            self.postMessage({ type: "init-result", reqId: msg.reqId, ok: false, fetchFailed: true });
            return;
          }
          buf = await resp.arrayBuffer();
        } catch {
          self.postMessage({ type: "init-result", reqId: msg.reqId, ok: false, fetchFailed: true });
          return;
        }
      }
      if (!buf) {
        self.postMessage({ type: "init-result", reqId: msg.reqId, ok: false });
        return;
      }
      const core = await ensureCore(msg.wasmUrl);
      const rgba = new Uint8Array(buf);
      const len = rgba.byteLength;
      const ptr = core.wasm_alloc(len);
      if (!ptr) {
        regionReady = false;
        self.postMessage({ type: "init-result", reqId: msg.reqId, ok: false });
        return;
      }
      let ok = false;
      try {
        new Uint8Array(core.memory.buffer, ptr, len).set(rgba);
        ok = core.region_init(ptr, msg.width, msg.height) === 1;
        if (ok && regionOutPtr === 0) {
          regionOutPtr = core.wasm_alloc(REGION_OUT_BYTES);
        }
      } finally {
        core.wasm_dealloc(ptr, len);
      }
      regionReady = ok && regionOutPtr !== 0;
      self.postMessage({ type: "init-result", reqId: msg.reqId, ok: regionReady });
    } catch (err) {
      regionReady = false;
      self.postMessage({
        type: "init-result",
        reqId: msg.reqId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type === "detect") {
    if (!loadedCore || !regionReady || regionOutPtr === 0) {
      self.postMessage({ type: "detect-result", reqId: msg.reqId, rects: [] });
      return;
    }
    try {
      const count = loadedCore.region_detect_at(
        Math.max(0, Math.round(msg.px)),
        Math.max(0, Math.round(msg.py)),
        Math.max(0, Math.round(msg.boundX)),
        Math.max(0, Math.round(msg.boundY)),
        Math.max(1, Math.round(msg.boundW)),
        Math.max(1, Math.round(msg.boundH)),
        regionOutPtr,
        REGION_MAX_RECTS
      );
      if (count <= 0) {
        self.postMessage({ type: "detect-result", reqId: msg.reqId, rects: [] });
        return;
      }
      const view = new Uint32Array(loadedCore.memory.buffer, regionOutPtr, count * 5);
      const rects: VisualRegionRect[] = new Array(count);
      for (let i = 0; i < count; i++) {
        const packed = view[i * 5 + 4];
        rects[i] = {
          x: view[i * 5],
          y: view[i * 5 + 1],
          w: view[i * 5 + 2],
          h: view[i * 5 + 3],
          kind: packed >>> 16,
          score: packed & 0xffff,
        };
      }
      self.postMessage({ type: "detect-result", reqId: msg.reqId, rects });
    } catch {
      self.postMessage({ type: "detect-result", reqId: msg.reqId, rects: [] });
    }
  }
};
