import type { DesktopWindowInfo, DisplayRect, ElementRectInfo, UiElementRole, UiTreeNode, UiTreeSnapshotResult } from "@taolito/lukit-plugin-sdk";

const CELL_SIZE = 64;

/** UIA 角色中不适合作为独立截图吸附目标的噪声节点 */
const IGNORED_ROLES = new Set<string>(["separator", "thumb", "toolTip"]);

/** Windows UIA_CONTROLTYPE_ID -> 归一化语义角色映射（确保 50005=hyperlink 等控件即使缺少 role 字段也不被降级为普通容器） */
const UIA_CONTROL_TYPE_TO_ROLE: Record<number, UiElementRole> = {
  50000: "button",
  50002: "checkbox",
  50003: "combobox",
  50004: "edit",
  50005: "hyperlink",
  50006: "image",
  50007: "listItem",
  50008: "list",
  50009: "menu",
  50010: "menuBar",
  50011: "menuItem",
  50012: "progressBar",
  50013: "radio",
  50014: "scrollBar",
  50015: "slider",
  50016: "spinner",
  50017: "statusBar",
  50018: "tab",
  50019: "tabItem",
  50020: "text",
  50021: "toolbar",
  50022: "toolTip",
  50023: "tree",
  50024: "treeItem",
  50025: "custom",
  50026: "group",
  50027: "thumb",
  50028: "dataGrid",
  50029: "dataItem",
  50030: "document",
  50031: "splitButton",
  50032: "window",
  50033: "pane",
  50034: "header",
  50035: "headerItem",
  50036: "table",
  50037: "titleBar",
  50038: "separator",
  50040: "appBar",
};

/** 归一化 UIA 语义角色：优先使用显式非占位 role，否则按 Windows controlTypeId（如 50005 -> hyperlink）兜底 */
export function normalizeUiRole(
  role?: UiElementRole | string | null,
  controlTypeId?: number | null,
  fallback: UiElementRole = "custom"
): UiElementRole {
  const mapped =
    typeof controlTypeId === "number" ? UIA_CONTROL_TYPE_TO_ROLE[controlTypeId] : undefined;
  const r = typeof role === "string" ? role.trim() : "";
  if (r && r !== "unknown" && r !== "custom") {
    return r as UiElementRole;
  }
  if (mapped) return mapped;
  return (r || fallback) as UiElementRole;
}

/** 语义叶容器角色（对标 PixPin 默认首选吸附层：列表项、超链接项 50005、按钮、标签页、输入框等） */
const SEMANTIC_ITEM_ROLES = new Set<string>([
  "listItem",
  "treeItem",
  "dataItem",
  "menuItem",
  "tabItem",
  "hyperlink",
  "button",
  "splitButton",
  "edit",
  "combobox",
  "checkbox",
  "radio",
  "slider",
  "spinner",
  "headerItem",
  "image",
]);

/** 细粒度子叶节点角色（鼠标落到 text 时可按需回溯父级 hyperlink/listItem，滚轮下钻仍可选中 text 本身） */
const SUB_LEAF_ROLES = new Set<string>(["text", "progressBar"]);

/** 真正无子控件的终端原子叶子角色：仅此类小控件允许写入 liveVerified 并跳过后续探测，避免容器锁死 */
const ATOMIC_LEAF_ROLES = new Set<string>([
  "text",
  "image",
  "checkbox",
  "radio",
  "slider",
  "spinner",
  "edit",
  "progressBar",
]);

/** 判断命中控件是否为可安全免重复探测的紧凑原子叶子（绝不锁定列表/面板容器或含子按钮的整行列表项） */
export function isCompactAtomicLeaf(
  role: UiElementRole,
  width: number,
  height: number
): boolean {
  if (ATOMIC_LEAF_ROLES.has(role)) {
    return width <= 480 && height <= 160;
  }
  if (role === "button" || role === "splitButton") {
    return width <= 160 && height <= 56;
  }
  return false;
}

/** 获取 UIA 角色的语义层级：2=交互/列表项首选层，1=内部文字碎片层，0=结构容器层 */
export function getRoleSemanticTier(role: UiElementRole): number {
  if (SEMANTIC_ITEM_ROLES.has(role)) return 2;
  if (SUB_LEAF_ROLES.has(role)) return 1;
  return 0;
}

/** 将跨平台归一化 UIA 角色映射为简洁中文标签 */
export function roleToChineseLabel(role: UiElementRole): string {
  switch (role) {
    case "button":
    case "splitButton":
      return "按钮";
    case "image":
      return "图片";
    case "text":
      return "文本";
    case "edit":
      return "输入框";
    case "hyperlink":
      return "链接";
    case "listItem":
    case "treeItem":
    case "dataItem":
    case "menuItem":
      return "列表项";
    case "tabItem":
      return "标签页";
    case "tab":
      return "标签栏";
    case "toolbar":
    case "menuBar":
    case "appBar":
      return "工具栏";
    case "menu":
      return "菜单";
    case "checkbox":
    case "radio":
    case "combobox":
    case "slider":
    case "spinner":
    case "progressBar":
      return "控件";
    case "list":
    case "tree":
    case "table":
    case "dataGrid":
      return "列表";
    case "header":
    case "headerItem":
      return "表头";
    case "titleBar":
      return "标题栏";
    case "statusBar":
      return "状态栏";
    case "scrollBar":
      return "滚动条";
    case "document":
      return "文档区";
    case "window":
      return "应用窗口";
    case "group":
    case "pane":
    case "custom":
    default:
      return "面板";
  }
}

export interface UiTreeHit {
  bounds: DisplayRect;
  role: UiElementRole;
  label: string;
  depth: number;
  isWindowRoot: boolean;
  parentIdx: number;
  windowIdx: number;
  semanticTier: number;
  liveVerified?: boolean;
}

interface IndexedWindow {
  origIdx: number;
  zOrder: number;
  info: DesktopWindowInfo;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** 点到矩形边缘的欧氏距离（点在矩形内返回 0） */
function distPointToDisplayRect(x: number, y: number, r: DisplayRect): number {
  const dx = x < r.x ? r.x - x : x > r.x + r.width ? x - (r.x + r.width) : 0;
  const dy = y < r.y ? r.y - y : y > r.y + r.height ? y - (r.y + r.height) : 0;
  return Math.hypot(dx, dy);
}

/**
 * 全屏 UIA 控件树 64px 空间网格索引：
 * - 截屏激活时一次性构建（< 2ms）
 * - 鼠标移动时 O(1) 零 IPC 实时查询，并严格执行 Z-Order 窗口遮挡裁剪
 * - 支持兄弟列表项邻近吸附与动态深层节点增量写入
 */
export class UiTreeSpatialIndex {
  readonly source: string;
  readonly elapsedMs: number;
  readonly truncated: boolean;
  readonly windows: DesktopWindowInfo[];

  private readonly indexedWindows: IndexedWindow[] = [];
  private readonly validWinOrigSet = new Set<number>();
  private readonly nodes: UiTreeNode[];
  private readonly originX: number;
  private readonly originY: number;
  private readonly gridW: number;
  private readonly gridH: number;
  private readonly cells: number[][];
  /** 通过父子节点几何排布自动识别的列表项/工具栏项下标集合（兼容 WebView2/Electron 中 role=group/pane/custom 的列表） */
  private readonly geometricItemSet = new Set<number>();
  /** 已通过实时 ElementFromPoint 精确验证的最深子叶节点（回访时免重复 live 探测） */
  private readonly liveVerifiedSet = new Set<number>();

  constructor(
    snapshot: UiTreeSnapshotResult,
    ignoredTitles: ReadonlySet<string>,
    ignoredProcesses: ReadonlySet<string>
  ) {
    this.source = snapshot.source || "unknown";
    this.elapsedMs = snapshot.elapsedMs || 0;
    this.truncated = Boolean(snapshot.truncated);
    this.nodes = (snapshot.nodes ?? []).map((n) => ({
      ...n,
      role: normalizeUiRole(n.role, n.controlTypeId),
    }));

    // 1. 过滤掉本插件浮层与系统噪声窗口，保持宿主的 Z-Order（0 = 最前）
    const rawWins = snapshot.windows ?? [];
    const keptWins: DesktopWindowInfo[] = [];
    for (let i = 0; i < rawWins.length; i++) {
      const w = rawWins[i];
      const titleLower = (w.title || "").trim().toLowerCase();
      const procLower = (w.processName || "").trim().toLowerCase();
      if (ignoredTitles.has(titleLower) || ignoredProcesses.has(procLower)) {
        continue;
      }
      if (!w.bounds || w.bounds.width < 24 || w.bounds.height < 24) {
        continue;
      }
      this.validWinOrigSet.add(i);
      this.indexedWindows.push({
        origIdx: i,
        zOrder: keptWins.length,
        info: w,
        x1: w.bounds.x,
        y1: w.bounds.y,
        x2: w.bounds.x + w.bounds.width,
        y2: w.bounds.y + w.bounds.height,
      });
      keptWins.push(w);
    }
    this.windows = keptWins;

    // 2. 初始化 64px 物理坐标空间网格
    const vp = snapshot.viewport ?? { x: 0, y: 0, width: 1920, height: 1080 };
    this.originX = vp.x;
    this.originY = vp.y;
    this.gridW = Math.max(1, Math.ceil(Math.max(1, vp.width) / CELL_SIZE));
    this.gridH = Math.max(1, Math.ceil(Math.max(1, vp.height) / CELL_SIZE));
    this.cells = new Array<number[]>(this.gridW * this.gridH);

    // 3. 基于父子节点几何排布自动识别 WebView2/Electron/Fluent 中的列表项（不依赖 role==="listItem" 白名单）
    this.detectGeometricListItems();

    // 4. 将所有有效控件节点插入空间网格
    for (let i = 0; i < this.nodes.length; i++) {
      this.indexNodeIntoGrid(i, this.nodes[i]);
    }
  }

  /**
   * 几何列表项识别：若同一父节点下存在 >= 3 个宽度/高度相近且纵向（或横向）整齐排列的直接子节点，
   * 无论其 UIA 角色是 group / pane / custom，一律提升为语义项（semanticTier = 2）。
   */
  private detectGeometricListItems(): void {
    const byParent = new Map<number, number[]>();
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      if (n.parentIdx < 0 || !this.validWinOrigSet.has(n.windowIdx)) continue;
      if (IGNORED_ROLES.has(n.role) || n.role === "scrollBar" || n.role === "window") continue;
      const b = n.bounds;
      // 仅对典型列表行尺寸做几何识别（宽 >= 80px，高 18~140px），避免误把小图标或整片面板提升为列表项
      if (!b || b.width < 80 || b.height < 18 || b.height > 140) continue;
      let list = byParent.get(n.parentIdx);
      if (!list) {
        list = [];
        byParent.set(n.parentIdx, list);
      }
      list.push(i);
    }

    for (const children of byParent.values()) {
      if (children.length < 3) continue;

      // 严格纵向列表行检测：宽度高度一致（>= 85%）、左边缘对齐（<= 16px）、纵向顺序不重叠
      const vSorted = [...children].sort((a, b) => this.nodes[a].bounds.y - this.nodes[b].bounds.y);
      const widths = vSorted.map((i) => this.nodes[i].bounds.width).sort((a, b) => a - b);
      const medW = widths[widths.length >> 1];
      const xs = vSorted.map((i) => this.nodes[i].bounds.x).sort((a, b) => a - b);
      const medX = xs[xs.length >> 1];

      const vMatched: number[] = [];
      let prevBottom = -Infinity;
      for (const idx of vSorted) {
        const b = this.nodes[idx].bounds;
        const wRatio = Math.min(b.width, medW) / Math.max(1, Math.max(b.width, medW));
        if (wRatio >= 0.85 && Math.abs(b.x - medX) <= 16 && b.y >= prevBottom - 4) {
          vMatched.push(idx);
          prevBottom = Math.max(prevBottom, b.y + b.height);
        }
      }
      if (vMatched.length >= 3) {
        for (const idx of vMatched) this.geometricItemSet.add(idx);
      }
    }
  }

  private getNodeSemanticTier(idx: number): number {
    if (this.geometricItemSet.has(idx)) return 2;
    return getRoleSemanticTier(this.nodes[idx].role);
  }

  private getNodeDisplayLabel(idx: number): string {
    const role = this.nodes[idx].role;
    if (this.geometricItemSet.has(idx) && (role === "group" || role === "pane" || role === "custom")) {
      return "列表项";
    }
    return roleToChineseLabel(role);
  }

  private indexNodeIntoGrid(nodeIdx: number, node: UiTreeNode): void {
    if (!this.validWinOrigSet.has(node.windowIdx)) return;
    if (IGNORED_ROLES.has(node.role)) return;
    const b = node.bounds;
    if (!b || b.width < 8 || b.height < 8) return;

    const gx0 = Math.max(0, Math.min(this.gridW - 1, Math.floor((b.x - this.originX) / CELL_SIZE)));
    const gy0 = Math.max(0, Math.min(this.gridH - 1, Math.floor((b.y - this.originY) / CELL_SIZE)));
    const gx1 = Math.max(0, Math.min(this.gridW - 1, Math.floor((b.x + b.width - 1 - this.originX) / CELL_SIZE)));
    const gy1 = Math.max(0, Math.min(this.gridH - 1, Math.floor((b.y + b.height - 1 - this.originY) / CELL_SIZE)));

    for (let gy = gy0; gy <= gy1; gy++) {
      const row = gy * this.gridW;
      for (let gx = gx0; gx <= gx1; gx++) {
        const cellIdx = row + gx;
        let bucket = this.cells[cellIdx];
        if (!bucket) {
          bucket = [];
          this.cells[cellIdx] = bucket;
        }
        bucket.push(nodeIdx);
      }
    }
  }

  get hasNodes(): boolean {
    return this.nodes.length > 0 && this.source !== "unsupported";
  }

  get hasWindows(): boolean {
    return this.indexedWindows.length > 0;
  }

  /** 查找物理坐标 (absX, absY) 下 Z-Order 最靠前的可见窗口 */
  findTopWindowAt(absX: number, absY: number): IndexedWindow | null {
    for (let i = 0; i < this.indexedWindows.length; i++) {
      const w = this.indexedWindows[i];
      if (absX >= w.x1 && absX < w.x2 && absY >= w.y1 && absY < w.y2) {
        return w;
      }
    }
    return null;
  }

  /**
   * 动态补全深层被截断的 UIA 控件节点（由 inspectElementAt 点查返回后回写网格索引）
   */
  insertDynamicNode(absX: number, absY: number, bounds: DisplayRect, role: UiElementRole = "listItem"): boolean {
    const topWin = this.findTopWindowAt(absX, absY);
    if (!topWin) return false;
    if (bounds.width < 12 || bounds.height < 12) return false;

    const gx = Math.floor((absX - this.originX) / CELL_SIZE);
    const gy = Math.floor((absY - this.originY) / CELL_SIZE);
    if (gx < 0 || gx >= this.gridW || gy < 0 || gy >= this.gridH) return false;

    // 检查是否已存在近似重合节点，避免重复写入
    const bucket = this.cells[gy * this.gridW + gx];
    if (bucket) {
      for (let i = 0; i < bucket.length; i++) {
        const ex = this.nodes[bucket[i]];
        if (ex.windowIdx !== topWin.origIdx) continue;
        const eb = ex.bounds;
        if (
          Math.abs(eb.x - bounds.x) <= 6 &&
          Math.abs(eb.y - bounds.y) <= 6 &&
          Math.abs(eb.width - bounds.width) <= 8 &&
          Math.abs(eb.height - bounds.height) <= 8
        ) {
          return false;
        }
      }
    }

    // 尝试找到包裹该节点的最小父容器作为 parentIdx，方便兄弟项归组
    let bestParentIdx = -1;
    let bestParentArea = Infinity;
    if (bucket) {
      const nodeArea = bounds.width * bounds.height;
      for (let i = 0; i < bucket.length; i++) {
        const idx = bucket[i];
        const cand = this.nodes[idx];
        if (cand.windowIdx !== topWin.origIdx) continue;
        const cb = cand.bounds;
        const cArea = cb.width * cb.height;
        if (
          cArea > nodeArea * 1.15 &&
          cArea < bestParentArea &&
          bounds.x >= cb.x - 4 &&
          bounds.y >= cb.y - 4 &&
          bounds.x + bounds.width <= cb.x + cb.width + 4 &&
          bounds.y + bounds.height <= cb.y + cb.height + 4
        ) {
          bestParentArea = cArea;
          bestParentIdx = idx;
        }
      }
    }

    const newIdx = this.nodes.length;
    const newNode: UiTreeNode = {
      id: newIdx,
      bounds,
      role,
      depth: bestParentIdx >= 0 ? this.nodes[bestParentIdx].depth + 1 : 12,
      parentIdx: bestParentIdx,
      windowIdx: topWin.origIdx,
    };
    this.nodes.push(newNode);
    this.indexNodeIntoGrid(newIdx, newNode);
    return true;
  }

  /**
   * 批量写入 SDK v0.2.43+ `inspectElementAt(..., { includeAncestors: true, includeSiblings: true })` 返回的：
   * 1) 完整祖先链（按 depthOffset 自顶向下重建连续 parentIdx 链，支持滚轮/Tab 逐层缩放）
   * 2) 同父级或自动上溯（depthOffset: 0 / -1 / -2）命中的全部可见兄弟行，统一归组并标记为语义列表项
   * 3) 命中叶子元素本身（位于文字/图标上时保留叶子角色，位于整行留白时同步归入行组）
   * 返回本次新增或提升语义层级的节点数。
   */
  ingestInspectElementResult(
    absX: number,
    absY: number,
    elem: ElementRectInfo & { role?: UiElementRole; controlTypeId?: number },
    isLiveProbe = false
  ): number {
    const topWin = this.findTopWindowAt(absX, absY);
    if (!topWin) return 0;

    const winW = Math.max(1, topWin.x2 - topWin.x1);
    const winH = Math.max(1, topWin.y2 - topWin.y1);
    const winArea = winW * winH;
    let changedCount = 0;

    const isNearWindowRoot = (b: DisplayRect): boolean =>
      Math.abs(b.x - topWin.x1) <= 8 &&
      Math.abs(b.y - topWin.y1) <= 8 &&
      Math.abs(b.width - winW) <= 16 &&
      Math.abs(b.height - winH) <= 16;

    const upsertNode = (
      bounds: DisplayRect,
      role: UiElementRole,
      parentIdx: number,
      depth: number,
      promoteGeometric: boolean
    ): number => {
      if (!bounds || bounds.width < 8 || bounds.height < 8) return -1;
      if (IGNORED_ROLES.has(role) || role === "window") return -1;
      if (isNearWindowRoot(bounds) || bounds.width * bounds.height >= winArea * 0.96) return -1;

      const cx = bounds.x + Math.floor(bounds.width / 2);
      const cy = bounds.y + Math.floor(bounds.height / 2);
      const gx = Math.floor((cx - this.originX) / CELL_SIZE);
      const gy = Math.floor((cy - this.originY) / CELL_SIZE);
      if (gx < 0 || gx >= this.gridW || gy < 0 || gy >= this.gridH) return -1;

      const bucket = this.cells[gy * this.gridW + gx];
      if (bucket) {
        for (let i = 0; i < bucket.length; i++) {
          const exIdx = bucket[i];
          const ex = this.nodes[exIdx];
          if (ex.windowIdx !== topWin.origIdx) continue;
          const eb = ex.bounds;
          if (
            Math.abs(eb.x - bounds.x) <= 2 &&
            Math.abs(eb.y - bounds.y) <= 2 &&
            Math.abs(eb.width - bounds.width) <= 3 &&
            Math.abs(eb.height - bounds.height) <= 3
          ) {
            if (
              getRoleSemanticTier(role) > getRoleSemanticTier(ex.role) ||
              ((ex.role === "custom" || ex.role === "unknown") && role !== "custom" && role !== "unknown")
            ) {
              ex.role = role;
              changedCount++;
            }
            if (promoteGeometric && !this.geometricItemSet.has(exIdx)) {
              this.geometricItemSet.add(exIdx);
              changedCount++;
            }
            if (parentIdx >= 0 && ex.parentIdx < 0 && parentIdx !== exIdx) {
              ex.parentIdx = parentIdx;
            }
            return exIdx;
          }
        }
      }

      const newIdx = this.nodes.length;
      const newNode: UiTreeNode = {
        id: newIdx,
        bounds,
        role,
        depth,
        parentIdx,
        windowIdx: topWin.origIdx,
      };
      this.nodes.push(newNode);
      this.indexNodeIntoGrid(newIdx, newNode);
      if (promoteGeometric) {
        this.geometricItemSet.add(newIdx);
      }
      changedCount++;
      return newIdx;
    };

    const siblings = elem.siblings ?? [];
    const ancestors = elem.ancestors ?? [];
    const hasSiblingGroup = siblings.length >= 1;
    const siblingDepthOffset = hasSiblingGroup ? siblings[0].depthOffset : 0;

    // 1. 自顶向下写入祖先链（depthOffset 从最外层 -N 到最近父级 -1）
    const sortedAncestors = [...ancestors].sort((a, b) => a.depthOffset - b.depthOffset);
    const ancestorIdxByOffset = new Map<number, number>();
    let prevParentIdx = -1;
    for (let i = 0; i < sortedAncestors.length; i++) {
      const anc = sortedAncestors[i];
      const role = normalizeUiRole(anc.role, anc.controlTypeId, "group");
      // 若宿主上溯到 depthOffset === siblingDepthOffset（-1 或 -2）命中列表行，该祖先本身就是当前列表行！
      const isCurrentListRow =
        hasSiblingGroup &&
        siblingDepthOffset < 0 &&
        anc.depthOffset === siblingDepthOffset &&
        anc.bounds.width >= 48 &&
        anc.bounds.height >= 18 &&
        anc.bounds.height <= 220;
      const idx = upsertNode(anc.bounds, role, prevParentIdx, 10 + i, isCurrentListRow);
      if (idx >= 0) {
        ancestorIdxByOffset.set(anc.depthOffset, idx);
        prevParentIdx = idx;
      }
    }

    // 2. 批量写入所有可见兄弟行，全部挂在同一父容器下并标记为语义列表项
    if (hasSiblingGroup) {
      const sharedParentIdx = ancestorIdxByOffset.get(siblingDepthOffset - 1) ?? prevParentIdx;
      const baseDepth = sharedParentIdx >= 0 ? this.nodes[sharedParentIdx].depth + 1 : 16;
      for (let i = 0; i < siblings.length; i++) {
        const sib = siblings[i];
        const role = normalizeUiRole(sib.role, sib.controlTypeId, "listItem");
        const looksLikeRowItem =
          sib.bounds.width >= 48 && sib.bounds.height >= 18 && sib.bounds.height <= 220;
        upsertNode(sib.bounds, role, sharedParentIdx, baseDepth, looksLikeRowItem);
      }
    }

    // 3. 写入命中点自身（elem.bounds）：完整保留真实 role，不再因小尺寸(<48px)或高卡片(>180px)误降级到父级
    if (elem.bounds && elem.bounds.width >= 8 && elem.bounds.height >= 8) {
      const leafParentIdx = ancestorIdxByOffset.get(-1) ?? prevParentIdx;
      const leafDepth = leafParentIdx >= 0 ? this.nodes[leafParentIdx].depth + 1 : 18;
      const normalizedLeaf = normalizeUiRole(elem.role, elem.controlTypeId, "unknown");
      const explicitRole =
        normalizedLeaf !== "unknown" && !IGNORED_ROLES.has(normalizedLeaf)
          ? normalizedLeaf
          : undefined;
      let leafIdx = -1;
      const elemArea = elem.bounds.width * elem.bounds.height;
      const looksLikeRowItem =
        elem.bounds.width >= 24 &&
        elem.bounds.height >= 16 &&
        elem.bounds.height <= 200 &&
        elemArea < winArea * 0.22;
      if (hasSiblingGroup && siblingDepthOffset === 0) {
        const rowRole = (explicitRole || (looksLikeRowItem ? ((siblings[0]?.role as UiElementRole) || "listItem") : "custom")) as UiElementRole;
        const promote = explicitRole ? getRoleSemanticTier(explicitRole) === 2 || looksLikeRowItem : looksLikeRowItem;
        leafIdx = upsertNode(elem.bounds, rowRole, leafParentIdx, leafDepth, promote);
      } else if (hasSiblingGroup && siblingDepthOffset < 0) {
        const isTextLike = elem.bounds.height <= 44 && elem.bounds.width >= elem.bounds.height;
        const leafRole = (explicitRole || (isTextLike ? "text" : "button")) as UiElementRole;
        leafIdx = upsertNode(elem.bounds, leafRole, leafParentIdx, leafDepth, false);
      } else {
        const itemSized =
          elem.bounds.width >= 24 &&
          elem.bounds.height >= 16 &&
          elem.bounds.height <= 140 &&
          elemArea < winArea * 0.12;
        const leafRole = (explicitRole ||
          (itemSized && elem.bounds.width >= 48 ? "listItem" : "custom")) as UiElementRole;
        // 绝不把粗粒度容器（list/group/pane/document 或高大面板）误提升为 semanticTier=2，保留视觉与深钻兜底！
        const promote = explicitRole ? getRoleSemanticTier(explicitRole) === 2 : itemSized;
        leafIdx = upsertNode(elem.bounds, leafRole, leafParentIdx, leafDepth, promote);
      }
      if (
        isLiveProbe &&
        leafIdx >= 0 &&
        isCompactAtomicLeaf(this.nodes[leafIdx].role, elem.bounds.width, elem.bounds.height)
      ) {
        this.liveVerifiedSet.add(leafIdx);
      }
    }

    return changedCount;
  }

  /**
   * 列表行缝兄弟项吸附：当指针划过 2~12px 行间缝隙落空时，
   * 在周围 3×3 空间网格内查找同窗口、同父容器（或同类语义项）的最近兄弟项。
   */
  findNearestSiblingItem(
    absX: number,
    absY: number,
    parentIdx: number,
    windowIdx: number,
    maxGapPx = 14
  ): UiTreeHit | null {
    const gxCenter = Math.floor((absX - this.originX) / CELL_SIZE);
    const gyCenter = Math.floor((absY - this.originY) / CELL_SIZE);
    if (gxCenter < 0 || gxCenter >= this.gridW || gyCenter < 0 || gyCenter >= this.gridH) {
      return null;
    }

    const seen = new Set<number>();
    let bestNodeIdx = -1;
    let bestDist = maxGapPx + 0.01;

    const gy0 = Math.max(0, gyCenter - 1);
    const gy1 = Math.min(this.gridH - 1, gyCenter + 1);
    const gx0 = Math.max(0, gxCenter - 1);
    const gx1 = Math.min(this.gridW - 1, gxCenter + 1);

    for (let gy = gy0; gy <= gy1; gy++) {
      const row = gy * this.gridW;
      for (let gx = gx0; gx <= gx1; gx++) {
        const bucket = this.cells[row + gx];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const idx = bucket[i];
          if (seen.has(idx)) continue;
          seen.add(idx);
          const node = this.nodes[idx];
          if (node.windowIdx !== windowIdx) continue;
          const tier = this.getNodeSemanticTier(idx);
          if (tier !== 2) continue;
          if (parentIdx >= 0 && node.parentIdx !== parentIdx) continue;
          const d = distPointToDisplayRect(absX, absY, node.bounds);
          if (d < bestDist) {
            bestDist = d;
            bestNodeIdx = idx;
          }
        }
      }
    }

    if (bestNodeIdx < 0) return null;
    const bestNode = this.nodes[bestNodeIdx];
    return {
      bounds: bestNode.bounds,
      role: bestNode.role,
      label: this.getNodeDisplayLabel(bestNodeIdx),
      depth: bestNode.depth,
      isWindowRoot: bestNode.role === "window" || (bestNode.parentIdx < 0 && bestNode.depth === 0),
      parentIdx: bestNode.parentIdx,
      windowIdx: bestNode.windowIdx,
      semanticTier: this.getNodeSemanticTier(bestNodeIdx),
    };
  }

  /**
   * O(1) 实时查询 (absX, absY) 处经过 Z-Order 遮挡过滤的完整 UIA 控件层级链（按面积升序返回）
   */
  queryAt(absX: number, absY: number): { topWindow: DesktopWindowInfo | null; topWindowOrigIdx: number; hits: UiTreeHit[] } {
    const topWin = this.findTopWindowAt(absX, absY);
    if (!topWin) {
      return { topWindow: null, topWindowOrigIdx: -1, hits: [] };
    }

    const gx = Math.floor((absX - this.originX) / CELL_SIZE);
    const gy = Math.floor((absY - this.originY) / CELL_SIZE);
    if (gx < 0 || gx >= this.gridW || gy < 0 || gy >= this.gridH) {
      return { topWindow: topWin.info, topWindowOrigIdx: topWin.origIdx, hits: [] };
    }

    const bucket = this.cells[gy * this.gridW + gx];
    if (!bucket || bucket.length === 0) {
      return { topWindow: topWin.info, topWindowOrigIdx: topWin.origIdx, hits: [] };
    }

    // 1. 收集所有命中且属于最前窗口（topWin.origIdx）的节点（天然实现 Z-Order 遮挡裁剪）
    const hitIdxSet = new Set<number>();
    const directHits: number[] = [];
    for (let i = 0; i < bucket.length; i++) {
      const idx = bucket[i];
      const node = this.nodes[idx];
      if (node.windowIdx !== topWin.origIdx) continue;
      const b = node.bounds;
      if (absX >= b.x && absX < b.x + b.width && absY >= b.y && absY < b.y + b.height) {
        directHits.push(idx);
        hitIdxSet.add(idx);
      }
    }

    // 2. 沿 parentIdx 向上补全语义祖先链（确保 Tab/滚轮切换层级完整连续）
    for (let i = 0; i < directHits.length; i++) {
      let cur = this.nodes[directHits[i]].parentIdx;
      let guard = 0;
      while (cur >= 0 && cur < this.nodes.length && guard < 24) {
        guard++;
        if (hitIdxSet.has(cur)) break;
        const pNode = this.nodes[cur];
        if (pNode.windowIdx !== topWin.origIdx) break;
        if (!IGNORED_ROLES.has(pNode.role) && pNode.bounds.width >= 8 && pNode.bounds.height >= 8) {
          hitIdxSet.add(cur);
        }
        cur = pNode.parentIdx;
      }
    }

    // 3. 排序（面积升序，同面积优先语义层级更高、更深层的节点）并去重近乎重合的包装容器
    const matchedIdx = Array.from(hitIdxSet);
    matchedIdx.sort((ia, ib) => {
      const a = this.nodes[ia];
      const b = this.nodes[ib];
      const areaA = a.bounds.width * a.bounds.height;
      const areaB = b.bounds.width * b.bounds.height;
      if (areaA !== areaB) return areaA - areaB;
      const tierDiff = this.getNodeSemanticTier(ib) - this.getNodeSemanticTier(ia);
      if (tierDiff !== 0) return tierDiff;
      return b.depth - a.depth;
    });

    const hits: UiTreeHit[] = [];
    for (const idx of matchedIdx) {
      const node = this.nodes[idx];
      const b = node.bounds;
      // 跳过纯滚动条覆盖整个边缘时误抢最小层级的干扰（保留其他控件）
      if (node.role === "scrollBar" && hits.length > 0) continue;

      const tier = this.getNodeSemanticTier(idx);
      const label = this.getNodeDisplayLabel(idx);
      let dupIdx = -1;
      for (let i = 0; i < hits.length; i++) {
        const ex = hits[i];
        if (
          Math.abs(ex.bounds.x - b.x) <= 3 &&
          Math.abs(ex.bounds.y - b.y) <= 3 &&
          Math.abs(ex.bounds.width - b.width) <= 4 &&
          Math.abs(ex.bounds.height - b.height) <= 4
        ) {
          dupIdx = i;
          break;
        }
      }
      const isLive = this.liveVerifiedSet.has(idx);
      if (dupIdx >= 0) {
        if (tier > hits[dupIdx].semanticTier || (isLive && !hits[dupIdx].liveVerified)) {
          hits[dupIdx] = {
            bounds: b,
            role: node.role,
            label,
            depth: node.depth,
            isWindowRoot: node.role === "window" || (node.parentIdx < 0 && node.depth === 0),
            parentIdx: node.parentIdx,
            windowIdx: node.windowIdx,
            semanticTier: tier,
            liveVerified: isLive || hits[dupIdx].liveVerified,
          };
        }
      } else {
        hits.push({
          bounds: b,
          role: node.role,
          label,
          depth: node.depth,
          isWindowRoot: node.role === "window" || (node.parentIdx < 0 && node.depth === 0),
          parentIdx: node.parentIdx,
          windowIdx: node.windowIdx,
          semanticTier: tier,
          liveVerified: isLive,
        });
      }
    }

    return { topWindow: topWin.info, topWindowOrigIdx: topWin.origIdx, hits };
  }
}
