import type { LukitClient } from "@taolito/lukit-plugin-sdk";
import type { AbsRect } from "./geometry";

export async function captureRegionRawRgbaAbs(
  lukit: LukitClient,
  rect: AbsRect
): Promise<{ rgba: Uint8ClampedArray; w: number; h: number }> {
  const cap = await lukit.screen.capture({
    region: { x: rect.x, y: rect.y, width: rect.w, height: rect.h },
    format: "raw_rgba",
    encoding: "frame",
    hideWindow: false,
    restoreWindow: false,
  });
  if (!cap.frameUrl || !cap.frameId) {
    throw new Error("区域截屏未返回帧数据");
  }
  try {
    const resp = await fetch(cap.frameUrl);
    const buf = await resp.arrayBuffer();
    return { rgba: new Uint8ClampedArray(buf), w: cap.width, h: cap.height };
  } finally {
    await lukit.screen.releaseFrame({ frameId: cap.frameId }).catch(() => {});
  }
}
