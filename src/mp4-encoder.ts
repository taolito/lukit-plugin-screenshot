import { ArrayBufferTarget, Muxer } from "mp4-muxer";

export interface RecordedRawFrame {
  rgba: Uint8ClampedArray;
  delayCs: number;
  timestampMs: number;
}

export function isMp4EncodingSupported(): boolean {
  return (
    typeof globalThis.VideoEncoder === "function" &&
    typeof globalThis.VideoFrame === "function"
  );
}

/**
 * 探测当前 WebView2 / Chromium 环境支持的最优 H.264 (AVC) 编码配置。
 * 优先硬件加速 + 通用性最高的 Baseline/Main Profile，确保微信/QQ/系统播放器直出可播。
 */
async function resolveSupportedH264Config(
  width: number,
  height: number,
  fps: number
): Promise<VideoEncoderConfig> {
  const bitrate = Math.min(
    12_000_000,
    Math.max(800_000, Math.round(width * height * fps * 0.14))
  );

  // 高分辨率选区 (>1080p) 需要 Level 5.1；常规选区优先 Baseline 4.0（兼容性最好）
  const isHighRes = width * height > 2_073_600;
  const codecs = isHighRes
    ? ["avc1.420033", "avc1.640033", "avc1.4d0033", "avc1.420028", "avc1.4d002a"]
    : ["avc1.420028", "avc1.420033", "avc1.4d002a", "avc1.640033", "avc1.42E01E"];

  const accelModes: HardwareAcceleration[] = ["prefer-hardware", "no-preference", "prefer-software"];

  for (const hardwareAcceleration of accelModes) {
    for (const codec of codecs) {
      const cfg: VideoEncoderConfig = {
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        hardwareAcceleration,
        avc: { format: "avc" },
      };
      try {
        const support = await VideoEncoder.isConfigSupported(cfg);
        if (support.supported) {
          return support.config ?? cfg;
        }
      } catch {
        // try next candidate
      }
    }
  }

  throw new Error("当前运行环境不支持 H.264 (WebCodecs) 视频编码");
}

/**
 * 将录制的原始 RGBA 帧序列编码封装为标准 H.264 MP4（Fast Start，兼容微信/QQ/全平台播放器）。
 */
export async function encodeFramesToMp4(
  width: number,
  height: number,
  frames: RecordedRawFrame[],
  fps: number,
  onProgress?: (encoded: number, total: number) => void
): Promise<Uint8Array> {
  if (!isMp4EncodingSupported()) {
    throw new Error("当前运行环境不支持 WebCodecs VideoEncoder");
  }
  if (frames.length === 0) {
    throw new Error("没有可编码的视频帧");
  }

  // H.264 (YUV420p) 强制要求宽高均为偶数且 >= 16
  const encW = Math.max(16, width % 2 === 0 ? width : width + 1);
  const encH = Math.max(16, height % 2 === 0 ? height : height + 1);
  const safeFps = Math.max(4, Math.min(60, Math.round(fps) || 10));

  const encoderConfig = await resolveSupportedH264Config(encW, encH, safeFps);

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: {
      codec: "avc",
      width: encW,
      height: encH,
    },
    fastStart: "in-memory",
    firstTimestampBehavior: "offset",
  });

  let encodeError: Error | null = null;
  let notifyQueueWaiter: (() => void) | null = null;
  const wakeQueueWaiter = () => {
    const fn = notifyQueueWaiter;
    if (fn) {
      notifyQueueWaiter = null;
      fn();
    }
  };

  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      muxer.addVideoChunk(chunk, meta);
    },
    error: (err) => {
      encodeError = err instanceof Error ? err : new Error(String(err));
      wakeQueueWaiter();
    },
  });
  encoder.addEventListener("dequeue", wakeQueueWaiter);

  const waitForQueueCapacity = async (maxQueueSize: number): Promise<void> => {
    while (encoder.encodeQueueSize > maxQueueSize) {
      if (encodeError) throw encodeError;
      if (encoder.state === "closed") return;
      await new Promise<void>((resolve) => {
        notifyQueueWaiter = resolve;
      });
    }
  };

  encoder.configure(encoderConfig);

  // 偶数尺寸直接用 RGBA 原始缓冲构建 VideoFrame，零 Canvas/putImageData 拷贝；奇数尺寸或不支持时按需懒建补边画布
  let padCanvas: HTMLCanvasElement | null = null;
  let padCtx: CanvasRenderingContext2D | null = null;
  let canUseDirectRgbaFrame = encW === width && encH === height;

  const createFrameViaPadCanvas = (
    f: RecordedRawFrame,
    timestampUs: number,
    durationUs: number
  ): VideoFrame => {
    if (!padCanvas || !padCtx) {
      padCanvas = document.createElement("canvas");
      padCanvas.width = encW;
      padCanvas.height = encH;
      padCtx = padCanvas.getContext("2d", { alpha: false });
      if (!padCtx) {
        throw new Error("无法创建 MP4 编码画布上下文");
      }
    }
    const imgData = new ImageData(
      new Uint8ClampedArray(f.rgba.buffer as ArrayBuffer, f.rgba.byteOffset, f.rgba.byteLength),
      width,
      height
    );
    padCtx.putImageData(imgData, 0, 0);
    if (encW > width) {
      padCtx.drawImage(padCanvas, width - 1, 0, 1, height, width, 0, encW - width, height);
    }
    if (encH > height) {
      padCtx.drawImage(padCanvas, 0, height - 1, encW, 1, 0, height, encW, encH - height);
    }
    return new VideoFrame(padCanvas, { timestamp: timestampUs, duration: durationUs });
  };

  const nominalDurationUs = Math.round(1_000_000 / safeFps);
  const keyFrameInterval = Math.max(10, safeFps * 2);
  let lastTimestampUs = -1;

  try {
    for (let i = 0; i < frames.length; i++) {
      if (encodeError) throw encodeError;

      const f = frames[i];

      // 真实采集时间戳（单调递增，避免录制耗时抖动导致音画/倍速异常）
      let timestampUs = Math.max(0, Math.round(f.timestampMs * 1000));
      if (timestampUs <= lastTimestampUs) {
        timestampUs = lastTimestampUs + Math.max(10_000, Math.round(f.delayCs * 10_000));
      }
      lastTimestampUs = timestampUs;

      let durationUs = nominalDurationUs;
      if (i + 1 < frames.length) {
        const nextUs = Math.round(frames[i + 1].timestampMs * 1000);
        if (nextUs > timestampUs) {
          durationUs = Math.min(2_000_000, Math.max(10_000, nextUs - timestampUs));
        }
      }

      let videoFrame: VideoFrame;
      if (canUseDirectRgbaFrame) {
        try {
          videoFrame = new VideoFrame(f.rgba, {
            format: "RGBA",
            codedWidth: width,
            codedHeight: height,
            timestamp: timestampUs,
            duration: durationUs,
          });
        } catch {
          canUseDirectRgbaFrame = false;
          videoFrame = createFrameViaPadCanvas(f, timestampUs, durationUs);
        }
      } else {
        videoFrame = createFrameViaPadCanvas(f, timestampUs, durationUs);
      }

      try {
        // 事件驱动背压控制（基于 WebCodecs dequeue 事件），防止 GPU 编码队列积压
        await waitForQueueCapacity(8);
        if (encodeError) throw encodeError;
        encoder.encode(videoFrame, { keyFrame: i === 0 || i % keyFrameInterval === 0 });
      } finally {
        videoFrame.close();
      }

      if (onProgress && (i === frames.length - 1 || i % 4 === 0)) {
        onProgress(i + 1, frames.length);
      }
    }

    await encoder.flush();
    if (encodeError) throw encodeError;
  } finally {
    encoder.removeEventListener("dequeue", wakeQueueWaiter);
    if (encoder.state !== "closed") {
      try {
        encoder.close();
      } catch {
        // ignore
      }
    }
  }

  muxer.finalize();
  return new Uint8Array(target.buffer);
}
