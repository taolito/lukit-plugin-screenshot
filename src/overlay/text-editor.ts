import { measureTextBox, nextAnnoId } from "./annotations";
import type { Annotation, Rect } from "./types";

export interface TextEditorDeps {
  getMountRoot: () => HTMLElement;
  getSelection: () => Rect | null;
  getMonitorForRect: (r: Rect) => Rect;
  getMonitorForPoint: (x: number, y: number) => Rect;
  getActiveFontSize: () => number;
  getActiveColor: () => string;
  getActiveStroke: () => number;
  onCommitNew: (anno: Annotation) => void;
  onCommitEdit: (anno: Annotation, nextText: string, width: number, height: number) => void;
}

export interface TextEditorController {
  open: (cssX: number, cssY: number, editingAnno?: Annotation) => void;
  cancel: () => void;
}

export function createTextEditorController(deps: TextEditorDeps): TextEditorController {
  let activeInput: HTMLInputElement | null = null;

  function cancel(): void {
    if (activeInput) {
      activeInput.remove();
      activeInput = null;
    }
  }

  function open(cssX: number, cssY: number, editingAnno?: Annotation): void {
    if (activeInput) {
      activeInput.blur();
    }

    const input = document.createElement("input");
    input.type = "text";
    input.className = "inline-text-input";
    input.placeholder = "输入文字，回车确认";
    const fontSize = editingAnno?.fontSize ?? deps.getActiveFontSize();
    if (editingAnno?.text) input.value = editingAnno.text;

    const selection = deps.getSelection();
    const mon = selection ? deps.getMonitorForRect(selection) : deps.getMonitorForPoint(cssX, cssY);
    const clampedX = Math.max(mon.x + 6, Math.min(mon.x + mon.w - 140, cssX));
    const clampedY = Math.max(mon.y + 6, Math.min(mon.y + mon.h - fontSize - 18, cssY));
    input.style.left = `${Math.round(clampedX)}px`;
    input.style.top = `${Math.round(clampedY)}px`;
    input.style.color = editingAnno?.color ?? deps.getActiveColor();
    input.style.fontSize = `${fontSize}px`;

    deps.getMountRoot().appendChild(input);
    activeInput = input;

    let isComposing = false;
    let done = false;

    const commit = () => {
      if (done) return;
      done = true;
      if (activeInput === input) activeInput = null;
      const val = input.value.trim();
      input.remove();
      if (!val) return;
      const sz = measureTextBox(val, fontSize);
      if (editingAnno) {
        deps.onCommitEdit(editingAnno, val, sz.w, sz.h);
      } else {
        deps.onCommitNew({
          id: nextAnnoId(),
          kind: "text",
          color: deps.getActiveColor(),
          strokeWidth: deps.getActiveStroke(),
          fontSize,
          rotation: 0,
          x1: clampedX,
          y1: clampedY,
          x2: clampedX + sz.w,
          y2: clampedY + sz.h,
          text: val,
          textW: sz.w,
          textH: sz.h,
        });
      }
    };

    input.addEventListener("mousedown", (e) => e.stopPropagation());
    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("compositionstart", () => {
      isComposing = true;
    });
    input.addEventListener("compositionend", () => {
      isComposing = false;
    });
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter" && !isComposing) {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        done = true;
        if (activeInput === input) activeInput = null;
        input.remove();
      }
    });
    input.addEventListener("blur", commit);

    // 调用方已在 mousedown/dblclick 中 preventDefault，直接同步聚焦，无需 180ms 延时保护
    input.focus();
    if (editingAnno?.text) {
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }

  return { open, cancel };
}
