import { getLukit } from "./sdk";

const lukit = getLukit({ bindEscapeKey: false });
const MIN_FRAME_PHYS = 70; // 最小 64px 内容区 + 6px 边框留白

type ResizeDir = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se";

function getSelfLabel(): string | undefined {
  return lukit.getWindowContext().label || undefined;
}

function parseHashConfig(): { isGif: boolean; isDraggable: boolean; hudLabel: string | null } {
  const raw = window.location.hash.startsWith("#")
    ? window.location.hash.slice(1)
    : window.location.hash;

  if (raw === "gif") {
    return { isGif: true, isDraggable: false, hudLabel: null };
  }
  if (raw === "gif-ready") {
    return { isGif: true, isDraggable: true, hudLabel: null };
  }
  if (raw === "long-ready") {
    return { isGif: false, isDraggable: true, hudLabel: null };
  }

  const sp = new URLSearchParams(raw);
  const mode = sp.get("mode") || "";
  const hudLabel = sp.get("hud") || null;
  return {
    isGif: mode === "gif" || mode === "gif-ready",
    isDraggable: mode === "gif-ready" || mode === "long-ready",
    hudLabel,
  };
}

function boot(): void {
  const cfg = parseHashConfig();
  let hudLabel = cfg.hudLabel;

  if (cfg.isGif) {
    document.body.classList.add("is-gif");
  }
  if (cfg.isDraggable) {
    document.body.classList.add("is-draggable");
  }

  // Esc 取消 / Enter 开始：避免点击选区框获得焦点后 Esc 失效
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (hudLabel) {
          void lukit.window.postMessage(hudLabel, { type: "frame-cancel" }).catch(() => {});
        } else {
          void lukit.window.close(getSelfLabel()).catch(() => {});
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (hudLabel) {
          void lukit.window.postMessage(hudLabel, { type: "frame-confirm" }).catch(() => {});
        }
      }
    },
    true
  );

  // 实时同步选区窗口位置/尺寸给悬浮工具栏
  let pendingBounds: {
    physicalX: number;
    physicalY: number;
    physicalWidth: number;
    physicalHeight: number;
    scaleFactor: number;
  } | null = null;
  let rafScheduled = false;

  const notifyHudBounds = (bounds: {
    physicalX: number;
    physicalY: number;
    physicalWidth: number;
    physicalHeight: number;
    scaleFactor: number;
  }) => {
    if (!hudLabel || !document.body.classList.contains("is-draggable")) return;
    pendingBounds = bounds;
    if (!rafScheduled) {
      rafScheduled = true;
      window.requestAnimationFrame(() => {
        rafScheduled = false;
        if (!pendingBounds || !hudLabel) return;
        if (!document.body.classList.contains("is-draggable")) {
          pendingBounds = null;
          return;
        }
        const payload = { type: "frame-moved", ...pendingBounds };
        pendingBounds = null;
        void lukit.window.postMessage(hudLabel, payload).catch(() => {});
      });
    }
  };

  // 8 方向缩放状态
  let activeResize: {
    dir: ResizeDir;
    pointerId: number;
    targetEl: HTMLElement;
    startScreenX: number;
    startScreenY: number;
    startX: number;
    startY: number;
    startW: number;
    startH: number;
    sf: number;
  } | null = null;
  let resizeBusy = false;
  let pendingResizeRect: { x: number; y: number; w: number; h: number; sf: number } | null = null;

  const flushResize = () => {
    if (resizeBusy || !pendingResizeRect) return;
    const next = pendingResizeRect;
    pendingResizeRect = null;
    const selfLabel = getSelfLabel();
    if (!selfLabel) return;
    resizeBusy = true;
    void lukit.window
      .setBounds({
        label: selfLabel,
        x: next.x,
        y: next.y,
        width: next.w,
        height: next.h,
        unit: "physical",
      })
      .catch(() => {})
      .finally(() => {
        resizeBusy = false;
        if (pendingResizeRect) {
          flushResize();
        }
      });
  };

  const zones = document.querySelectorAll<HTMLElement>(".resize-zone[data-dir]");
  zones.forEach((zone) => {
    zone.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !document.body.classList.contains("is-draggable")) return;
      const dir = zone.dataset.dir as ResizeDir | undefined;
      if (!dir) return;
      e.preventDefault();
      e.stopPropagation();

      const pointerId = e.pointerId;
      const startScreenX = e.screenX;
      const startScreenY = e.screenY;
      try {
        zone.setPointerCapture(pointerId);
      } catch {
        // ignore
      }

      const selfLabel = getSelfLabel();
      void lukit.window
        .getBounds(selfLabel)
        .then((b) => {
          if (!b || !Number.isFinite(b.physicalX) || !Number.isFinite(b.physicalWidth)) return;
          activeResize = {
            dir,
            pointerId,
            targetEl: zone,
            startScreenX,
            startScreenY,
            startX: Math.round(b.physicalX),
            startY: Math.round(b.physicalY),
            startW: Math.round(b.physicalWidth),
            startH: Math.round(b.physicalHeight),
            sf: b.scaleFactor > 0 ? b.scaleFactor : window.devicePixelRatio || 1,
          };
        })
        .catch(() => {});
    });

    zone.addEventListener("pointermove", (e) => {
      if (!activeResize || activeResize.pointerId !== e.pointerId) return;
      e.preventDefault();
      const { dir, startScreenX, startScreenY, startX, startY, startW, startH, sf } = activeResize;
      const dx = Math.round((e.screenX - startScreenX) * sf);
      const dy = Math.round((e.screenY - startScreenY) * sf);

      let x = startX;
      let y = startY;
      let w = startW;
      let h = startH;

      if (dir.includes("e")) {
        w = Math.max(MIN_FRAME_PHYS, startW + dx);
      }
      if (dir.includes("s")) {
        h = Math.max(MIN_FRAME_PHYS, startH + dy);
      }
      if (dir.includes("w")) {
        const nextW = Math.max(MIN_FRAME_PHYS, startW - dx);
        x = startX + (startW - nextW);
        w = nextW;
      }
      if (dir.includes("n")) {
        const nextH = Math.max(MIN_FRAME_PHYS, startH - dy);
        y = startY + (startH - nextH);
        h = nextH;
      }

      pendingResizeRect = { x, y, w, h, sf };
      flushResize();
      notifyHudBounds({
        physicalX: x,
        physicalY: y,
        physicalWidth: w,
        physicalHeight: h,
        scaleFactor: sf,
      });
    });

    const endResize = (e: PointerEvent) => {
      if (!activeResize || activeResize.pointerId !== e.pointerId) return;
      try {
        activeResize.targetEl.releasePointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      activeResize = null;
    };
    zone.addEventListener("pointerup", endResize);
    zone.addEventListener("pointercancel", endResize);
  });

  // 选区内部按住拖动整体移动位置
  document.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    if (!document.body.classList.contains("is-draggable")) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest(".resize-zone")) return;
    e.preventDefault();
    void lukit.window.startDragging(getSelfLabel()).catch(() => {});
  });

  lukit.onBoundsChange((ev) => {
    if (!hudLabel || !document.body.classList.contains("is-draggable")) return;
    if (!Number.isFinite(ev.physicalX) || !Number.isFinite(ev.physicalY)) return;
    notifyHudBounds({
      physicalX: ev.physicalX,
      physicalY: ev.physicalY,
      physicalWidth: ev.physicalWidth,
      physicalHeight: ev.physicalHeight,
      scaleFactor: ev.scaleFactor,
    });
  });

  lukit.onWindowMessage((ev) => {
    const payload = ev.payload as { type?: string; hudLabel?: string } | null;
    if (!payload) return;
    if (payload.hudLabel) {
      hudLabel = payload.hudLabel;
    }
    if (payload.type === "gif-recording" || payload.type === "long-capturing") {
      document.body.classList.remove("is-draggable");
      activeResize = null;
      pendingBounds = null;
    } else if (payload.type === "gif-ready") {
      document.body.classList.add("is-gif", "is-draggable");
    } else if (payload.type === "long-ready") {
      document.body.classList.remove("is-gif");
      document.body.classList.add("is-draggable");
    }
  });
}

boot();
