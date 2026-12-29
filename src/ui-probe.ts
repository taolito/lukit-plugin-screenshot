import type {
  DisplayRect,
  ElementCandidateRect,
  ElementRectInfo,
  InspectElementOptions,
  LukitClient,
  ScreenCaptureOptions,
  ScreenCaptureResult,
  UiElementRole,
} from "@taolito/lukit-plugin-sdk";

/** 宿主 P0-1 扩展的 screen.capture 参数（与抓屏并行探测初始元素 + 后台预热内存空间索引） */
export interface ScreenCaptureWithProbeOptions extends ScreenCaptureOptions {
  /** 是否与抓屏并行探测当前光标处初始 UI 元素（零遮罩干扰） */
  includeInitialElement?: boolean;
  /** 探测初始元素时是否返回祖先链 */
  includeAncestors?: boolean;
  /** 探测初始元素时是否返回兄弟列表 */
  includeSiblings?: boolean;
  maxAncestors?: number;
  maxSiblings?: number;
  maxDepth?: number;
  timeBudgetMs?: number;
  /** 是否在抓屏同时后台预热宿主内存空间索引（IndexedUiSnapshot） */
  preloadUiSnapshot?: boolean;
}

/** 宿主 P0-1 扩展的 screen.capture 返回值 */
export interface ScreenCaptureWithProbeResult extends ScreenCaptureResult {
  initialElement?: ElementRectInfo | null;
  cursor?: { x: number; y: number } | null;
  uiSnapshotPreloading?: boolean;
}

/** 宿主 P0-2 扩展的单点探测参数（常驻 UIA 工作线程 + latest-wins 单槽队列） */
export interface InspectElementWithLatestWinsOptions extends InspectElementOptions {
  /** 快速移动鼠标时丢弃过期坐标，仅执行最新请求（宿主默认 true） */
  latestWins?: boolean;
}

/** 宿主 P1 内存空间索引 hit-test 参数 */
export interface UiProbeHitTestOptions {
  includeAncestors?: boolean;
  maxAncestors?: number;
  /** 快照未命中或命中粗粒度容器时是否自动回退到常驻 UIA 线程实时探测 */
  fallbackToUia?: boolean;
  includeSiblings?: boolean;
  maxSiblings?: number;
  maxDepth?: number;
  timeBudgetMs?: number;
  latestWins?: boolean;
}

/** 附带归一化语义角色的探测元素（兼容宿主直接返回的 role / controlTypeId） */
export interface ProbedElementRectInfo extends ElementRectInfo {
  role?: UiElementRole;
  controlTypeId?: number;
}

/** 归一化后的 ui.hitTest 返回结果 */
export interface UiProbeHitTestNormalized {
  hit: boolean;
  source: string;
  element: ProbedElementRectInfo | null;
}

interface UiProbeClientNamespace {
  inspectAt?: (
    x: number,
    y: number,
    opts?: InspectElementWithLatestWinsOptions
  ) => Promise<{ element?: ElementRectInfo | null }>;
  hitTest?: (x: number, y: number, opts?: UiProbeHitTestOptions) => Promise<unknown>;
  clearSnapshot?: () => Promise<{ ok?: boolean }>;
}

type LukitClientWithUiProbe = LukitClient & {
  uiProbe?: UiProbeClientNamespace;
  invoke: (action: string, payload?: unknown, timeoutMs?: number) => Promise<unknown>;
};

let hostUiProbeSupported: boolean | null = null;

export function isHostUiProbeSupported(): boolean {
  return hostUiProbeSupported !== false;
}

function isUnknownActionError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes("unknown action") ||
    msg.includes("unsupported action") ||
    msg.includes("not found") ||
    msg.includes("not implemented") ||
    msg.includes("未知动作") ||
    msg.includes("不支持")
  );
}

function isValidRect(r: unknown): r is DisplayRect {
  if (!r || typeof r !== "object") return false;
  const o = r as Record<string, unknown>;
  return (
    typeof o.x === "number" &&
    typeof o.y === "number" &&
    typeof o.width === "number" &&
    typeof o.height === "number" &&
    o.width >= 8 &&
    o.height >= 8
  );
}

function normalizeCandidateList(
  raw: unknown,
  defaultOffset: number
): ElementCandidateRect[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ElementCandidateRect[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as Record<string, unknown> | null;
    if (!item || typeof item !== "object" || !isValidRect(item.bounds)) continue;
    out.push({
      bounds: item.bounds,
      role: typeof item.role === "string" ? (item.role as UiElementRole) : undefined,
      controlTypeId: typeof item.controlTypeId === "number" ? item.controlTypeId : undefined,
      depthOffset: typeof item.depthOffset === "number" ? item.depthOffset : defaultOffset - i,
    });
  }
  return out.length > 0 ? out : undefined;
}

function normalizeHitTestResponse(raw: unknown): UiProbeHitTestNormalized {
  if (!raw || typeof raw !== "object") {
    return { hit: false, source: "miss", element: null };
  }
  const obj = raw as Record<string, unknown>;
  const source = typeof obj.source === "string" ? obj.source : "snapshot";
  const rawElem = obj.element as Record<string, unknown> | null | undefined;
  if (!rawElem || typeof rawElem !== "object" || !isValidRect(rawElem.bounds)) {
    return { hit: false, source, element: null };
  }

  const windowBounds: DisplayRect = isValidRect(rawElem.windowBounds)
    ? rawElem.windowBounds
    : { x: 0, y: 0, width: 0, height: 0 };

  const element: ProbedElementRectInfo = {
    hwnd: typeof rawElem.hwnd === "string" ? rawElem.hwnd : "",
    title: typeof rawElem.title === "string" ? rawElem.title : "",
    className: typeof rawElem.className === "string" ? rawElem.className : "",
    processName: typeof rawElem.processName === "string" ? rawElem.processName : "",
    bounds: rawElem.bounds,
    windowBounds,
    source: typeof rawElem.source === "string" ? rawElem.source : source,
    role: typeof rawElem.role === "string" ? (rawElem.role as UiElementRole) : undefined,
    controlTypeId: typeof rawElem.controlTypeId === "number" ? rawElem.controlTypeId : undefined,
    ancestors:
      normalizeCandidateList(rawElem.ancestors, -1) ?? normalizeCandidateList(obj.ancestors, -1),
    siblings:
      normalizeCandidateList(rawElem.siblings, 0) ?? normalizeCandidateList(obj.siblings, 0),
  };
  return { hit: true, source, element };
}

/**
 * P0-1：调用 screen.capture，附带 includeInitialElement 与 preloadUiSnapshot。
 */
export async function captureScreenWithProbe(
  lukit: LukitClient,
  opts: ScreenCaptureWithProbeOptions
): Promise<ScreenCaptureWithProbeResult> {
  return (await lukit.screen.capture(opts as ScreenCaptureOptions)) as ScreenCaptureWithProbeResult;
}

/**
 * P0-2 / P2：通过宿主常驻 UIA 工作线程 + latest-wins 单槽队列探测坐标处 UI 元素。
 * 优先走 ui.inspectAt，旧宿主自动回退 screen.inspectElementAt。
 */
export async function uiProbeInspectAt(
  lukit: LukitClient,
  x: number,
  y: number,
  opts?: InspectElementWithLatestWinsOptions
): Promise<{ element: ElementRectInfo | null }> {
  const payload: InspectElementWithLatestWinsOptions = {
    latestWins: true,
    ...(opts ?? {}),
  };
  const client = lukit as LukitClientWithUiProbe;

  if (hostUiProbeSupported !== false) {
    try {
      const res = client.uiProbe?.inspectAt
        ? await client.uiProbe.inspectAt(x, y, payload)
        : ((await client.invoke("ui.inspectAt", { x, y, ...payload })) as {
            element?: ElementRectInfo | null;
          });
      hostUiProbeSupported = true;
      return { element: res?.element ?? null };
    } catch (err) {
      if (isUnknownActionError(err)) {
        hostUiProbeSupported = false;
      }
    }
  }

  return lukit.screen.inspectElementAt(x, y, payload as InspectElementOptions);
}

/**
 * P1 / P2：查询宿主内存空间索引（IndexedUiSnapshot）的微秒级纯内存 hit-test。
 * 旧宿主不支持 ui.hitTest 时返回 null 并记忆降级标记。
 */
export async function uiProbeHitTest(
  lukit: LukitClient,
  x: number,
  y: number,
  opts?: UiProbeHitTestOptions
): Promise<UiProbeHitTestNormalized | null> {
  if (hostUiProbeSupported === false) return null;
  const client = lukit as LukitClientWithUiProbe;
  const payload: UiProbeHitTestOptions = {
    includeAncestors: true,
    maxAncestors: 24,
    fallbackToUia: false,
    ...(opts ?? {}),
  };
  try {
    const raw = client.uiProbe?.hitTest
      ? await client.uiProbe.hitTest(x, y, payload)
      : await client.invoke("ui.hitTest", { x, y, ...payload });
    hostUiProbeSupported = true;
    return normalizeHitTestResponse(raw);
  } catch (err) {
    if (isUnknownActionError(err)) {
      hostUiProbeSupported = false;
    }
    return null;
  }
}

/**
 * P2：截图退出或隐藏复用窗口时，主动释放宿主侧 IndexedUiSnapshot 缓存内存。
 */
export async function uiProbeClearSnapshot(lukit: LukitClient): Promise<void> {
  if (hostUiProbeSupported === false) return;
  const client = lukit as LukitClientWithUiProbe;
  try {
    if (client.uiProbe?.clearSnapshot) {
      await client.uiProbe.clearSnapshot();
    } else {
      await client.invoke("ui.clearSnapshot", {});
    }
    hostUiProbeSupported = true;
  } catch (err) {
    if (isUnknownActionError(err)) {
      hostUiProbeSupported = false;
    }
  }
}
