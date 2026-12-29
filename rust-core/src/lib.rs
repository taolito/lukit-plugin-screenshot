pub mod filters;
pub mod gif_enc;
pub mod region;
pub mod stitch;

use std::alloc::{alloc, dealloc, Layout};
use std::slice;
use std::sync::Mutex;

use gif_enc::GifEncoder;
use region::RegionDetector;

static GIF_STATE: Mutex<Option<GifEncoder>> = Mutex::new(None);
static GIF_OUTPUT: Mutex<Vec<u8>> = Mutex::new(Vec::new());
static REGION_DETECTOR: Mutex<Option<RegionDetector>> = Mutex::new(None);

/// 为 JS/WASM 互操作分配线性内存缓冲区
#[no_mangle]
pub extern "C" fn wasm_alloc(size: usize) -> *mut u8 {
    if size == 0 {
        return std::ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(size, 4) else {
        return std::ptr::null_mut();
    };
    unsafe { alloc(layout) }
}

/// 释放线性内存缓冲区
#[no_mangle]
pub extern "C" fn wasm_dealloc(ptr: *mut u8, size: usize) {
    if ptr.is_null() || size == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(size, 4) {
        unsafe { dealloc(ptr, layout) };
    }
}

/// 初始化视觉区域识别引擎（截屏打开时调用 1 次，内部建立 2x 下采样边缘梯度图）
#[no_mangle]
pub extern "C" fn region_init(rgba_ptr: *const u8, width: u32, height: u32) -> i32 {
    if rgba_ptr.is_null() || width < 8 || height < 8 {
        return 0;
    }
    let len = (width as usize).saturating_mul(height as usize).saturating_mul(4);
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, len) };
    let det = RegionDetector::new(rgba, width as usize, height as usize);
    if let Ok(mut guard) = REGION_DETECTOR.lock() {
        *guard = Some(det);
        return 1;
    }
    0
}

/// 探测指定物理坐标下的嵌套视觉区域（最多返回 max_rects 个，按面积升序写入 out_ptr：[x,y,w,h,score]）
#[no_mangle]
pub extern "C" fn region_detect_at(
    px: u32,
    py: u32,
    bound_x: u32,
    bound_y: u32,
    bound_w: u32,
    bound_h: u32,
    out_ptr: *mut u32,
    max_rects: u32,
) -> u32 {
    if out_ptr.is_null() || max_rects == 0 {
        return 0;
    }
    let Ok(mut guard) = REGION_DETECTOR.lock() else {
        return 0;
    };
    let Some(det) = guard.as_mut() else {
        return 0;
    };
    let rects = det.detect_at(px, py, bound_x, bound_y, bound_w, bound_h);
    let count = rects.len().min(max_rects as usize);
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, count * 5) };
    for (i, r) in rects.iter().take(count).enumerate() {
        out[i * 5] = r.x;
        out[i * 5 + 1] = r.y;
        out[i * 5 + 2] = r.w;
        out[i * 5 + 3] = r.h;
        out[i * 5 + 4] = r.score;
    }
    count as u32
}

/// 释放视觉区域识别缓存
#[no_mangle]
pub extern "C" fn region_free() {
    if let Ok(mut guard) = REGION_DETECTOR.lock() {
        *guard = None;
    }
}

/// 像素马赛克滤镜（原地修改 RGBA 缓冲区）
#[no_mangle]
pub extern "C" fn apply_mosaic(
    ptr: *mut u8,
    img_w: u32,
    img_h: u32,
    rx: u32,
    ry: u32,
    rw: u32,
    rh: u32,
    block_size: u32,
) {
    if ptr.is_null() {
        return;
    }
    let len = (img_w as usize).saturating_mul(img_h as usize).saturating_mul(4);
    let buf = unsafe { slice::from_raw_parts_mut(ptr, len) };
    filters::apply_mosaic_rgba(
        buf,
        img_w as usize,
        img_h as usize,
        rx as usize,
        ry as usize,
        rw as usize,
        rh as usize,
        block_size as usize,
    );
}

/// 高斯近似模糊滤镜（原地修改 RGBA 缓冲区）
#[no_mangle]
pub extern "C" fn apply_blur(
    ptr: *mut u8,
    img_w: u32,
    img_h: u32,
    rx: u32,
    ry: u32,
    rw: u32,
    rh: u32,
    radius: u32,
) {
    if ptr.is_null() {
        return;
    }
    let len = (img_w as usize).saturating_mul(img_h as usize).saturating_mul(4);
    let buf = unsafe { slice::from_raw_parts_mut(ptr, len) };
    filters::apply_blur_rgba(
        buf,
        img_w as usize,
        img_h as usize,
        rx as usize,
        ry as usize,
        rw as usize,
        rh as usize,
        radius as usize,
    );
}

/// 顺时针 90° 旋转 RGBA 图像
#[no_mangle]
pub extern "C" fn rotate_90_cw(src_ptr: *const u8, w: u32, h: u32, dst_ptr: *mut u8) {
    if src_ptr.is_null() || dst_ptr.is_null() {
        return;
    }
    let len = (w as usize).saturating_mul(h as usize).saturating_mul(4);
    let src = unsafe { slice::from_raw_parts(src_ptr, len) };
    let dst = unsafe { slice::from_raw_parts_mut(dst_ptr, len) };
    filters::rotate_90_cw_rgba(src, w as usize, h as usize, dst);
}

/// 水平镜像翻转 RGBA 图像
#[no_mangle]
pub extern "C" fn flip_horizontal(ptr: *mut u8, w: u32, h: u32) {
    if ptr.is_null() {
        return;
    }
    let len = (w as usize).saturating_mul(h as usize).saturating_mul(4);
    let buf = unsafe { slice::from_raw_parts_mut(ptr, len) };
    filters::flip_horizontal_rgba(buf, w as usize, h as usize);
}

/// 长截图两帧垂直重叠高度检测，返回像素重叠行数（未匹配返回 -1）
#[no_mangle]
pub extern "C" fn find_vertical_overlap(
    prev_ptr: *const u8,
    w: u32,
    prev_h: u32,
    next_ptr: *const u8,
    next_h: u32,
    min_overlap: u32,
    max_overlap: u32,
) -> i32 {
    if prev_ptr.is_null() || next_ptr.is_null() {
        return -1;
    }
    let prev_len = (w as usize).saturating_mul(prev_h as usize).saturating_mul(4);
    let next_len = (w as usize).saturating_mul(next_h as usize).saturating_mul(4);
    let prev = unsafe { slice::from_raw_parts(prev_ptr, prev_len) };
    let next = unsafe { slice::from_raw_parts(next_ptr, next_len) };
    stitch::find_vertical_overlap(
        prev,
        w as usize,
        prev_h as usize,
        next,
        next_h as usize,
        min_overlap as usize,
        max_overlap as usize,
    )
}

/// 长截图垂直羽化拼接，返回拼接后高度
#[no_mangle]
pub extern "C" fn stitch_vertical(
    top_ptr: *const u8,
    w: u32,
    top_h: u32,
    bot_ptr: *const u8,
    bot_h: u32,
    overlap: u32,
    out_ptr: *mut u8,
) -> u32 {
    if top_ptr.is_null() || bot_ptr.is_null() || out_ptr.is_null() {
        return 0;
    }
    let ov = (overlap as usize).min(top_h as usize).min(bot_h as usize);
    let out_h = (top_h as usize) + (bot_h as usize) - ov;
    let top = unsafe { slice::from_raw_parts(top_ptr, (w as usize) * (top_h as usize) * 4) };
    let bot = unsafe { slice::from_raw_parts(bot_ptr, (w as usize) * (bot_h as usize) * 4) };
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, (w as usize) * out_h * 4) };
    stitch::stitch_vertical_rgba(top, w as usize, top_h as usize, bot, bot_h as usize, ov, out) as u32
}


/// 长截图两帧水平重叠宽度检测，返回像素重叠列数（未匹配返回 -1）
#[no_mangle]
pub extern "C" fn find_horizontal_overlap(
    prev_ptr: *const u8,
    prev_w: u32,
    h: u32,
    next_ptr: *const u8,
    next_w: u32,
    min_overlap: u32,
    max_overlap: u32,
) -> i32 {
    if prev_ptr.is_null() || next_ptr.is_null() {
        return -1;
    }
    let prev_len = (prev_w as usize).saturating_mul(h as usize).saturating_mul(4);
    let next_len = (next_w as usize).saturating_mul(h as usize).saturating_mul(4);
    let prev = unsafe { slice::from_raw_parts(prev_ptr, prev_len) };
    let next = unsafe { slice::from_raw_parts(next_ptr, next_len) };
    stitch::find_horizontal_overlap(
        prev,
        prev_w as usize,
        h as usize,
        next,
        next_w as usize,
        min_overlap as usize,
        max_overlap as usize,
    )
}

/// 长截图水平羽化拼接，返回拼接后宽度
/// 长截图两帧双向垂直重叠检测（0=静止，>0=向下滚，<-1=向上滚，-1=无匹配）
#[no_mangle]
pub extern "C" fn find_vertical_overlap_bidirectional(
    prev_ptr: *const u8,
    w: u32,
    prev_h: u32,
    next_ptr: *const u8,
    next_h: u32,
    min_overlap: u32,
    max_overlap: u32,
    dir_mode: u32,
) -> i32 {
    if prev_ptr.is_null() || next_ptr.is_null() {
        return -1;
    }
    let prev_len = (w as usize).saturating_mul(prev_h as usize).saturating_mul(4);
    let next_len = (w as usize).saturating_mul(next_h as usize).saturating_mul(4);
    let prev = unsafe { slice::from_raw_parts(prev_ptr, prev_len) };
    let next = unsafe { slice::from_raw_parts(next_ptr, next_len) };
    stitch::find_vertical_overlap_bidirectional(
        prev,
        w as usize,
        prev_h as usize,
        next,
        next_h as usize,
        min_overlap as usize,
        max_overlap as usize,
        dir_mode,
    )
}

/// 长截图两帧双向水平重叠检测（0=静止，>0=向右滚，<-1=向左滚，-1=无匹配）
#[no_mangle]
pub extern "C" fn find_horizontal_overlap_bidirectional(
    prev_ptr: *const u8,
    prev_w: u32,
    h: u32,
    next_ptr: *const u8,
    next_w: u32,
    min_overlap: u32,
    max_overlap: u32,
    dir_mode: u32,
) -> i32 {
    if prev_ptr.is_null() || next_ptr.is_null() {
        return -1;
    }
    let prev_len = (prev_w as usize).saturating_mul(h as usize).saturating_mul(4);
    let next_len = (next_w as usize).saturating_mul(h as usize).saturating_mul(4);
    let prev = unsafe { slice::from_raw_parts(prev_ptr, prev_len) };
    let next = unsafe { slice::from_raw_parts(next_ptr, next_len) };
    stitch::find_horizontal_overlap_bidirectional(
        prev,
        prev_w as usize,
        h as usize,
        next,
        next_w as usize,
        min_overlap as usize,
        max_overlap as usize,
        dir_mode,
    )
}

#[no_mangle]
pub extern "C" fn stitch_horizontal(
    left_ptr: *const u8,
    left_w: u32,
    h: u32,
    right_ptr: *const u8,
    right_w: u32,
    overlap: u32,
    out_ptr: *mut u8,
) -> u32 {
    if left_ptr.is_null() || right_ptr.is_null() || out_ptr.is_null() {
        return 0;
    }
    let ov = (overlap as usize).min(left_w as usize).min(right_w as usize);
    let out_w = (left_w as usize) + (right_w as usize) - ov;
    let left = unsafe { slice::from_raw_parts(left_ptr, (left_w as usize) * (h as usize) * 4) };
    let right = unsafe { slice::from_raw_parts(right_ptr, (right_w as usize) * (h as usize) * 4) };
    let out = unsafe { slice::from_raw_parts_mut(out_ptr, out_w * (h as usize) * 4) };
    stitch::stitch_horizontal_rgba(left, left_w as usize, h as usize, right, right_w as usize, ov, out) as u32
}

/// 初始化 GIF89a 动画编码会话
#[no_mangle]
pub extern "C" fn gif_begin(width: u32, height: u32) -> i32 {
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return 0;
    }
    if let Ok(mut guard) = GIF_STATE.lock() {
        *guard = Some(GifEncoder::new(width as u16, height as u16));
    }
    if let Ok(mut out) = GIF_OUTPUT.lock() {
        out.clear();
    }
    1
}

/// 追加一帧 RGBA 像素至当前 GIF89a 编码会话
#[no_mangle]
pub extern "C" fn gif_add_frame(rgba_ptr: *const u8, byte_len: usize, delay_cs: u32) -> i32 {
    if rgba_ptr.is_null() || byte_len == 0 {
        return 0;
    }
    let rgba = unsafe { slice::from_raw_parts(rgba_ptr, byte_len) };
    if let Ok(mut guard) = GIF_STATE.lock() {
        if let Some(enc) = guard.as_mut() {
            return if enc.add_frame_rgba(rgba, delay_cs.clamp(2, 6000) as u16) {
                1
            } else {
                0
            };
        }
    }
    0
}

/// 结束 GIF89a 编码并返回总字节数（零拷贝移出编码缓冲）
#[no_mangle]
pub extern "C" fn gif_finish() -> usize {
    let bytes = {
        let Ok(mut guard) = GIF_STATE.lock() else {
            return 0;
        };
        let Some(enc) = guard.take() else {
            return 0;
        };
        enc.into_bytes()
    };
    let len = bytes.len();
    if let Ok(mut out) = GIF_OUTPUT.lock() {
        *out = bytes;
    }
    len
}

/// 获取已编码 GIF89a 数据指针
#[no_mangle]
pub extern "C" fn gif_output_ptr() -> *const u8 {
    if let Ok(out) = GIF_OUTPUT.lock() {
        out.as_ptr()
    } else {
        std::ptr::null()
    }
}

/// 拷贝完 GIF89a 输出后主动释放 WASM 侧结果缓冲，避免数 MB 数据长期滞留
#[no_mangle]
pub extern "C" fn gif_clear_output() {
    if let Ok(mut out) = GIF_OUTPUT.lock() {
        out.clear();
        out.shrink_to_fit();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_mosaic_and_blur() {
        let mut img = vec![0u8; 8 * 8 * 4];
        for i in 0..64 {
            img[i * 4] = (i * 3) as u8;
            img[i * 4 + 1] = 100;
            img[i * 4 + 2] = 200;
            img[i * 4 + 3] = 255;
        }
        filters::apply_mosaic_rgba(&mut img, 8, 8, 0, 0, 8, 8, 4);
        assert_eq!(img[0], img[4]);
        filters::apply_blur_rgba(&mut img, 8, 8, 0, 0, 8, 8, 2);
        assert_eq!(img[3], 255);
    }

    #[test]
    fn test_vertical_stitch() {
        let w = 40;
        let full_h = 60;
        let mut full = vec![0u8; w * full_h * 4];
        for y in 0..full_h {
            for x in 0..w {
                let i = (y * w + x) * 4;
                full[i] = ((y * 7 + x * 3) % 256) as u8;
                full[i + 1] = ((y * 13 + x) % 256) as u8;
                full[i + 2] = ((y * 5 + x * 11) % 256) as u8;
                full[i + 3] = 255;
            }
        }
        let prev = &full[0..(40 * w * 4)];
        let next = &full[(20 * w * 4)..(60 * w * 4)];
        let ov = stitch::find_vertical_overlap(prev, w, 40, next, 40, 10, 35);
        assert_eq!(ov, 20);
        let mut out = vec![0u8; w * 60 * 4];
        let out_h = stitch::stitch_vertical_rgba(prev, w, 40, next, 40, ov as usize, &mut out);
        assert_eq!(out_h, 60);
    }

    #[test]
    fn test_gif_encoder() {
        let mut enc = GifEncoder::new(16, 16);
        let frame1 = vec![255u8; 16 * 16 * 4];
        let mut frame2 = vec![0u8; 16 * 16 * 4];
        for px in frame2.chunks_exact_mut(4) {
            px[0] = 30;
            px[1] = 144;
            px[2] = 255;
            px[3] = 255;
        }
        assert!(enc.add_frame_rgba(&frame1, 10));
        assert!(enc.add_frame_rgba(&frame2, 10));
        let bytes = enc.finish();
        assert_eq!(&bytes[0..6], b"GIF89a");
        assert_eq!(*bytes.last().unwrap(), 0x3B);
        assert!(bytes.len() > 800);
    }

    #[test]
    fn test_visual_region_nested_card_and_button() {
        // Synthetic 1600x900 desktop with a card (200..800, 150..650) containing a blue button (300..460, 400..460)
        let w = 1600usize;
        let h = 900usize;
        let mut rgba = vec![0u8; w * h * 4];
        let fill = |buf: &mut [u8], x0: usize, y0: usize, x1: usize, y1: usize, r: u8, g: u8, b: u8| {
            for y in y0..y1 {
                for x in x0..x1 {
                    let i = (y * w + x) * 4;
                    buf[i] = r;
                    buf[i + 1] = g;
                    buf[i + 2] = b;
                    buf[i + 3] = 255;
                }
            }
        };
        fill(&mut rgba, 0, 0, w, h, 24, 26, 32); // dark background
        fill(&mut rgba, 200, 150, 800, 650, 245, 247, 250); // white card
        fill(&mut rgba, 300, 400, 460, 460, 15, 108, 189); // blue button inside card

        let mut det = RegionDetector::new(&rgba, w, h);
        // Hover over button -> should detect button AND parent card!
        let rects = det.detect_at(360, 430, 0, 0, w as u32, h as u32);
        assert!(rects.len() >= 2, "Expected both button and parent card, got {:?}", rects);
        let btn = rects[0];
        assert!((btn.x as i32 - 300).abs() <= 6 && (btn.w as i32 - 160).abs() <= 10, "btn={:?}", btn);
        assert!((btn.y as i32 - 400).abs() <= 6 && (btn.h as i32 - 60).abs() <= 10, "btn={:?}", btn);

        let card = rects.iter().find(|r| (r.w as i32 - 600).abs() <= 12 && (r.h as i32 - 500).abs() <= 12);
        assert!(card.is_some(), "Expected parent card 600x500 in {:?}", rects);
    }

    #[test]
    fn test_visual_region_text_line_and_paragraph() {
        // Synthetic 1600x900 page with a 3-line borderless text paragraph at x=120..520, y=200..296
        let w = 1600usize;
        let h = 900usize;
        let mut rgba = vec![255u8; w * h * 4]; // pure white page
        // Draw 3 realistic lines of dark text glyphs (16px tall, 12px line gap, word gaps of 10px)
        let lines_y = [200usize, 232usize, 264usize];
        for &ly in &lines_y {
            let mut x = 120usize;
            while x < 500 {
                // glyph block 10x16 with internal stroke pattern
                for dy in 0..16 {
                    for dx in 0..10 {
                        if dx < 2 || dx >= 8 || dy < 2 || dy >= 14 || (dy == 8 && dx < 8) {
                            let i = ((ly + dy) * w + (x + dx)) * 4;
                            rgba[i] = 28;
                            rgba[i + 1] = 32;
                            rgba[i + 2] = 40;
                            rgba[i + 3] = 255;
                        }
                    }
                }
                x += if (x / 14) % 5 == 4 { 20 } else { 14 };
            }
        }
        let mut det = RegionDetector::new(&rgba, w, h);
        // Hover over middle line of text
        let rects = det.detect_at(260, 240, 0, 0, w as u32, h as u32);
        let has_line = rects.iter().any(|r| (r.score >> 16) == region::KIND_TEXT_LINE && r.w >= 340 && r.h <= 48);
        let has_block = rects.iter().any(|r| (r.score >> 16) == region::KIND_TEXT_BLOCK && r.w >= 340 && r.h >= 70);
        assert!(has_line, "Expected text line detection, got {:?}", rects);
        assert!(has_block, "Expected text paragraph block detection, got {:?}", rects);
    }

    #[test]
    fn test_horizontal_stitch() {
        let full_w = 60usize;
        let h = 40usize;
        let mut full = vec![0u8; full_w * h * 4];
        for y in 0..h {
            for x in 0..full_w {
                let i = (y * full_w + x) * 4;
                full[i] = ((x * 7 + y * 3) % 256) as u8;
                full[i + 1] = ((x * 13 + y) % 256) as u8;
                full[i + 2] = ((x * 5 + y * 11) % 256) as u8;
                full[i + 3] = 255;
            }
        }
        let crop = |x0: usize, cw: usize| -> Vec<u8> {
            let mut buf = vec![0u8; cw * h * 4];
            for y in 0..h {
                let src = (y * full_w + x0) * 4;
                let dst = y * cw * 4;
                buf[dst..dst + cw * 4].copy_from_slice(&full[src..src + cw * 4]);
            }
            buf
        };
        let prev = crop(0, 40);
        let next = crop(20, 40);
        let ov = stitch::find_horizontal_overlap(&prev, 40, h, &next, 40, 10, 35);
        assert_eq!(ov, 20);
        let mut out = vec![0u8; 60 * h * 4];
        let out_w = stitch::stitch_horizontal_rgba(&prev, 40, h, &next, 40, ov as usize, &mut out);
        assert_eq!(out_w, 60);
    }

    #[test]
    fn test_stitch_overlap_bidirectional_dark_mode() {
        let w = 240usize;
        let total_h = 360usize;
        let view_h = 200usize;
        let mut full = vec![18u8; w * total_h * 4];
        for px in full.chunks_exact_mut(4) {
            px[0] = 18;
            px[1] = 19;
            px[2] = 22;
            px[3] = 255;
        }
        for line in 0..18 {
            let y0 = 12 + line * 19;
            let seed = (line * 37 + 13) % 80;
            for dy in 0..8 {
                let y = y0 + dy;
                if y >= total_h { continue; }
                for x in (30 + seed % 25)..(190 - (line * 7) % 40) {
                    if ((x * 3 + dy * 5 + line * 11) % 17) < 6 {
                        let i = (y * w + x) * 4;
                        full[i] = 220;
                        full[i + 1] = 225;
                        full[i + 2] = 235;
                    }
                }
            }
        }

        let f_top = &full[0..w * view_h * 4];
        let f_bot = &full[w * 80 * 4..w * (80 + view_h) * 4];
        assert_eq!(
            stitch::find_vertical_overlap_bidirectional(f_top, w, view_h, f_bot, view_h, 24, view_h - 10, 0),
            120
        );
        assert_eq!(
            stitch::find_vertical_overlap_bidirectional(f_bot, w, view_h, f_top, view_h, 24, view_h - 10, 0),
            -121
        );
        assert_eq!(
            stitch::find_vertical_overlap_bidirectional(f_top, w, view_h, f_top, view_h, 24, view_h - 10, 0),
            0
        );

        let mut out = vec![0u8; w * 280 * 4];
        let out_h = stitch::stitch_vertical_rgba(f_top, w, view_h, f_bot, view_h, 120, &mut out);
        assert_eq!(out_h, 280);
        assert_eq!(&out[..], &full[..w * 280 * 4]);
    }

    #[test]
    fn test_stitch_with_fixed_cursor_and_sticky_header() {
        let w = 240usize;
        let total_h = 360usize;
        let view_h = 200usize;
        let mut full = vec![18u8; w * total_h * 4];
        for px in full.chunks_exact_mut(4) {
            px[0] = 18;
            px[1] = 19;
            px[2] = 22;
            px[3] = 255;
        }
        for line in 0..18 {
            let y0 = 12 + line * 19;
            let seed = (line * 37 + 13) % 80;
            for dy in 0..8 {
                let y = y0 + dy;
                if y >= total_h { continue; }
                for x in (30 + seed % 25)..(190 - (line * 7) % 40) {
                    if ((x * 3 + dy * 5 + line * 11) % 17) < 6 {
                        let i = (y * w + x) * 4;
                        full[i] = 220;
                        full[i + 1] = 225;
                        full[i + 2] = 235;
                    }
                }
            }
        }
        let mut f1 = full[w * 80 * 4..w * (80 + view_h) * 4].to_vec();
        let mut f2 = full[0..w * view_h * 4].to_vec();
        // Stamp a fixed sticky header (top 18px) + fixed bright mouse cursor block (16x16 at y=95..111) into BOTH frames
        for frame in [&mut f1, &mut f2] {
            for y in 0..18 {
                for x in 0..w {
                    let i = (y * w + x) * 4;
                    frame[i] = 45; frame[i + 1] = 52; frame[i + 2] = 68;
                }
            }
            for y in 95..111 {
                for x in 110..126 {
                    let i = (y * w + x) * 4;
                    frame[i] = 255; frame[i + 1] = 255; frame[i + 2] = 255;
                }
            }
        }
        // Scroll UP by 80px => overlap = 120 => encoded -(120+1) = -121
        let res = stitch::find_vertical_overlap_bidirectional(&f1, w, view_h, &f2, view_h, 24, view_h - 10, 0);
        assert_eq!(res, -121, "Should still match upward overlap 120 despite fixed cursor + sticky header, got {}", res);
    }

    #[test]
    fn test_visual_region_icon_and_text_separated() {
        let w = 1600usize;
        let h = 900usize;
        let mut rgba = vec![0u8; w * h * 4];
        for px in rgba.chunks_exact_mut(4) {
            px[0] = 22; px[1] = 24; px[2] = 29; px[3] = 255; // #16181d dark bg
        }
        // Draw 20x20 blue icon at x=200..220, y=300..320
        for y in 300..320 {
            for x in 200..220 {
                let dx = x as i32 - 210;
                let dy = y as i32 - 310;
                if dx * dx + dy * dy <= 95 {
                    let i = (y * w + x) * 4;
                    rgba[i] = 56; rgba[i + 1] = 152; rgba[i + 2] = 255; rgba[i + 3] = 255;
                }
            }
        }
        // 10px gap (x=220..230), then 6 CJK-like text glyphs at x=230..350, y=302..318
        let mut gx = 230usize;
        for _ in 0..7 {
            for dy in 0..16 {
                for dx in 0..14 {
                    if dx < 2 || dx >= 12 || dy < 2 || dy >= 14 || dy == 8 {
                        let i = ((302 + dy) * w + (gx + dx)) * 4;
                        rgba[i] = 226; rgba[i + 1] = 232; rgba[i + 2] = 240; rgba[i + 3] = 255;
                    }
                }
            }
            gx += 16; // 2px char gap
        }

        let mut det = RegionDetector::new(&rgba, w, h);
        // 1. Hover over the icon -> innermost box must be tight icon only (not merged with text)
        let icon_rects = det.detect_at(210, 310, 0, 0, w as u32, h as u32);
        assert!(!icon_rects.is_empty(), "Expected icon region, got empty");
        let first_icon = icon_rects[0];
        assert_eq!(first_icon.score >> 16, region::KIND_ICON, "Expected KIND_ICON, got {:?}", icon_rects);
        assert!(first_icon.w <= 36 && first_icon.h <= 36, "Icon box should be tight, got {:?}", first_icon);

        // 2. Hover over the text -> innermost box must be tight text only (excluding the icon at x=200)
        let text_rects = det.detect_at(280, 310, 0, 0, w as u32, h as u32);
        assert!(!text_rects.is_empty(), "Expected text region, got empty");
        let first_text = text_rects[0];
        assert_eq!(first_text.score >> 16, region::KIND_TEXT_LINE, "Expected KIND_TEXT_LINE, got {:?}", text_rects);
        assert!(first_text.x >= 220 && first_text.w >= 95 && first_text.w <= 135, "Text box should exclude icon, got {:?}", first_text);

        // 3. Combined row [Icon + Text] should still exist as a parent level
        let has_combined = text_rects.iter().any(|r| r.x <= 204 && r.w >= 140);
        assert!(has_combined, "Expected combined [icon+text] parent level in {:?}", text_rects);
    }

    #[test]
    fn test_visual_region_dark_mode_subtle_card() {
        let w = 1600usize;
        let h = 900usize;
        let mut rgba = vec![0u8; w * h * 4];
        for px in rgba.chunks_exact_mut(4) {
            px[0] = 20; px[1] = 22; px[2] = 26; px[3] = 255; // #14161a deep dark bg
        }
        // Subtle dark card #1c1f26 (delta RGB = +8, +9, +12 only!) at x=180..600, y=140..400
        for y in 140..400 {
            for x in 180..600 {
                let i = (y * w + x) * 4;
                rgba[i] = 28; rgba[i + 1] = 31; rgba[i + 2] = 38; rgba[i + 3] = 255;
            }
        }
        let mut det = RegionDetector::new(&rgba, w, h);
        let rects = det.detect_at(350, 250, 0, 0, w as u32, h as u32);
        let found = rects.iter().any(|r| {
            (r.x as i32 - 180).abs() <= 8
                && (r.y as i32 - 140).abs() <= 8
                && (r.w as i32 - 420).abs() <= 14
                && (r.h as i32 - 260).abs() <= 14
        });
        assert!(found, "Expected subtle dark-mode card 420x260 to be detected, got {:?}", rects);
    }

    #[test]
    fn test_visual_region_1px_dark_border_preserved() {
        // Same dark background inside and outside (#16181d), separated ONLY by a 1px subtle border (#262b36)
        let w = 1600usize;
        let h = 900usize;
        let mut rgba = vec![0u8; w * h * 4];
        for px in rgba.chunks_exact_mut(4) {
            px[0] = 22; px[1] = 24; px[2] = 29; px[3] = 255;
        }
        let (x0, y0, x1, y1) = (300usize, 200usize, 720usize, 460usize);
        for x in x0..=x1 {
            for &y in &[y0, y1] {
                let i = (y * w + x) * 4;
                rgba[i] = 38; rgba[i + 1] = 43; rgba[i + 2] = 54; rgba[i + 3] = 255;
            }
        }
        for y in y0..=y1 {
            for &x in &[x0, x1] {
                let i = (y * w + x) * 4;
                rgba[i] = 38; rgba[i + 1] = 43; rgba[i + 2] = 54; rgba[i + 3] = 255;
            }
        }

        let mut det = RegionDetector::new(&rgba, w, h);
        let rects = det.detect_at(500, 330, 0, 0, w as u32, h as u32);
        let found = rects.iter().any(|r| {
            (r.x as i32 - 300).abs() <= 8
                && (r.y as i32 - 200).abs() <= 8
                && (r.w as i32 - 420).abs() <= 14
                && (r.h as i32 - 260).abs() <= 14
        });
        assert!(found, "Expected 1px dark-mode border card 420x260 to be detected via 1x Max-Pooling, got {:?}", rects);
    }

    #[test]
    fn test_visual_region_hover_text_inside_card_finds_parent_card() {
        // Dark card containing 3 dense lines of text; hovering directly on text must still yield the outer card
        let w = 1600usize;
        let h = 900usize;
        let mut rgba = vec![0u8; w * h * 4];
        for px in rgba.chunks_exact_mut(4) {
            px[0] = 18; px[1] = 20; px[2] = 24; px[3] = 255;
        }
        for y in 160..420 {
            for x in 200..700 {
                let i = (y * w + x) * 4;
                rgba[i] = 30; rgba[i + 1] = 34; rgba[i + 2] = 42; rgba[i + 3] = 255;
            }
        }
        for &ly in &[210usize, 244usize, 278usize] {
            let mut gx = 240usize;
            while gx < 640 {
                for dy in 0..16 {
                    for dx in 0..10 {
                        if dx < 2 || dx >= 8 || dy < 2 || dy >= 14 || dy == 8 {
                            let i = ((ly + dy) * w + (gx + dx)) * 4;
                            rgba[i] = 220; rgba[i + 1] = 226; rgba[i + 2] = 236; rgba[i + 3] = 255;
                        }
                    }
                }
                gx += 14;
            }
        }
        let mut det = RegionDetector::new(&rgba, w, h);
        // Hover directly on the middle line of text inside the card
        let rects = det.detect_at(380, 252, 0, 0, w as u32, h as u32);
        let has_line = rects.iter().any(|r| (r.score >> 16) == region::KIND_TEXT_LINE && r.w >= 340 && r.h <= 42);
        let has_card = rects.iter().any(|r| (r.w as i32 - 500).abs() <= 14 && (r.h as i32 - 260).abs() <= 14);
        assert!(has_line, "Expected inner text line, got {:?}", rects);
        assert!(has_card, "Expected parent card 500x260 even when hovering inner text, got {:?}", rects);
    }

    #[test]
    fn test_visual_region_rounded_card() {
        // Dark-mode rounded card with border-radius = 18px
        let w = 1600usize;
        let h = 900usize;
        let mut rgba = vec![0u8; w * h * 4];
        for px in rgba.chunks_exact_mut(4) {
            px[0] = 19; px[1] = 20; px[2] = 24; px[3] = 255;
        }
        let (x0, y0, x1, y1, rad) = (320i32, 220i32, 680i32, 360i32, 18i32);
        for y in y0..y1 {
            for x in x0..x1 {
                let cx = if x < x0 + rad { x0 + rad } else if x > x1 - 1 - rad { x1 - 1 - rad } else { x };
                let cy = if y < y0 + rad { y0 + rad } else if y > y1 - 1 - rad { y1 - 1 - rad } else { y };
                let dx = x - cx;
                let dy = y - cy;
                if dx * dx + dy * dy <= rad * rad {
                    let i = (y as usize * w + x as usize) * 4;
                    rgba[i] = 32; rgba[i + 1] = 36; rgba[i + 2] = 46; rgba[i + 3] = 255;
                }
            }
        }
        let mut det = RegionDetector::new(&rgba, w, h);
        let rects = det.detect_at(500, 290, 0, 0, w as u32, h as u32);
        let found = rects.iter().any(|r| {
            (r.x as i32 - 320).abs() <= 10
                && (r.y as i32 - 220).abs() <= 10
                && (r.w as i32 - 360).abs() <= 16
                && (r.h as i32 - 140).abs() <= 16
        });
        assert!(found, "Expected rounded dark-mode card 360x140, got {:?}", rects);
    }

    #[test]
    fn test_visual_region_avatar_plus_two_text_lines() {
        // 36x36 avatar on left + 12px gap + 2 lines of text on right (Title + Subtitle)
        let w = 1600usize;
        let h = 900usize;
        let mut rgba = vec![0u8; w * h * 4];
        for px in rgba.chunks_exact_mut(4) {
            px[0] = 24; px[1] = 26; px[2] = 32; px[3] = 255;
        }
        // 36x36 circular avatar at x=200..236, y=300..336
        for y in 300..336 {
            for x in 200..236 {
                let dx = x as i32 - 218;
                let dy = y as i32 - 318;
                if dx * dx + dy * dy <= 18 * 18 {
                    let i = (y * w + x) * 4;
                    rgba[i] = 64; rgba[i + 1] = 160; rgba[i + 2] = 255; rgba[i + 3] = 255;
                }
            }
        }
        // Title line at x=250..390, y=302..316; Subtitle line at x=250..360, y=322..334
        for &(ly, lh, end_x) in &[(302usize, 14usize, 390usize), (322usize, 12usize, 360usize)] {
            let mut gx = 250usize;
            while gx < end_x {
                for dy in 0..lh {
                    for dx in 0..10 {
                        if dx < 2 || dx >= 8 || dy < 2 || dy >= lh - 2 || dy == lh / 2 {
                            let i = ((ly + dy) * w + (gx + dx)) * 4;
                            rgba[i] = 225; rgba[i + 1] = 230; rgba[i + 2] = 240; rgba[i + 3] = 255;
                        }
                    }
                }
                gx += 14;
            }
        }

        let mut det = RegionDetector::new(&rgba, w, h);
        // 1. Hover avatar -> strictly avatar (w <= 48, h <= 48)
        let av_rects = det.detect_at(218, 318, 0, 0, w as u32, h as u32);
        assert!(!av_rects.is_empty(), "Expected avatar rect");
        assert_eq!(av_rects[0].score >> 16, region::KIND_ICON, "Expected KIND_ICON for avatar, got {:?}", av_rects);
        assert!(av_rects[0].w <= 48 && av_rects[0].h <= 48, "Avatar should not merge with text lines: {:?}", av_rects[0]);

        // 2. Hover title line -> strictly title line (excluding avatar at x=200)
        let title_rects = det.detect_at(310, 308, 0, 0, w as u32, h as u32);
        assert!(!title_rects.is_empty(), "Expected title rect");
        assert_eq!(title_rects[0].score >> 16, region::KIND_TEXT_LINE, "Expected KIND_TEXT_LINE for title, got {:?}", title_rects);
        assert!(title_rects[0].x >= 242 && title_rects[0].h <= 26, "Title should exclude avatar & subtitle: {:?}", title_rects[0]);

        // 3. Text block should contain both title+subtitle while STILL excluding the left avatar!
        let block = title_rects.iter().find(|r| (r.score >> 16) == region::KIND_TEXT_BLOCK);
        assert!(block.is_some(), "Expected 2-line text block in {:?}", title_rects);
        assert!(block.unwrap().x >= 242, "Text block should exclude left avatar, got {:?}", block.unwrap());
    }
}
