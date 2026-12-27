import type { DesktopWindowInfo, DisplayRect, UiElementRole, UiTreeNode, UiTreeSnapshotResult } from "@taolito/lukit-plugin-sdk";

const CELL_SIZE = 64;

/** UIA 角色中不适合作为独立截图吸附目标的噪声节点 */
const IGNORED_ROLES = new Set<string>(["separator", "thumb", "toolTip"]);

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

/**
 * 全屏 UIA 控件树 64px 空间网格索引：
 * - 截屏激活时一次性构建（< 2ms）
 * - 鼠标移动时 O(1) 零 IPC 实时查询，并严格执行 Z-Order 窗口遮挡裁剪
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

  constructor(
    snapshot: UiTreeSnapshotResult,
    ignoredTitles: ReadonlySet<string>,
    ignoredProcesses: ReadonlySet<string>
  ) {
    this.source = snapshot.source || "unknown";
    this.elapsedMs = snapshot.elapsedMs || 0;
    this.truncated = Boolean(snapshot.truncated);
    this.nodes = snapshot.nodes ?? [];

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

    // 3. 将所有有效控件节点插入空间网格
    for (let i = 0; i < this.nodes.length; i++) {
      const node = this.nodes[i];
      if (!this.validWinOrigSet.has(node.windowIdx)) continue;
      if (IGNORED_ROLES.has(node.role)) continue;
      const b = node.bounds;
      if (!b || b.width < 8 || b.height < 8) continue;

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
          bucket.push(i);
        }
      }
    }
  }

  get hasNodes(): boolean {
    return this.nodes.length > 0 && this.source !== "unsupported";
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
   * O(1) 实时查询 (absX, absY) 处经过 Z-Order 遮挡过滤的完整 UIA 控件层级链（按面积升序返回）
   */
  queryAt(absX: number, absY: number): { topWindow: DesktopWindowInfo | null; hits: UiTreeHit[] } {
    const topWin = this.findTopWindowAt(absX, absY);
    if (!topWin) {
      return { topWindow: null, hits: [] };
    }

    const gx = Math.floor((absX - this.originX) / CELL_SIZE);
    const gy = Math.floor((absY - this.originY) / CELL_SIZE);
    if (gx < 0 || gx >= this.gridW || gy < 0 || gy >= this.gridH) {
      return { topWindow: topWin.info, hits: [] };
    }

    const bucket = this.cells[gy * this.gridW + gx];
    if (!bucket || bucket.length === 0) {
      return { topWindow: topWin.info, hits: [] };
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

    // 3. 排序（面积升序，同面积优先深层语义节点）并去重近乎重合的包装容器
    const matched: UiTreeNode[] = [];
    for (const idx of hitIdxSet) {
      matched.push(this.nodes[idx]);
    }
    matched.sort((a, b) => {
      const areaA = a.bounds.width * a.bounds.height;
      const areaB = b.bounds.width * b.bounds.height;
      if (areaA !== areaB) return areaA - areaB;
      return b.depth - a.depth;
    });

    const hits: UiTreeHit[] = [];
    for (const node of matched) {
      const b = node.bounds;
      // 跳过纯滚动条覆盖整个边缘时误抢最小层级的干扰（保留其他控件）
      if (node.role === "scrollBar" && hits.length > 0) continue;

      let dup = false;
      for (const ex of hits) {
        if (
          Math.abs(ex.bounds.x - b.x) <= 6 &&
          Math.abs(ex.bounds.y - b.y) <= 6 &&
          Math.abs(ex.bounds.width - b.width) <= 8 &&
          Math.abs(ex.bounds.height - b.height) <= 8
        ) {
          dup = true;
          break;
        }
      }
      if (!dup) {
        hits.push({
          bounds: b,
          role: node.role,
          label: roleToChineseLabel(node.role),
          depth: node.depth,
          isWindowRoot: node.parentIdx < 0 || node.role === "window",
        });
      }
    }

    return { topWindow: topWin.info, hits };
  }
}
