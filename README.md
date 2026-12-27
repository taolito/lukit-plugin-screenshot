# 截图 (`lukit-plugin-screenshot`)

面向 **Lukit v0.2.19+** 的专业级截图与贴图插件，功能全面对标 PixPin。核心图像处理采用 **Rust + WebAssembly**（仅 32 KB，零外部依赖），结合 Lukit 零拷贝截屏帧通道与系统离线 OCR 引擎。

## 核心功能

- **智能选区与取色**：桌面窗口自动吸附 + UIA 控件级吸附；11×11 像素放大镜，支持 `HEX / RGB / HSL` 实时取色（`C` 复制色值、`Shift` 切换格式）、方向键 1px 精调。
- **全套标注与 Rust WASM 像素处理**：矩形、椭圆、箭头、直线、画笔、荧光笔、文字、序号徽章（①②③），以及 Rust WASM 加速的**像素马赛克**与**双通道高斯模糊**，支持完整撤销/重做。
- **多窗口置顶贴图（最多 16 个）**：无边框透明置顶悬浮、左键拖动、滚轮缩放（20%–500%）、`Ctrl+滚轮` 无损调透明度（15%–100%）、Rust WASM 90° 旋转与水平镜像、贴图内离线 OCR 划词复制、鼠标穿透模式与原生右键菜单。
- **离线 OCR 文字识别**：未标注选区直接走 `screen.cropFrame` 零拷贝裁剪 + 系统离线 OCR，支持一键复制全部文本。
- **滚动长截图**：支持自动发送滚轮（`mouse.sendWheel`）与手动滚动，由 Rust WASM 两阶段垂直重叠匹配与 4px 羽化算法实时去重拼接。
- **GIF89a 动图录屏**：支持 10/15 fps 选区录屏，纯 Rust WASM 256 色调色板量化与 LZW 编码，直接导出标准 `.gif`。
- **高效导出**：复制位图（`Enter`/`Ctrl+C`）、**免目录授权复制为文件**（`Ctrl+Shift+C`，调用 `clipboard.writeImageFile`，可直接粘贴至微信/IM/资源管理器）、快速保存（`Ctrl+Shift+S`）、另存为（`Ctrl+S`）。

## 依赖的 Lukit v0.2.19 宿主能力

- 修复多贴图窗口配额 Bug（声明 `window.overlay` 后上限提升至 16）
- 修复透明贴图窗 `setOpacity` 黑屏问题（采用根 CSS 透明与 `lukit:window-opacity` 事件）
- 新增 `screen.cropFrame`、`screen.getCursor` 与 `clipboard.writeImageFile`

## 本地构建

```bash
# 1. 编译 Rust WASM 内核
npm run build:wasm

# 2. 安装依赖并打包插件 zip
npm install
npm run pack
```
