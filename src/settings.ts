import {
  getLukit,
  syncTheme,
  loadSettings,
  saveSettings,
  notifyUser,
  type ColorFormat,
  type PluginSettings,
} from "./sdk";

import type { LukitClient } from "@taolito/lukit-plugin-sdk";

let lukit: LukitClient = getLukit({ bindEscapeKey: false });
let mountedRootEl: HTMLElement | null = null;

const SHORTCUT_ITEMS: Array<{
  code: string;
  label: string;
  placeholder: string;
  openMode: "window" | "main";
}> = [
  { code: "capture", label: "截图", placeholder: "Alt+A", openMode: "window" },
  { code: "pin-clipboard", label: "剪贴板贴图", placeholder: "Alt+T", openMode: "window" },
  { code: "pin-selected-text", label: "选中文字贴图", placeholder: "Alt+Shift+T", openMode: "window" },
  { code: "ocr", label: "截图识字 (OCR)", placeholder: "Alt+O", openMode: "window" },
  { code: "long-capture", label: "滚动长截图", placeholder: "Alt+L", openMode: "window" },
  { code: "gif-record", label: "录制", placeholder: "Alt+G", openMode: "window" },
  { code: "pin-toggle-passthrough", label: "切换贴图穿透", placeholder: "Alt+Shift+P", openMode: "window" },
  { code: "pin-toggle-visibility", label: "隐藏/显示全部贴图", placeholder: "Alt+Shift+H", openMode: "window" },
];

const MODIFIER_CODES = new Set([
  "ControlLeft",
  "ControlRight",
  "AltLeft",
  "AltRight",
  "ShiftLeft",
  "ShiftRight",
  "MetaLeft",
  "MetaRight",
]);

const SPECIAL_CODE_MAP: Record<string, string> = {
  Space: "Space",
  Tab: "Tab",
  PrintScreen: "PrintScreen",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Minus: "-",
  Equal: "=",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
};

function mapEventCodeToKey(e: KeyboardEvent): string | null {
  const code = e.code || "";
  if (MODIFIER_CODES.has(code)) return null;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return code;
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) return code;
  if (SPECIAL_CODE_MAP[code]) return SPECIAL_CODE_MAP[code];

  // Fallback for non-standard keyboards when code is empty
  if (e.key && e.key.length === 1 && /^[a-zA-Z0-9]$/.test(e.key)) {
    return e.key.toUpperCase();
  }
  return null;
}

function getHeldModifiers(e: KeyboardEvent): string[] {
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Super");
  return mods;
}

function isStandaloneAllowedKey(key: string): boolean {
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(key) || key === "PrintScreen";
}

function renderKeycapsHtml(shortcut: string): string {
  const parts = shortcut
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  return parts
    .map((part) => `<kbd class="shortcut-kbd">${part}</kbd>`)
    .join('<span class="shortcut-plus">+</span>');
}

let activeRecorderCleanup: (() => void) | null = null;

function stopActiveRecorder(): void {
  if (activeRecorderCleanup) {
    const fn = activeRecorderCleanup;
    activeRecorderCleanup = null;
    fn();
  }
}

async function bindShortcut(code: string, label: string, shortcut: string): Promise<void> {
  try {
    const itemMeta = SHORTCUT_ITEMS.find((it) => it.code === code);
    await lukit.shortcuts.bind({
      shortcut,
      hotkey: shortcut,
      featureCode: code,
      openMode: itemMeta?.openMode ?? "window",
    } as Parameters<typeof lukit.shortcuts.bind>[0]);
  } catch (err) {
    await notifyUser(
      lukit,
      "快捷键绑定失败",
      err instanceof Error ? err.message : String(err),
      true
    );
  } finally {
    await render();
  }
}

async function render(): Promise<void> {
  stopActiveRecorder();
  const root = mountedRootEl ?? document.getElementById("settings-root");
  if (!root) return;
  const prevScrollTop = document.scrollingElement?.scrollTop ?? window.scrollY ?? 0;
  const isStandalone = lukit.getWindowContext().standalone;

  const settings = await loadSettings(lukit);
  const shortcutMap = new Map<string, string>();
  try {
    const listed = await lukit.shortcuts.list();
    for (const item of listed.items) {
      const key = item.shortcut || (item as unknown as { hotkey?: string }).hotkey;
      if (item.featureCode && key) shortcutMap.set(item.featureCode, key);
    }
  } catch {
    // ignore
  }

  const renderSwitch = (id: string, on: boolean) =>
    `<button type="button" class="switch-btn ${on ? "on" : ""}" data-switch="${id}" aria-pressed="${on}"></button>`;

  root.innerHTML = `
    <div class="settings-shell">
      <div class="hub-header">
        <div>
          <div class="hub-title">截图设置</div>
          <div class="hub-subtitle">全局快捷键、快速保存目录、取色格式与录屏参数</div>
        </div>
        ${isStandalone ? '<button type="button" class="fluent-btn" id="btn-close">关闭</button>' : ""}
      </div>

      <section class="settings-section">
        <div class="settings-section-title">全局快捷键（点击按键框按下组合键，或点击建议快捷键一键应用）</div>
        ${SHORTCUT_ITEMS.map((s) => {
          const bound = shortcutMap.get(s.code) ?? "";
          const isSuggestedApplied = bound.toLowerCase() === s.placeholder.toLowerCase();
          return `
          <div class="setting-row">
            <div class="setting-label">
              <span>${s.label}</span>
              <small class="shortcut-suggest-wrap">建议：<button
                type="button"
                class="shortcut-suggest-btn ${isSuggestedApplied ? "is-applied" : ""}"
                data-sc-apply="${s.code}"
                data-sc-label="${s.label}"
                data-sc-shortcut="${s.placeholder}"
                title="${isSuggestedApplied ? "当前已使用推荐快捷键" : `点击直接设为 ${s.placeholder}`}"
                ${isSuggestedApplied ? "disabled" : ""}
              >${s.placeholder}</button></small>
            </div>
            <div class="shortcut-control">
              <button
                type="button"
                class="shortcut-recorder ${bound ? "is-bound" : ""}"
                data-sc-recorder="${s.code}"
                data-sc-label="${s.label}"
                data-sc-placeholder="${s.placeholder}"
                data-sc-bound="${bound}"
                title="点击后按下对应组合键绑定，Esc 取消，Backspace 解绑"
              >
                ${
                  bound
                    ? renderKeycapsHtml(bound)
                    : `<span class="shortcut-placeholder">点击按下快捷键</span>`
                }
              </button>
              <button
                type="button"
                class="fluent-btn"
                data-sc-unbind="${s.code}"
                ${bound ? "" : "disabled"}
              >解绑</button>
            </div>
          </div>
        `;
        }).join("")}
      </section>

      <section class="settings-section">
        <div class="settings-section-title">快速保存与文件命名</div>
        <div class="setting-row">
          <div class="setting-label">
            <span>快速保存目录 (Ctrl+Shift+S)</span>
            <small>${settings.quickSaveDirPath ?? "未授权目录（点击右侧选择）"}</small>
          </div>
          <button type="button" class="fluent-btn primary" id="btn-pick-dir">选择目录</button>
        </div>
        <div class="setting-row">
          <div class="setting-label">
            <span>文件名前缀</span>
            <small>示例：${settings.filePrefix}_20261225_103000.png</small>
          </div>
          <input class="fluent-input" id="input-prefix" style="width:156px" value="${settings.filePrefix}" />
        </div>
      </section>

      <section class="settings-section">
        <div class="settings-section-title">选区、取色与录屏参数</div>
        <div class="setting-row">
          <div class="setting-label">
            <span>放大镜默认取色格式</span>
            <small>截图时按 Shift 切换格式，按 C 复制色值</small>
          </div>
          <div class="segmented" data-seg="colorFormat">
            ${(["HEX", "RGB", "HSL"] as ColorFormat[])
              .map(
                (fmt) =>
                  `<button type="button" class="${settings.colorFormat === fmt ? "active" : ""}" data-val="${fmt}">${fmt}</button>`
              )
              .join("")}
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-label">
            <span>录制帧率 (GIF / MP4)</span>
            <small>10fps 体积更小，15fps 动效更流畅</small>
          </div>
          <div class="segmented" data-seg="gifFps">
            <button type="button" class="${settings.gifFps === 10 ? "active" : ""}" data-val="10">10 fps</button>
            <button type="button" class="${settings.gifFps === 15 ? "active" : ""}" data-val="15">15 fps</button>
          </div>
        </div>

        <div class="setting-row">
          <div class="setting-label">
            <span>智能窗口边界吸附</span>
            <small>移动鼠标自动高亮桌面应用窗口（Tab 可切层级）</small>
          </div>
          ${renderSwitch("smartSnapWindows", settings.smartSnapWindows)}
        </div>

        <div class="setting-row">
          <div class="setting-label">
            <span>智能 UIA 控件级吸附</span>
            <small>精确识别窗口内部按钮、输入框与面板区域</small>
          </div>
          ${renderSwitch("smartSnapElements", settings.smartSnapElements)}
        </div>

        <div class="setting-row">
          <div class="setting-label">
            <span>点击 OCR 直接复制文字到剪贴板</span>
            <small>默认关闭；开启后点击 OCR 将直接复制识别文字并退出，不再弹出识别界面</small>
          </div>
          ${renderSwitch("ocrAutoCopyAndClose", settings.ocrAutoCopyAndClose)}
        </div>

        <div class="setting-row">
          <div class="setting-label">
            <span>完成后发送系统通知</span>
            <small>复制、保存或编码完成时弹出气泡提示</small>
          </div>
          ${renderSwitch("showNotification", settings.showNotification)}
        </div>
      </section>
    </div>
  `;

  document.getElementById("btn-close")?.addEventListener("click", () => {
    void lukit.window.close(lukit.getWindowContext().label || undefined);
  });

  document.getElementById("btn-pick-dir")?.addEventListener("click", async () => {
    const picked = await lukit.fs.pickDirectory("选择截图快速保存目录");
    if (!picked.canceled && picked.dirId) {
      await saveSettings(lukit, {
        quickSaveDirId: picked.dirId,
        quickSaveDirPath: picked.path ?? picked.name ?? picked.dirId,
      });
      await render();
    }
  });

  document.getElementById("input-prefix")?.addEventListener("change", async (e) => {
    const val = (e.target as HTMLInputElement).value.trim() || "Screenshot";
    await saveSettings(lukit, { filePrefix: val });
    await render();
  });

  // 点击建议快捷键一键应用为当前快捷键
  root.querySelectorAll<HTMLButtonElement>("[data-sc-apply]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const code = btn.dataset.scApply;
      const shortcut = btn.dataset.scShortcut;
      const label = btn.dataset.scLabel || code || "";
      if (!code || !shortcut) return;
      stopActiveRecorder();
      btn.disabled = true;
      void bindShortcut(code, label, shortcut);
    });
  });

  // 按键录制式快捷键绑定
  root.querySelectorAll<HTMLButtonElement>("[data-sc-recorder]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const wasRecording = btn.classList.contains("is-recording");
      stopActiveRecorder();
      if (wasRecording) return;

      const code = btn.dataset.scRecorder!;
      const label = btn.dataset.scLabel || code;
      const prevBound = btn.dataset.scBound || "";
      let saving = false;

      btn.classList.add("is-recording");
      btn.innerHTML = `<span class="shortcut-listening">请按下组合键...</span>`;

      const restoreDisplay = () => {
        btn.classList.remove("is-recording", "is-warn");
        btn.innerHTML = prevBound
          ? renderKeycapsHtml(prevBound)
          : `<span class="shortcut-placeholder">点击按下快捷键</span>`;
      };

      const onKeyDown = (e: KeyboardEvent) => {
        if (saving) return;
        e.preventDefault();
        e.stopPropagation();

        const mods = getHeldModifiers(e);

        // 单独按 Esc 取消录制
        if (e.key === "Escape" && mods.length === 0) {
          stopActiveRecorder();
          return;
        }

        // 单独按 Backspace / Delete 直接解绑
        if ((e.key === "Backspace" || e.key === "Delete") && mods.length === 0) {
          if (!prevBound) {
            stopActiveRecorder();
            return;
          }
          saving = true;
          stopActiveRecorder();
          void lukit.shortcuts
            .unbind({ featureCode: code })
            .catch(() => {})
            .finally(() => {
              void render();
            });
          return;
        }

        // 仅按住修饰键时实时预览
        const mainKey = mapEventCodeToKey(e);
        if (!mainKey) {
          btn.classList.remove("is-warn");
          if (mods.length > 0) {
            btn.innerHTML = `${renderKeycapsHtml(mods.join("+"))}<span class="shortcut-plus">+</span><span class="shortcut-listening">...</span>`;
          }
          return;
        }

        // 普通按键必须配合修饰键（F1-F24 / PrintScreen 允许单键）
        if (mods.length === 0 && !isStandaloneAllowedKey(mainKey)) {
          btn.classList.add("is-warn");
          btn.innerHTML = `<span class="shortcut-warn">需配合 Ctrl / Alt / Shift</span>`;
          return;
        }

        const shortcut = [...mods, mainKey].join("+");
        saving = true;
        btn.classList.remove("is-warn");
        btn.innerHTML = renderKeycapsHtml(shortcut);

        // 先移除监听，避免绑定期间重复触发
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("keyup", onKeyUp, true);
        window.removeEventListener("mousedown", onOutsideClick, true);
        activeRecorderCleanup = null;

        void bindShortcut(code, label, shortcut);
      };

      const onKeyUp = (e: KeyboardEvent) => {
        if (saving) return;
        const mods = getHeldModifiers(e);
        btn.classList.remove("is-warn");
        if (mods.length > 0) {
          btn.innerHTML = `${renderKeycapsHtml(mods.join("+"))}<span class="shortcut-plus">+</span><span class="shortcut-listening">...</span>`;
        } else {
          btn.innerHTML = `<span class="shortcut-listening">请按下组合键...</span>`;
        }
      };

      const onOutsideClick = (e: MouseEvent) => {
        if (e.target === btn || btn.contains(e.target as Node)) return;
        stopActiveRecorder();
      };

      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener("keyup", onKeyUp, true);
      window.addEventListener("mousedown", onOutsideClick, true);

      activeRecorderCleanup = () => {
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener("keyup", onKeyUp, true);
        window.removeEventListener("mousedown", onOutsideClick, true);
        restoreDisplay();
      };
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-sc-unbind]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const code = btn.dataset.scUnbind!;
      await lukit.shortcuts.unbind({ featureCode: code }).catch(() => {});
      await render();
    });
  });

  root.querySelectorAll<HTMLElement>("[data-seg]").forEach((seg) => {
    const key = seg.dataset.seg as keyof PluginSettings;
    seg.querySelectorAll<HTMLButtonElement>("button").forEach((b) => {
      b.addEventListener("click", async () => {
        const raw = b.dataset.val!;
        const val = key === "gifFps" ? (Number(raw) as 10 | 15) : (raw as ColorFormat);
        await saveSettings(lukit, { [key]: val } as Partial<PluginSettings>);
        await render();
      });
    });
  });

  root.querySelectorAll<HTMLButtonElement>("[data-switch]").forEach((sw) => {
    const key = sw.dataset.switch as keyof PluginSettings;
    sw.addEventListener("click", async () => {
      const curr = await loadSettings(lukit);
      await saveSettings(lukit, { [key]: !curr[key] } as Partial<PluginSettings>);
      await render();
    });
  });

  if (prevScrollTop > 0) {
    requestAnimationFrame(() => {
      if (document.scrollingElement) {
        document.scrollingElement.scrollTop = prevScrollTop;
      } else {
        window.scrollTo(0, prevScrollTop);
      }
    });
  }
}

export function isSettingsRecordingShortcut(): boolean {
  return activeRecorderCleanup !== null;
}

export async function mountSettingsView(
  lukitClient: LukitClient,
  rootEl: HTMLElement
): Promise<void> {
  lukit = lukitClient;
  mountedRootEl = rootEl;
  await syncTheme(lukit);
  await render();
}

// 仅在独立打开 settings.html（存在 #settings-root）时自动挂载
const standaloneRoot = document.getElementById("settings-root");
if (standaloneRoot) {
  void mountSettingsView(lukit, standaloneRoot);
}
