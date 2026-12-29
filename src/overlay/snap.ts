import type {
  DesktopWindowInfo,
  ElementRectInfo,
  LukitClient,
  UiElementRole,
} from "@taolito/lukit-plugin-sdk";
import type { CaptureSessionPayload, PluginSettings } from "../sdk";
import {
  getRoleSemanticTier,
  isCompactAtomicLeaf,
  normalizeUiRole,
  roleToChineseLabel,
  type UiTreeSpatialIndex,
} from "../ui-tree-index";
import {
  isHostUiProbeSupported,
  uiProbeHitTest,
  uiProbeInspectAt,
  type ProbedElementRectInfo,
} from "../ui-probe";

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
  isHostUiSnapshotActive: () => boolean;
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
  let initialElement: ElementRectInfo | null = null;

  // P1 宿主内存空间索引（IndexedUiSnapshot）单槽 latest-wins 查询队列
  let hitTestSeq = 0;
  let hitTestInFlight = false;
  let pendingHitTest: { cssX: number; cssY: number; absX: number; absY: number } | null = null;
  let lastHitTestPos = { x: -9999, y: -9999 };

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
    initialElement = null;
    hitTestSeq++;
    hitTestInFlight = false;
    pendingHitTest = null;
    lastHitTestPos = { x: -9999, y: -9999 };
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
      liveVerified: meta?.liveVerified ?? false,
    };
    const small = rect.w <= 64 && rect.h <= 64;
    const posTol = small ? 2 : 4;
    const sizeTol = small ? 3 : 6;
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      if (
        Math.abs(item.rect.x - rect.x) <= posTol &&
        Math.abs(item.rect.y - rect.y) <= posTol &&
        Math.abs(item.rect.w - rect.w) <= sizeTol &&
        Math.abs(item.rect.h - rect.h) <= sizeTol
      ) {
        const mergedLive = Boolean(item.liveVerified || nextCand.liveVerified);
        const better =
          priority > item.priority ||
          (priority === item.priority &&
            (rect.w * rect.h < item.rect.w * item.rect.h ||
              (nextCand.semanticTier ?? 0) > (item.semanticTier ?? 0)));
        if (better) {
          list[i] = { ...nextCand, liveVerified: mergedLive };
        } else if (mergedLive && !item.liveVerified) {
          list[i] = { ...item, liveVerified: true };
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

    if (!matchedWin && initialElement?.windowBounds) {
      const wb = initialElement.windowBounds;
      if (
        wb.width >= 24 &&
        wb.height >= 24 &&
        absX >= wb.x &&
        absX < wb.x + wb.width &&
        absY >= wb.y &&
        absY < wb.y + wb.height
      ) {
        matchedWin = clampRectToBounds(ctx.rectPhysToCss(wb.x, wb.y, wb.width, wb.height), mon);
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
            liveVerified: hit.liveVerified,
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

    // 3. WASM visual fusion (full fallback or in-row sub-element detection for text/paragraphs/avatars/icons)
    const smallestUiaRow = hasSemanticUiaItem
      ? candidates
          .filter((c) => c.source === "uia" && c.semanticTier === 2)
          .sort((a, b) => a.rect.w * a.rect.h - b.rect.w * b.rect.h)[0] ?? null
      : null;
    const uiaRowArea = smallestUiaRow ? smallestUiaRow.rect.w * smallestUiaRow.rect.h : Infinity;
    // 若 UIA 已有明显小于当前行的紧凑文字/图片叶子（< 行面积 72%），直接复用 UIA；
    // 否则（如微信 Kids=0 的 ListItem 或满宽文字 DOM）启用行内 WASM 视觉下钻，精确定位文字行/文本块/头像图标。
    const hasTightUiaSubLeaf = candidates.some(
      (c) =>
        c.source === "uia" &&
        (c.role === "text" || c.role === "image") &&
        c.rect.w * c.rect.h < uiaRowArea * 0.72
    );
    const subItemInRowMode = Boolean(hasSemanticUiaItem && !hasTightUiaSubLeaf && smallestUiaRow);

    let waitingForWorker = false;
    if (settings.smartSnapElements && ctx.isWasmRegionReady() && (!hasSemanticUiaItem || subItemInRowMode)) {
      const queryBoundCss = subItemInRowMode && smallestUiaRow ? smallestUiaRow.rect : searchBoundCss;
      const queryBoundPhys = ctx.rectCssToPhys(queryBoundCss);
      if (!skipAsyncVisual) {
        scheduleVisualRegionQuery(cssX, cssY, phys.x, phys.y, queryBoundPhys, preserveLevel);
      }
      const cacheFresh =
        cachedVisualRects.length > 0 && Math.hypot(cssX - cachedVisualPos.x, cssY - cachedVisualPos.y) <= 16;
      if (cacheFresh) {
        const sx = ctx.scaleX();
        const sy = ctx.scaleY();
        const rowArea = uiaRowArea;
        for (let i = 0; i < cachedVisualRects.length; i++) {
          const vr = cachedVisualRects[i];
          const cssRect: Rect = {
            x: vr.x / sx,
            y: vr.y / sy,
            w: vr.w / sx,
            h: vr.h / sy,
          };
          const clamped = clampRectToBounds(cssRect, queryBoundCss);
          if (clamped && pointInRect(clamped, cssX, cssY)) {
            if (subItemInRowMode) {
              const areaRatio = (clamped.w * clamped.h) / Math.max(1, rowArea);
              if (vr.kind === VISUAL_KIND_TEXT_LINE) {
                if (areaRatio >= 0.85) continue;
              } else if (vr.kind === VISUAL_KIND_TEXT_BLOCK) {
                if (areaRatio >= 0.78) continue;
              } else if (vr.kind === VISUAL_KIND_ICON) {
                if (areaRatio >= 0.65 || clamped.w > 140 || clamped.h > 140) continue;
              } else {
                // 允许行内紧凑头像/徽章（如微信 200% DPI 下的 88×88 头像常归类为 EDGE/FLOOD）
                const aspect = Math.max(clamped.w, clamped.h) / Math.max(1, Math.min(clamped.w, clamped.h));
                if (
                  areaRatio >= 0.55 ||
                  clamped.w < 14 ||
                  clamped.h < 14 ||
                  clamped.w > 120 ||
                  clamped.h > 120 ||
                  aspect > 2.2
                ) {
                  continue;
                }
              }
            }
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
              role:
                vr.kind === VISUAL_KIND_TEXT_LINE || vr.kind === VISUAL_KIND_TEXT_BLOCK
                  ? "text"
                  : vr.kind === VISUAL_KIND_ICON || subItemInRowMode
                    ? "image"
                    : undefined,
              semanticTier:
                vr.kind === VISUAL_KIND_TEXT_LINE || vr.kind === VISUAL_KIND_TEXT_BLOCK ? 1 : 2,
            });
          }
        }
      } else if (!skipAsyncVisual && !subItemInRowMode) {
        waitingForWorker = true;
      }
    }

    // 4. P0-1 零遮罩初始元素（含祖先链与兄弟列表）与单点 UIA 兜底（首帧 0 IPC 即可 Tab/滚轮切换层级）
    if (settings.smartSnapElements && !hasSemanticUiaItem && initialElement) {
      const probedInit = initialElement as ProbedElementRectInfo;
      const ib = probedInit.bounds;
      if (ib && ib.width >= 8 && ib.height >= 8) {
        const clamped = clampRectToBounds(ctx.rectPhysToCss(ib.x, ib.y, ib.width, ib.height), searchBoundCss);
        if (clamped && pointInRect(clamped, cssX, cssY) && clamped.w * clamped.h < mon.w * mon.h * 0.92) {
          const initRole = normalizeUiRole(probedInit.role, probedInit.controlTypeId, "custom");
          const initItemSized =
            clamped.h <= 140 && clamped.w * clamped.h < mon.w * mon.h * 0.12;
          const initTier =
            initRole === "custom" ? (initItemSized ? 2 : 0) : getRoleSemanticTier(initRole);
          if (initTier === 2) hasSemanticUiaItem = true;
          pushUniqueCandidate(candidates, clamped, initRole === "custom" ? "UI 控件" : roleToChineseLabel(initRole), 3, {
            source: "uia",
            role: initRole,
            semanticTier: initTier,
            liveVerified: isCompactAtomicLeaf(initRole, ib.width, ib.height),
          });
        }
      }
      if (probedInit.ancestors && probedInit.ancestors.length > 0) {
        for (let i = 0; i < probedInit.ancestors.length; i++) {
          const anc = probedInit.ancestors[i];
          const ab = anc.bounds;
          if (!ab || ab.width < 8 || ab.height < 8) continue;
          const clamped = clampRectToBounds(ctx.rectPhysToCss(ab.x, ab.y, ab.width, ab.height), searchBoundCss);
          if (clamped && pointInRect(clamped, cssX, cssY) && clamped.w * clamped.h < mon.w * mon.h * 0.94) {
            const role = normalizeUiRole(anc.role, anc.controlTypeId, "group");
            const tier = getRoleSemanticTier(role);
            if (tier === 2) hasSemanticUiaItem = true;
            pushUniqueCandidate(candidates, clamped, roleToChineseLabel(role), 3, {
              source: "uia",
              role,
              semanticTier: tier,
            });
          }
        }
      }
      if (probedInit.siblings && probedInit.siblings.length > 0) {
        for (let i = 0; i < probedInit.siblings.length; i++) {
          const sib = probedInit.siblings[i];
          const sb = sib.bounds;
          if (!sb || sb.width < 8 || sb.height < 8) continue;
          const clamped = clampRectToBounds(ctx.rectPhysToCss(sb.x, sb.y, sb.width, sb.height), searchBoundCss);
          if (clamped && pointInRect(clamped, cssX, cssY) && clamped.w * clamped.h < mon.w * mon.h * 0.92) {
            const role = normalizeUiRole(sib.role, sib.controlTypeId, "listItem");
            hasSemanticUiaItem = true;
            pushUniqueCandidate(candidates, clamped, roleToChineseLabel(role), 3, {
              source: "uia",
              role,
              semanticTier: 2,
            });
          }
        }
      }
    }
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

    // 6. 精确最内层子项优先（支持逐级缩小与放大）：
    // - 鼠标移至列表项留白处 -> 框选列表项；移入内部文字/图标/头像/按钮 -> 自动缩小为框选该子项；
    // - candidates 已按面积升序排列，滚轮 / Tab 可在「文字/图标 -> 列表项 -> 列表 -> 面板 -> 窗口 -> 屏幕」间逐级放大或缩小。
    const defaultIdx = 0;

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
      const isSubItemToRowExit =
        (lockedSnapCandidate.role === "text" ||
          lockedSnapCandidate.role === "image" ||
          lockedSnapCandidate.role === "button") &&
        nextTarget.source === "uia" &&
        nextTarget.semanticTier === 2;
      const isSuddenExpansion = !isSubItemToRowExit && nextArea > curArea * 3.0 && enclosesCurrent;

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
    if (!insideCurrent || distVisual >= 3) {
      lastVisualQueryPos = { x: cssX, y: cssY };
      rebuildRegionStack(cssX, cssY, insideCurrent && userLockedLevel, isFastMove);
      if (isFastMove) {
        if (settleSnapTimer) window.clearTimeout(settleSnapTimer);
        settleSnapTimer = window.setTimeout(() => {
          settleSnapTimer = null;
          if (ctx.getPhase() === "idle") {
            const cp = ctx.getCursorPos();
            lastVisualQueryPos = { x: -9999, y: -9999 };
            updateSmartSnap(cp.x, cp.y);
          }
        }, 45);
      } else if (settleSnapTimer) {
        window.clearTimeout(settleSnapTimer);
        settleSnapTimer = null;
      }
    }
    if (isFastMove) return;

    if (!settings.smartSnapElements) return;
    const hostSnapActive = ctx.isHostUiSnapshotActive() && isHostUiProbeSupported();

    // 若当前落点已命中经实时 ElementFromPoint 验证过的叶子控件且仍在框内，0ms 直接复用，无需重复探测
    const isAlreadyLiveLeaf = Boolean(
      lockedSnapCandidate &&
        lockedSnapCandidate.source === "uia" &&
        lockedSnapCandidate.liveVerified &&
        pointInRect(lockedSnapCandidate.rect, cssX, cssY)
    );
    if (isAlreadyLiveLeaf) return;

    const scheduleDeepInspect = (delayMs: number) => {
      const movedDist = Math.hypot(cssX - lastInspectCursor.x, cssY - lastInspectCursor.y);
      const now = performance.now();
      if (inspectDebounceTimer) window.clearTimeout(inspectDebounceTimer);
      if (movedDist < 3 && now - lastInspectAt < 90) return;
      inspectDebounceTimer = window.setTimeout(() => {
        inspectDebounceTimer = null;
        if (ctx.getPhase() !== "idle") return;
        const cp = ctx.getCursorPos();
        lastInspectAt = performance.now();
        lastInspectCursor = { x: cp.x, y: cp.y };
        const seq = ++inspectSeq;
        const loadSeq = ctx.getSessionLoadSeq();
        const p = ctx.cssToPhys(cp.x, cp.y);
        const session = ctx.getSession();
        const ax = (session?.virtualX ?? 0) + p.x;
        const ay = (session?.virtualY ?? 0) + p.y;
        const curMon = ctx.getMonitorForPoint(cp.x, cp.y);

        // P0-2：宿主常驻 UIA 工作线程 + latest-wins 单槽队列，实时 ElementFromPoint 直钻最深子项
        void uiProbeInspectAt(ctx.lukit, ax, ay, {
          includeAncestors: true,
          includeSiblings: true,
          maxAncestors: 24,
          maxSiblings: 64,
          maxDepth: 48,
          timeBudgetMs: 45,
          latestWins: true,
        })
          .then((res) => {
            if (seq !== inspectSeq || loadSeq !== ctx.getSessionLoadSeq() || ctx.getPhase() !== "idle") return;
            const elem = res?.element;
            const b = elem?.bounds;
            if (!elem || !b || b.width < 8 || b.height < 8) return;
            const curIdx = ctx.getUiTreeIndex();
            const curPos = ctx.getCursorPos();
            if (curIdx?.hasWindows) {
              const changed = curIdx.ingestInspectElementResult(ax, ay, elem, true);
              if (changed > 0) {
                rebuildRegionStack(curPos.x, curPos.y, false, true);
              }
            } else {
              initialElement = elem;
              const cssRect = clampRectToBounds(ctx.rectPhysToCss(b.x, b.y, b.width, b.height), curMon);
              if (!cssRect || !pointInRect(cssRect, curPos.x, curPos.y)) return;
              if (cssRect.w * cssRect.h >= curMon.w * curMon.h * 0.92) return;
              uiaCacheRect = cssRect;
              rebuildRegionStack(curPos.x, curPos.y, false, true);
            }
          })
          .catch(() => {});
      }, delayMs);
    };

    // P1：只要当前位置不是已 liveVerified 的叶子，移动 >= 3px 立即查询宿主内存 IndexedUiSnapshot（微秒级、零 COM）
    // 不再被本地缓存中的父容器拦截，避免移入子项时卡死在父级！
    if (hostSnapActive) {
      const distHit = Math.hypot(cssX - lastHitTestPos.x, cssY - lastHitTestPos.y);
      if (distHit >= 3) {
        const p = ctx.cssToPhys(cssX, cssY);
        const session = ctx.getSession();
        const ax = (session?.virtualX ?? 0) + p.x;
        const ay = (session?.virtualY ?? 0) + p.y;
        lastHitTestPos = { x: cssX, y: cssY };
        pendingHitTest = { cssX, cssY, absX: ax, absY: ay };

        if (!hitTestInFlight) {
          const pumpHitTest = () => {
            const job = pendingHitTest;
            if (!job || ctx.getPhase() !== "idle" || !ctx.isHostUiSnapshotActive()) {
              hitTestInFlight = false;
              pendingHitTest = null;
              return;
            }
            pendingHitTest = null;
            hitTestInFlight = true;
            const seq = ++hitTestSeq;
            const loadSeq = ctx.getSessionLoadSeq();
            void uiProbeHitTest(ctx.lukit, job.absX, job.absY, {
              includeAncestors: true,
              includeSiblings: true,
              maxAncestors: 24,
              maxSiblings: 48,
              fallbackToUia: false,
              fallbackToLive: false,
            })
              .then((res) => {
                if (seq !== hitTestSeq || loadSeq !== ctx.getSessionLoadSeq() || ctx.getPhase() !== "idle") {
                  return;
                }
                const curPos = ctx.getCursorPos();
                const curIdx = ctx.getUiTreeIndex();
                let hitIsAtomicLeaf = false;
                let hitIsFineSemantic = false;
                if (res?.hit && res.element) {
                  const hitRole = normalizeUiRole(
                    res.element.role,
                    res.element.controlTypeId,
                    "unknown"
                  );
                  const hb = res.element.bounds;
                  hitIsAtomicLeaf = Boolean(hb && isCompactAtomicLeaf(hitRole, hb.width, hb.height));
                  hitIsFineSemantic =
                    getRoleSemanticTier(hitRole) === 2 || hitRole === "text";
                  if (curIdx?.hasWindows) {
                    const changed = curIdx.ingestInspectElementResult(job.absX, job.absY, res.element, false);
                    if (changed > 0) {
                      rebuildRegionStack(curPos.x, curPos.y, false, true);
                    }
                  } else {
                    initialElement = res.element;
                    rebuildRegionStack(curPos.x, curPos.y, false, true);
                  }
                }
                // 快照命中紧凑原子叶子时免重复 COM 往返；命中列表项/链接时适度防抖探测子按钮；
                // 未命中或仅命中粗粒度容器（list/group/pane/document）时 16ms 内快速下钻并批量拉回同行兄弟项！
                if (!pendingHitTest && !hitIsAtomicLeaf) {
                  if (hitIsFineSemantic) {
                    if (Math.hypot(curPos.x - lastInspectCursor.x, curPos.y - lastInspectCursor.y) >= 6) {
                      scheduleDeepInspect(45);
                    }
                  } else {
                    scheduleDeepInspect(16);
                  }
                }
              })
              .catch(() => {})
              .finally(() => {
                if (pendingHitTest && loadSeq === ctx.getSessionLoadSeq() && ctx.getPhase() === "idle") {
                  pumpHitTest();
                } else {
                  hitTestInFlight = false;
                }
              });
          };
          pumpHitTest();
        }
      } else if (
        !lockedSnapCandidate ||
        lockedSnapCandidate.source !== "uia" ||
        (lockedSnapCandidate.semanticTier ?? 0) < 2
      ) {
        scheduleDeepInspect(20);
      }
      return;
    }

    // 兼容模式（旧宿主无 IndexedUiSnapshot）：直接走 P0-2 常驻 UIA 线程（latestWins: true）
    scheduleDeepInspect(28);
  }

  function invalidateAndRefresh(cssX: number, cssY: number): void {
    lastVisualQueryPos = { x: -9999, y: -9999 };
    updateSmartSnap(cssX, cssY);
  }

  function setInitialUiaRect(rect: Rect | null): void {
    uiaCacheRect = rect;
  }

  function setInitialElement(elem: ElementRectInfo | null): void {
    initialElement = elem;
    if (!elem) {
      uiaCacheRect = null;
    }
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
    setInitialElement,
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
