import type { DesktopWindowInfo, LukitClient } from "@taolito/lukit-plugin-sdk";
import type { CaptureSessionPayload, PluginSettings } from "../sdk";
import type { UiTreeSpatialIndex } from "../ui-tree-index";
import {
  VISUAL_KIND_EDGE,
  VISUAL_KIND_FLOOD,
  VISUAL_KIND_ICON,
  VISUAL_KIND_TEXT_BLOCK,
  VISUAL_KIND_TEXT_LINE,
  wasmDetectVisualRegionsAsync,
  type VisualRegionRect,
} from "../wasm-bridge";
import {
  clampRectToBounds,
  distPointToRect,
  pointInRect,
  rectsAlmostEqual,
} from "./geometry";
import type { OverlayPhase, Rect, SnapCandidate } from "./types";

export interface SmartSnapContext {
  lukit: LukitClient;
  getPhase: () => OverlayPhase;
  getSettings: () => PluginSettings;
  getSession: () => CaptureSessionPayload | null;
  getSessionLoadSeq: () => number;
  getCursorPos: () => { x: number; y: number };
  getUiTreeIndex: () => UiTreeSpatialIndex | null;
  getWindowsList: () => DesktopWindowInfo[];
  isWasmRegionReady: () => boolean;
  scaleX: () => number;
  scaleY: () => number;
  cssToPhys: (x: number, y: number) => { x: number; y: number };
  rectCssToPhys: (r: Rect) => Rect;
  rectPhysToCss: (x: number, y: number, w: number, h: number) => Rect;
  getMonitorForPoint: (x: number, y: number) => Rect;
  scheduleFrame: (opts: { selection?: boolean; badge?: boolean }) => void;
}

export function createSmartSnapController(ctx: SmartSnapContext) {
  let regionStack: SnapCandidate[] = [];
  let regionLevelIdx = 0;
  let hoverSnapRect: Rect | null = null;
  let hoverSnapLabel = "";
  let uiaCacheRect: Rect | null = null;

  let cachedVisualRects: VisualRegionRect[] = [];
  let cachedVisualPos = { x: -9999, y: -9999 };
  let visualQuerySeq = 0;
  let visualQueryInFlight = false;
  let pendingVisualQuery: {
    cssX: number;
    cssY: number;
    physX: number;
    physY: number;
    bounds: { x: number; y: number; w: number; h: number };
    preserveLevel: boolean;
  } | null = null;

  let lastVisualQueryPos = { x: -9999, y: -9999 };
  let lastMovePos = { x: -9999, y: -9999 };
  let lastMoveAt = 0;
  let settleSnapTimer: number | null = null;
  let inspectSeq = 0;
  let lastInspectAt = 0;
  let lastInspectCursor = { x: -9999, y: -9999 };
  let inspectDebounceTimer: number | null = null;
  let lockedSnapCandidate: SnapCandidate | null = null;
  let expansionHysteresisTimer: number | null = null;
  let visualWaitTimer: number | null = null;
  let pendingExpansionCommit: { stack: SnapCandidate[]; levelIdx: number } | null = null;
  let userLockedLevel = false;
  let initialRevealPos: { x: number; y: number } | null = null;
  let stationaryUpgradedOnce = false;

  function clearSnapDeferTimers(): void {
    if (expansionHysteresisTimer) {
      window.clearTimeout(expansionHysteresisTimer);
      expansionHysteresisTimer = null;
    }
    if (visualWaitTimer) {
      window.clearTimeout(visualWaitTimer);
      visualWaitTimer = null;
    }
    pendingExpansionCommit = null;
  }

  function reset(): void {
    if (inspectDebounceTimer) {
      window.clearTimeout(inspectDebounceTimer);
      inspectDebounceTimer = null;
    }
    if (settleSnapTimer) {
      window.clearTimeout(settleSnapTimer);
      settleSnapTimer = null;
    }
    lastMovePos = { x: -9999, y: -9999 };
    lastMoveAt = 0;
    clearSnapDeferTimers();
    lockedSnapCandidate = null;
    userLockedLevel = false;
    initialRevealPos = null;
    stationaryUpgradedOnce = false;
    regionStack = [];
    regionLevelIdx = 0;
    hoverSnapRect = null;
    hoverSnapLabel = "";
    uiaCacheRect = null;
    cachedVisualRects = [];
    cachedVisualPos = { x: -9999, y: -9999 };
    visualQuerySeq++;
    visualQueryInFlight = false;
    pendingVisualQuery = null;
    lastVisualQueryPos = { x: -9999, y: -9999 };
    lastInspectCursor = { x: -9999, y: -9999 };
    inspectSeq++;
  }

  function pushUniqueCandidate(
    list: SnapCandidate[],
    rect: Rect,
    label: string,
    priority = 2,
    meta?: Partial<Omit<SnapCandidate, "rect" | "label" | "priority">>
  ): void {
    if (rect.w < 10 || rect.h < 10) return;
    const nextCand: SnapCandidate = {
      rect,
      label,
      priority,
      source: meta?.source ?? "visual",
      role: meta?.role,
      parentIdx: meta?.parentIdx,
      windowIdx: meta?.windowIdx,
      semanticTier: meta?.semanticTier ?? 0,
    };
    const small = rect.w <= 64 && rect.h <= 64;
    const posTol = small ? 5 : 8;
    const sizeTol = small ? 8 : 12;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (
        Math.abs(item.rect.x - rect.x) <= posTol &&
        Math.abs(item.rect.y - rect.y) <= posTol &&
        Math.abs(item.rect.w - rect.w) <= sizeTol &&
        Math.abs(item.rect.h - rect.h) <= sizeTol
      ) {
        const better =
          priority > item.priority ||
          (priority === item.priority && (nextCand.semanticTier ?? 0) > (item.semanticTier ?? 0));
        if (better) {
          list[i] = nextCand;
        }
        return;
      }
    }
    list.push(nextCand);
  }

  function applyRegionStackLevel(idx: number): void {
    if (regionStack.length === 0) {
      lockedSnapCandidate = null;
      if (hoverSnapRect !== null) {
        hoverSnapRect = null;
        hoverSnapLabel = "";
        ctx.scheduleFrame({ selection: true, badge: true });
      }
      return;
    }
    regionLevelIdx = Math.max(0, Math.min(regionStack.length - 1, idx));
    const picked = regionStack[regionLevelIdx];
    lockedSnapCandidate = picked;
    const changed = !rectsAlmostEqual(hoverSnapRect, picked.rect) || hoverSnapLabel !== picked.label;
    if (changed) {
      hoverSnapRect = picked.rect;
      hoverSnapLabel = picked.label;
      ctx.scheduleFrame({ selection: true, badge: true });
    }
  }

  function stepRegionLevel(delta: number): void {
    if (regionStack.length <= 1) return;
    clearSnapDeferTimers();
    userLockedLevel = true;
    initialRevealPos = null;
    const nextIdx = (regionLevelIdx + delta + regionStack.length) % regionStack.length;
    applyRegionStackLevel(nextIdx);
  }

  function scheduleVisualRegionQuery(
    cssX: number,
    cssY: number,
    physX: number,
    physY: number,
    bounds: { x: number; y: number; w: number; h: number },
    preserveLevel: boolean
  ): void {
    if (!ctx.getSettings().smartSnapElements || !ctx.isWasmRegionReady() || ctx.getPhase() !== "idle") return;
    pendingVisualQuery = { cssX, cssY, physX, physY, bounds, preserveLevel };
    if (visualQueryInFlight) return;

    const pump = () => {
      const job = pendingVisualQuery;
      if (!job || !ctx.isWasmRegionReady() || ctx.getPhase() !== "idle") {
        visualQueryInFlight = false;
        pendingVisualQuery = null;
        return;
      }
      pendingVisualQuery = null;
      visualQueryInFlight = true;
      const seq = ++visualQuerySeq;
      const loadSeq = ctx.getSessionLoadSeq();
      void wasmDetectVisualRegionsAsync(job.physX, job.physY, job.bounds)
        .then((rects) => {
          if (seq === visualQuerySeq && loadSeq === ctx.getSessionLoadSeq() && ctx.getPhase() === "idle") {
            cachedVisualRects = rects;
            cachedVisualPos = { x: job.cssX, y: job.cssY };
            if (visualWaitTimer) {
              window.clearTimeout(visualWaitTimer);
              visualWaitTimer = null;
            }
            const cp = ctx.getCursorPos();
            rebuildRegionStack(cp.x, cp.y, job.preserveLevel || userLockedLevel, true);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (pendingVisualQuery && loadSeq === ctx.getSessionLoadSeq() && ctx.getPhase() === "idle") {
            pump();
          } else {
            visualQueryInFlight = false;
          }
        });
    };
    pump();
  }

  function rebuildRegionStack(
    cssX: number,
    cssY: number,
    preserveLevel: boolean,
    skipAsyncVisual = false
  ): void {
    const settings = ctx.getSettings();
    if (!settings.smartSnapWindows) {
      clearSnapDeferTimers();
      regionStack = [];
      applyRegionStackLevel(0);
      return;
    }

    const session = ctx.getSession();
    const uiTreeIndex = ctx.getUiTreeIndex();
    const windowsList = ctx.getWindowsList();
    const mon = ctx.getMonitorForPoint(cssX, cssY);
    const phys = ctx.cssToPhys(cssX, cssY);
    const absX = (session?.virtualX ?? 0) + phys.x;
    const absY = (session?.virtualY ?? 0) + phys.y;
    const candidates: SnapCandidate[] = [];

    // 1. O(1) full-screen UIA Spatial Index lookup with Z-Order occlusion
    let matchedWin: Rect | null = null;
    const uiaQuery = uiTreeIndex ? uiTreeIndex.queryAt(absX, absY) : null;
    if (uiaQuery?.topWindow) {
      const b = uiaQuery.topWindow.bounds;
      matchedWin = clampRectToBounds(ctx.rectPhysToCss(b.x, b.y, b.width, b.height), mon);
    } else {
      for (const win of windowsList) {
        const b = win.bounds;
        if (absX >= b.x && absX < b.x + b.width && absY >= b.y && absY < b.y + b.height) {
          const clamped = clampRectToBounds(ctx.rectPhysToCss(b.x, b.y, b.width, b.height), mon);
          if (clamped) {
            matchedWin = clamped;
            break;
          }
        }
      }
    }

    const searchBoundCss = matchedWin ?? mon;

    // 2. UIA control hierarchy chain (priority 3)
    let hasSemanticUiaItem = false;
    if (settings.smartSnapElements && uiaQuery && uiaQuery.hits.length > 0) {
      for (let i = 0; i < uiaQuery.hits.length; i++) {
        const hit = uiaQuery.hits[i];
        if (hit.isWindowRoot) continue;
        const b = hit.bounds;
        const clamped = clampRectToBounds(ctx.rectPhysToCss(b.x, b.y, b.width, b.height), searchBoundCss);
        if (clamped && pointInRect(clamped, cssX, cssY)) {
          if (clamped.w * clamped.h >= mon.w * mon.h * 0.94) continue;
          if (hit.semanticTier === 2) hasSemanticUiaItem = true;
          pushUniqueCandidate(candidates, clamped, hit.label, 3, {
            source: "uia",
            role: hit.role,
            parentIdx: hit.parentIdx,
            windowIdx: hit.windowIdx,
            semanticTier: hit.semanticTier,
          });
        }
      }
    }

    // 2.5 List gap sibling snap (avoid flashing back to parent container across 2-14px row gaps)
    if (
      settings.smartSnapElements &&
      !hasSemanticUiaItem &&
      uiTreeIndex?.hasNodes &&
      lockedSnapCandidate?.source === "uia" &&
      lockedSnapCandidate.semanticTier === 2 &&
      lockedSnapCandidate.windowIdx !== undefined &&
      lockedSnapCandidate.windowIdx >= 0 &&
      uiaQuery &&
      uiaQuery.topWindowOrigIdx === lockedSnapCandidate.windowIdx
    ) {
      const gapPx = Math.round(14 * Math.max(ctx.scaleX(), ctx.scaleY()));
      const sibling = uiTreeIndex.findNearestSiblingItem(
        absX,
        absY,
        lockedSnapCandidate.parentIdx ?? -1,
        lockedSnapCandidate.windowIdx,
        gapPx
      );
      if (sibling) {
        const sb = sibling.bounds;
        const clampedSib = clampRectToBounds(ctx.rectPhysToCss(sb.x, sb.y, sb.width, sb.height), searchBoundCss);
        if (clampedSib && distPointToRect(cssX, cssY, clampedSib) <= 12) {
          hasSemanticUiaItem = true;
          pushUniqueCandidate(candidates, clampedSib, sibling.label, 3, {
            source: "uia",
            role: sibling.role,
            parentIdx: sibling.parentIdx,
            windowIdx: sibling.windowIdx,
            semanticTier: sibling.semanticTier,
          });
        }
      }
    }

    // 3. WASM visual fusion (full fallback or lightweight in-row TEXT_LINE detection)
    const hasDirectUiaText = candidates.some(
      (c) => c.source === "uia" && (c.role === "text" || c.role === "hyperlink")
    );
    const smallestUiaRow = hasSemanticUiaItem
      ? candidates
          .filter((c) => c.source === "uia" && c.semanticTier === 2)
          .sort((a, b) => a.rect.w * a.rect.h - b.rect.w * b.rect.h)[0] ?? null
      : null;
    const textOnlyInRowMode = Boolean(hasSemanticUiaItem && !hasDirectUiaText && smallestUiaRow);

    let waitingForWorker = false;
    if (settings.smartSnapElements && ctx.isWasmRegionReady() && (!hasSemanticUiaItem || textOnlyInRowMode)) {
      const queryBoundCss = textOnlyInRowMode && smallestUiaRow ? smallestUiaRow.rect : searchBoundCss;
      const queryBoundPhys = ctx.rectCssToPhys(queryBoundCss);
      if (!skipAsyncVisual) {
        scheduleVisualRegionQuery(cssX, cssY, phys.x, phys.y, queryBoundPhys, preserveLevel);
      }
      const cacheFresh =
        cachedVisualRects.length > 0 && Math.hypot(cssX - cachedVisualPos.x, cssY - cachedVisualPos.y) <= 16;
      if (cacheFresh) {
        const sx = ctx.scaleX();
        const sy = ctx.scaleY();
        const rowArea = smallestUiaRow ? smallestUiaRow.rect.w * smallestUiaRow.rect.h : Infinity;
        for (let i = 0; i < cachedVisualRects.length; i++) {
          const vr = cachedVisualRects[i];
          if (textOnlyInRowMode && vr.kind !== VISUAL_KIND_TEXT_LINE) continue;
          const cssRect: Rect = {
            x: vr.x / sx,
            y: vr.y / sy,
            w: vr.w / sx,
            h: vr.h / sy,
          };
          const clamped = clampRectToBounds(cssRect, queryBoundCss);
          if (clamped && pointInRect(clamped, cssX, cssY)) {
            if (textOnlyInRowMode && clamped.w * clamped.h >= rowArea * 0.88) continue;
            const lbl =
              vr.kind === VISUAL_KIND_ICON
                ? "图标"
                : vr.kind === VISUAL_KIND_TEXT_LINE
                  ? "文字"
                  : vr.kind === VISUAL_KIND_TEXT_BLOCK
                    ? "文本块"
                    : vr.kind === VISUAL_KIND_FLOOD
                      ? "视觉元素"
                      : vr.kind === VISUAL_KIND_EDGE
                        ? "视觉区域"
                        : "视觉区域";
            pushUniqueCandidate(candidates, clamped, lbl, 2, {
              source: "visual",
              role: vr.kind === VISUAL_KIND_TEXT_LINE ? "text" : undefined,
              semanticTier: vr.kind === VISUAL_KIND_TEXT_LINE ? 1 : 2,
            });
          }
        }
      } else if (!skipAsyncVisual && !textOnlyInRowMode) {
        waitingForWorker = true;
      }
    }

    // 4. Legacy single-point UIA fallback
    if (settings.smartSnapElements && !uiTreeIndex?.hasNodes && uiaCacheRect && pointInRect(uiaCacheRect, cssX, cssY)) {
      const clampedUia = clampRectToBounds(uiaCacheRect, searchBoundCss);
      if (clampedUia) {
        pushUniqueCandidate(candidates, clampedUia, "UI 控件", 3, {
          source: "uia",
          semanticTier: 2,
        });
      }
    }

    // 5. Outer hierarchy levels: window & monitor
    if (matchedWin) {
      pushUniqueCandidate(candidates, matchedWin, "应用窗口", 3, {
        source: "window",
        semanticTier: 0,
      });
    }
    pushUniqueCandidate(candidates, mon, "当前屏幕", 1, {
      source: "monitor",
      semanticTier: 0,
    });

    candidates.sort((a, b) => {
      const diff = a.rect.w * a.rect.h - b.rect.w * b.rect.h;
      if (diff !== 0) return diff;
      const tierDiff = (b.semanticTier ?? 0) - (a.semanticTier ?? 0);
      if (tierDiff !== 0) return tierDiff;
      return b.priority - a.priority;
    });

    // 6. PixPin-style default target: text on text, full list row on whitespace
    let defaultIdx = 0;
    const topCand = candidates[0];
    const isDirectText =
      (topCand?.source === "uia" && (topCand.role === "text" || topCand.role === "hyperlink")) ||
      (topCand?.source === "visual" && topCand.role === "text");
    if (hasSemanticUiaItem && !isDirectText) {
      const semIdx = candidates.findIndex((c) => c.source === "uia" && c.semanticTier === 2);
      if (semIdx >= 0) defaultIdx = semIdx;
    }

    if (preserveLevel && hoverSnapRect && pointInRect(hoverSnapRect, cssX, cssY)) {
      const matchIdx = candidates.findIndex((c) => rectsAlmostEqual(c.rect, hoverSnapRect));
      if (matchIdx >= 0) {
        clearSnapDeferTimers();
        regionStack = candidates;
        applyRegionStackLevel(matchIdx);
        return;
      }
    }

    const nextTarget = candidates[defaultIdx];

    // 7. Suppress async Worker gap flash
    if (!preserveLevel && waitingForWorker && lockedSnapCandidate && hoverSnapRect && nextTarget) {
      const curArea = Math.max(1, lockedSnapCandidate.rect.w * lockedSnapCandidate.rect.h);
      const nextArea = nextTarget.rect.w * nextTarget.rect.h;
      if (nextArea > curArea * 2.5 && distPointToRect(cssX, cssY, lockedSnapCandidate.rect) <= 40) {
        if (visualWaitTimer) window.clearTimeout(visualWaitTimer);
        visualWaitTimer = window.setTimeout(() => {
          visualWaitTimer = null;
          if (ctx.getPhase() === "idle") {
            const cp = ctx.getCursorPos();
            rebuildRegionStack(cp.x, cp.y, false, true);
          }
        }, 55);
        return;
      }
    }

    // 8. Schmitt Trigger expansion hysteresis (0ms for text <-> row, 110ms for giant container jump)
    if (
      !preserveLevel &&
      !userLockedLevel &&
      lockedSnapCandidate &&
      hoverSnapRect &&
      nextTarget &&
      !rectsAlmostEqual(lockedSnapCandidate.rect, nextTarget.rect)
    ) {
      const curArea = Math.max(1, lockedSnapCandidate.rect.w * lockedSnapCandidate.rect.h);
      const nextArea = nextTarget.rect.w * nextTarget.rect.h;
      const curRect = lockedSnapCandidate.rect;
      const nextRect = nextTarget.rect;
      const enclosesCurrent =
        nextRect.x <= curRect.x + 6 &&
        nextRect.y <= curRect.y + 6 &&
        nextRect.x + nextRect.w >= curRect.x + curRect.w - 6 &&
        nextRect.y + nextRect.h >= curRect.y + curRect.h - 6;
      const isRowToTextExit =
        lockedSnapCandidate.role === "text" && nextTarget.source === "uia" && nextTarget.semanticTier === 2;
      const isSuddenExpansion = !isRowToTextExit && nextArea > curArea * 3.0 && enclosesCurrent;

      if (isSuddenExpansion) {
        pendingExpansionCommit = { stack: candidates, levelIdx: defaultIdx };
        if (!expansionHysteresisTimer) {
          expansionHysteresisTimer = window.setTimeout(() => {
            expansionHysteresisTimer = null;
            const commit = pendingExpansionCommit;
            pendingExpansionCommit = null;
            if (commit && ctx.getPhase() === "idle") {
              regionStack = commit.stack;
              applyRegionStackLevel(commit.levelIdx);
            }
          }, 110);
        }
        return;
      }
    }

    clearSnapDeferTimers();
    regionStack = candidates;
    applyRegionStackLevel(defaultIdx);
  }

  function updateSmartSnap(cssX: number, cssY: number): void {
    const settings = ctx.getSettings();
    if (!settings.smartSnapWindows) {
      clearSnapDeferTimers();
      regionStack = [];
      applyRegionStackLevel(0);
      return;
    }

    if (
      initialRevealPos &&
      Math.hypot(cssX - initialRevealPos.x, cssY - initialRevealPos.y) >= 3
    ) {
      initialRevealPos = null;
    }

    if (uiaCacheRect && !pointInRect(uiaCacheRect, cssX, cssY)) {
      uiaCacheRect = null;
    }

    const nowMove = performance.now();
    const moveDt = Math.max(1, nowMove - lastMoveAt);
    const moveDist = lastMoveAt > 0 ? Math.hypot(cssX - lastMovePos.x, cssY - lastMovePos.y) : 0;
    const isFastMove = lastMoveAt > 0 && moveDt < 80 && moveDist / moveDt > 1.25;
    lastMovePos = { x: cssX, y: cssY };
    lastMoveAt = nowMove;

    const distVisual = Math.hypot(cssX - lastVisualQueryPos.x, cssY - lastVisualQueryPos.y);
    const insideCurrent = hoverSnapRect !== null && pointInRect(hoverSnapRect, cssX, cssY);
    if (!insideCurrent) {
      userLockedLevel = false;
    }
    if (!insideCurrent || distVisual >= 8) {
      lastVisualQueryPos = { x: cssX, y: cssY };
      rebuildRegionStack(cssX, cssY, insideCurrent && userLockedLevel, isFastMove);
      if (isFastMove) {
        if (settleSnapTimer) window.clearTimeout(settleSnapTimer);
        settleSnapTimer = window.setTimeout(() => {
          settleSnapTimer = null;
          if (ctx.getPhase() === "idle") {
            const cp = ctx.getCursorPos();
            rebuildRegionStack(cp.x, cp.y, userLockedLevel, false);
          }
        }, 45);
      } else if (settleSnapTimer) {
        window.clearTimeout(settleSnapTimer);
        settleSnapTimer = null;
      }
    }
    if (isFastMove) return;

    if (!settings.smartSnapElements) return;
    const uiTreeIndex = ctx.getUiTreeIndex();
    const hasSnapshot = Boolean(uiTreeIndex?.hasNodes);
    const lockedArea = lockedSnapCandidate
      ? lockedSnapCandidate.rect.w * lockedSnapCandidate.rect.h
      : 0;
    const needsDeepRefinement =
      !hasSnapshot ||
      !lockedSnapCandidate ||
      lockedSnapCandidate.source !== "uia" ||
      ((lockedSnapCandidate.semanticTier ?? 0) === 0 && lockedArea > 8000);
    if (!needsDeepRefinement) return;

    const movedDist = Math.hypot(cssX - lastInspectCursor.x, cssY - lastInspectCursor.y);
    const now = performance.now();

    const runInspect = () => {
      if (ctx.getPhase() !== "idle") return;
      const cp = ctx.getCursorPos();
      lastInspectAt = performance.now();
      lastInspectCursor = { x: cp.x, y: cp.y };
      const seq = ++inspectSeq;
      const p = ctx.cssToPhys(cp.x, cp.y);
      const session = ctx.getSession();
      const ax = (session?.virtualX ?? 0) + p.x;
      const ay = (session?.virtualY ?? 0) + p.y;
      const curMon = ctx.getMonitorForPoint(cp.x, cp.y);

      void ctx.lukit.screen
        .inspectElementAt(ax, ay, {
          includeAncestors: true,
          includeSiblings: true,
          maxAncestors: 24,
          maxSiblings: 64,
          maxDepth: 48,
          timeBudgetMs: 45,
        })
        .then((res) => {
          if (seq !== inspectSeq || ctx.getPhase() !== "idle") return;
          const elem = res?.element;
          const b = elem?.bounds;
          if (!elem || !b || b.width < 8 || b.height < 8) return;
          const curIdx = ctx.getUiTreeIndex();
          const curPos = ctx.getCursorPos();
          if (curIdx?.hasWindows) {
            const changed = curIdx.ingestInspectElementResult(ax, ay, elem);
            if (changed > 0) {
              rebuildRegionStack(curPos.x, curPos.y, false, true);
            }
          } else {
            const cssRect = clampRectToBounds(ctx.rectPhysToCss(b.x, b.y, b.width, b.height), curMon);
            if (!cssRect || !pointInRect(cssRect, curPos.x, curPos.y)) return;
            if (cssRect.w * cssRect.h >= curMon.w * curMon.h * 0.92) return;
            uiaCacheRect = cssRect;
            rebuildRegionStack(curPos.x, curPos.y, true);
          }
        })
        .catch(() => {});
    };

    if (inspectDebounceTimer) window.clearTimeout(inspectDebounceTimer);
    const delayMs = hasSnapshot ? 55 : 140;
    if (movedDist >= 6 || now - lastInspectAt >= 200) {
      inspectDebounceTimer = window.setTimeout(runInspect, delayMs);
    }
  }

  function invalidateAndRefresh(cssX: number, cssY: number): void {
    lastVisualQueryPos = { x: -9999, y: -9999 };
    updateSmartSnap(cssX, cssY);
  }

  function setInitialUiaRect(rect: Rect | null): void {
    uiaCacheRect = rect;
  }

  function isFineCandidate(c: SnapCandidate | null): boolean {
    return Boolean(c && (c.source === "uia" || c.source === "visual"));
  }

  /**
   * PixPin 风格首帧一步亮框：同步产出初始吸附结果，不触发延迟二次单点探测或异步视觉收缩。
   * 若首帧已拿到精细控件框，锁定静止态，后续后台 UI 树与 WASM 仅静默预热，直到鼠标移动。
   */
  function revealInitialSnap(cssX: number, cssY: number): void {
    initialRevealPos = { x: cssX, y: cssY };
    stationaryUpgradedOnce = false;
    lastVisualQueryPos = { x: cssX, y: cssY };
    rebuildRegionStack(cssX, cssY, false, true);
    if (isFineCandidate(lockedSnapCandidate)) {
      stationaryUpgradedOnce = true;
    }
  }

  /**
   * 后台数据源（完整 UI 树 / WASM 视觉索引 / 迟到单点探测）就绪回调：
   * - 鼠标仍在初始落点静止且已亮出精细框：静默预热索引，不原地收缩选框。
   * - 鼠标仍在初始落点静止且首帧仅回退到粗粒度窗口/屏幕：最多允许平滑升级一次。
   * - 鼠标已移动：立即按常规逻辑刷新。
   */
  function onBackgroundSourceReady(cssX: number, cssY: number): void {
    if (ctx.getPhase() !== "idle") return;
    if (initialRevealPos !== null) {
      if (stationaryUpgradedOnce) return;
      lastVisualQueryPos = { x: -9999, y: -9999 };
      rebuildRegionStack(cssX, cssY, false, false);
      if (isFineCandidate(lockedSnapCandidate)) {
        stationaryUpgradedOnce = true;
      }
      return;
    }
    invalidateAndRefresh(cssX, cssY);
  }

  return {
    reset,
    invalidateAndRefresh,
    setInitialUiaRect,
    revealInitialSnap,
    onBackgroundSourceReady,
    clearSnapDeferTimers,
    rebuildRegionStack,
    updateSmartSnap,
    stepRegionLevel,
    getHoverSnapRect: () => hoverSnapRect,
    getHoverSnapLabel: () => hoverSnapLabel,
    getRegionStackLength: () => regionStack.length,
    getRegionLevelIdx: () => regionLevelIdx,
  };
}
