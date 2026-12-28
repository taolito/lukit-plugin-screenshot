import type { LukitClient, OcrLine } from "@taolito/lukit-plugin-sdk";
import { ICONS } from "../icons";
import { notifyUser, saveSettings, type PluginSettings } from "../sdk";
import type { Rect } from "./types";

export interface OcrUiStateUpdate {
  loading: boolean;
  lines: OcrLine[];
  langLabel: string;
  textResult: string | null;
  updateDrawer?: boolean;
  refreshSelection?: boolean;
}

export interface OcrUiControllerDeps {
  lukit: LukitClient;
  getSettings: () => PluginSettings;
  setSettings: (next: PluginSettings) => void;
  getSelection: () => Rect | null;
  getCursorPos: () => { x: number; y: number };
  rectCssToPhys: (r: Rect) => Rect;
  getMonitorForPoint: (x: number, y: number) => Rect;
  getMonitorForRect: (r: Rect) => Rect;
  getMonitorUiScaleAt: (x: number, y: number) => number;
  getMonitorUiScaleForRect: (r: Rect) => number;
  bindTooltip: (el: HTMLElement, text: string) => void;
  showToast: (msg: string, ms?: number) => void;
  closeOverlay: () => Promise<void>;
  scheduleFrame: (opts?: { selection?: boolean; canvas?: boolean }) => void;
}

export interface OcrUiController {
  mountLayer: (parent: HTMLElement) => void;
  mountDrawer: (parent: HTMLElement) => void;
  applyState: (st: OcrUiStateUpdate) => void;
  syncLayerToSelection: (selection: Rect | null) => void;
  updateDrawer: () => void;
  clear: (opts?: { redrawDrawer?: boolean }) => void;
  hideAll: () => void;
}

export function createOcrUiController(deps: OcrUiControllerDeps): OcrUiController {
  let ocrLoading = false;
  let ocrTextResult: string | null = null;
  let ocrLangLabel = "";
  let ocrLines: OcrLine[] = [];

  let ocrLayerEl: HTMLDivElement | null = null;
  let ocrDrawerEl: HTMLDivElement | null = null;
  let ocrTextareaEl: HTMLTextAreaElement | null = null;
  let ocrMetaEl: HTMLSpanElement | null = null;

  function mountLayer(parent: HTMLElement): void {
    ocrLayerEl = document.createElement("div");
    ocrLayerEl.className = "overlay-ocr-layer hidden";
    parent.appendChild(ocrLayerEl);
  }

  function getSelectedOrAllOcrText(): string {
    if (!ocrTextareaEl) return "";
    const start = ocrTextareaEl.selectionStart ?? 0;
    const end = ocrTextareaEl.selectionEnd ?? 0;
    const selected = end > start ? ocrTextareaEl.value.slice(start, end).trim() : "";
    return selected || ocrTextareaEl.value.trim();
  }

  function mountDrawer(parent: HTMLElement): void {
    ocrDrawerEl = document.createElement("div");
    ocrDrawerEl.className = "ocr-drawer hidden";
    ocrDrawerEl.innerHTML = `
      <div class="ocr-header">
        <div class="ocr-title-wrap">
          <strong>文字识别</strong>
          <span class="ocr-meta" id="ocr-meta"></span>
        </div>
        <div class="ocr-header-actions">
          <button type="button" class="tool-btn danger" id="ocr-close-btn">${ICONS.cancel}</button>
        </div>
      </div>
      <textarea class="ocr-textarea" id="ocr-textarea" spellcheck="false"></textarea>
      <div class="ocr-footer">
        <label class="ocr-auto-check" id="ocr-auto-copy-label">
          <input type="checkbox" id="ocr-auto-copy-check" />
          <span>自动复制不弹窗</span>
        </label>
        <button type="button" class="ocr-action-btn primary" id="ocr-copy-btn">复制</button>
      </div>
    `;
    ocrDrawerEl.addEventListener("mousedown", (e) => e.stopPropagation());
    parent.appendChild(ocrDrawerEl);

    ocrTextareaEl = ocrDrawerEl.querySelector("#ocr-textarea");
    ocrMetaEl = ocrDrawerEl.querySelector("#ocr-meta");
    const ocrAutoCopyCheck = ocrDrawerEl.querySelector("#ocr-auto-copy-check") as HTMLInputElement | null;
    const ocrAutoCopyLabel = ocrDrawerEl.querySelector("#ocr-auto-copy-label") as HTMLElement | null;
    const ocrCopyBtn = ocrDrawerEl.querySelector("#ocr-copy-btn") as HTMLButtonElement | null;
    const ocrCloseBtn = ocrDrawerEl.querySelector("#ocr-close-btn") as HTMLElement | null;

    if (ocrAutoCopyLabel) {
      deps.bindTooltip(ocrAutoCopyLabel, "勾选后点击 OCR 不再弹出文字识别框，直接复制到剪贴板");
    }
    if (ocrCopyBtn) deps.bindTooltip(ocrCopyBtn, "复制选中文字（未选则复制全部文字）");
    if (ocrCloseBtn) deps.bindTooltip(ocrCloseBtn, "关闭");

    ocrCloseBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      clear({ redrawDrawer: true });
      deps.scheduleFrame({ canvas: true });
    });

    ocrAutoCopyCheck?.addEventListener("change", async (e) => {
      e.stopPropagation();
      const checked = Boolean(ocrAutoCopyCheck.checked);
      const next = await saveSettings(deps.lukit, {
        ...deps.getSettings(),
        ocrAutoCopyAndClose: checked,
      });
      deps.setSettings(next);
      if (checked) {
        const txt = getSelectedOrAllOcrText();
        if (txt) {
          await deps.lukit.clipboard.write(txt);
          await notifyUser(deps.lukit, "OCR 已自动复制", txt.slice(0, 80), next.showNotification);
          await deps.closeOverlay();
        } else {
          deps.showToast("已开启：下次点击 OCR 将直接复制到剪贴板", 1800);
        }
      }
    });

    ocrCopyBtn?.addEventListener("click", async (e) => {
      e.stopPropagation();
      const txt = getSelectedOrAllOcrText();
      if (!txt) return;
      await deps.lukit.clipboard.write(txt);
      await notifyUser(
        deps.lukit,
        "OCR 文字已复制",
        txt.slice(0, 80),
        deps.getSettings().showNotification
      );
      await deps.closeOverlay();
    });
  }

  function rebuildOverlayLayer(): void {
    if (!ocrLayerEl) return;
    ocrLayerEl.innerHTML = "";
    const selection = deps.getSelection();
    if (!selection || ocrLines.length === 0) {
      ocrLayerEl.classList.add("hidden");
      return;
    }
    const pr = deps.rectCssToPhys(selection);
    const imgW = Math.max(1, pr.w);
    const imgH = Math.max(1, pr.h);
    for (const line of ocrLines) {
      const box = document.createElement("div");
      box.className = "overlay-ocr-box";
      box.style.left = `${(line.bounds.x / imgW) * 100}%`;
      box.style.top = `${(line.bounds.y / imgH) * 100}%`;
      box.style.width = `${(line.bounds.width / imgW) * 100}%`;
      box.style.height = `${(line.bounds.height / imgH) * 100}%`;
      const cssLineH = Math.max(10, Math.round((line.bounds.height / imgH) * selection.h * 0.82));
      box.style.fontSize = `${cssLineH}px`;
      box.textContent = line.text;
      deps.bindTooltip(box, "拖选文字或双击复制本行");
      box.addEventListener("mousedown", (e) => e.stopPropagation());
      box.addEventListener("dblclick", async (e) => {
        e.stopPropagation();
        await deps.lukit.clipboard.write(line.text);
        deps.showToast("已复制该行文字");
      });
      ocrLayerEl.appendChild(box);
    }
    syncLayerToSelection(selection);
  }

  function syncLayerToSelection(selection: Rect | null): void {
    if (!ocrLayerEl) return;
    if (selection && ocrLines.length > 0) {
      ocrLayerEl.classList.remove("hidden");
      ocrLayerEl.style.transform = `translate3d(${Math.round(selection.x)}px, ${Math.round(selection.y)}px, 0)`;
      ocrLayerEl.style.width = `${Math.max(1, Math.round(selection.w))}px`;
      ocrLayerEl.style.height = `${Math.max(1, Math.round(selection.h))}px`;
    } else {
      ocrLayerEl.classList.add("hidden");
    }
  }

  function updateDrawer(): void {
    if (!ocrDrawerEl || !ocrTextareaEl || !ocrMetaEl) return;
    if (!ocrLoading && ocrTextResult === null) {
      ocrDrawerEl.classList.add("hidden");
      rebuildOverlayLayer();
      return;
    }
    rebuildOverlayLayer();
    ocrDrawerEl.classList.remove("hidden");
    const autoCheck = ocrDrawerEl.querySelector("#ocr-auto-copy-check") as HTMLInputElement | null;
    if (autoCheck) autoCheck.checked = Boolean(deps.getSettings().ocrAutoCopyAndClose);
    ocrTextareaEl.value = ocrLoading ? "正在离线识别文字，请稍候..." : ocrTextResult ?? "";
    ocrMetaEl.textContent = ocrLoading
      ? "识别中"
      : ocrLangLabel
      ? `${ocrLangLabel} · ${ocrLines.length} 行`
      : "";

    const selection = deps.getSelection();
    const cursorPos = deps.getCursorPos();
    const mon = selection
      ? deps.getMonitorForRect(selection)
      : deps.getMonitorForPoint(cursorPos.x, cursorPos.y);
    const s = selection
      ? deps.getMonitorUiScaleForRect(selection)
      : deps.getMonitorUiScaleAt(cursorPos.x, cursorPos.y);
    const drawerW = 320 * s;
    const drawerH = 260 * s;
    const gap = 12 * s;
    const pad = 10 * s;
    let left = selection ? selection.x + selection.w + gap : mon.x + mon.w - drawerW - 16 * s;
    if (left + drawerW > mon.x + mon.w - pad) {
      left = selection ? selection.x - drawerW - gap : mon.x + mon.w - drawerW - 16 * s;
    }
    left = Math.max(mon.x + pad, Math.min(mon.x + mon.w - drawerW - pad, left));
    const top = Math.max(
      mon.y + pad,
      Math.min(mon.y + mon.h - drawerH - pad, selection ? selection.y : mon.y + 20 * s)
    );
    ocrDrawerEl.style.transform = `translate3d(${Math.round(left)}px, ${Math.round(top)}px, 0) scale(${s})`;
  }

  function applyState(st: OcrUiStateUpdate): void {
    ocrLoading = st.loading;
    ocrLines = st.lines;
    ocrLangLabel = st.langLabel;
    ocrTextResult = st.textResult;
    if (st.updateDrawer) updateDrawer();
    if (st.refreshSelection) deps.scheduleFrame({ selection: true });
  }

  function clear(opts?: { redrawDrawer?: boolean }): void {
    ocrLoading = false;
    ocrTextResult = null;
    ocrLangLabel = "";
    ocrLines = [];
    if (opts?.redrawDrawer) {
      updateDrawer();
    }
  }

  function hideAll(): void {
    if (ocrLayerEl) {
      ocrLayerEl.classList.add("hidden");
      ocrLayerEl.innerHTML = "";
    }
    if (ocrDrawerEl) {
      ocrDrawerEl.classList.add("hidden");
    }
  }

  return {
    mountLayer,
    mountDrawer,
    applyState,
    syncLayerToSelection,
    updateDrawer,
    clear,
    hideAll,
  };
}
