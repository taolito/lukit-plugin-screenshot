/// 高性能 RGBA 图像处理滤镜：像素马赛克、两遍可分离高斯近似模糊、顺时针 90° 旋转、水平翻转。

pub fn apply_mosaic_rgba(
    rgba: &mut [u8],
    img_w: usize,
    img_h: usize,
    rx: usize,
    ry: usize,
    rw: usize,
    rh: usize,
    block_size: usize,
) {
    if img_w == 0 || img_h == 0 || rw == 0 || rh == 0 {
        return;
    }
    let expected = img_w.saturating_mul(img_h).saturating_mul(4);
    if rgba.len() < expected {
        return;
    }
    let bs = block_size.clamp(2, 64);
    let x0 = rx.min(img_w);
    let y0 = ry.min(img_h);
    let x1 = rx.saturating_add(rw).min(img_w);
    let y1 = ry.saturating_add(rh).min(img_h);

    let mut by = y0;
    while by < y1 {
        let by_end = (by + bs).min(y1);
        let mut bx = x0;
        while bx < x1 {
            let bx_end = (bx + bs).min(x1);
            let mut sr: u64 = 0;
            let mut sg: u64 = 0;
            let mut sb: u64 = 0;
            let mut sa: u64 = 0;
            let mut count: u64 = 0;

            for y in by..by_end {
                let row = y * img_w * 4;
                for x in bx..bx_end {
                    let i = row + x * 4;
                    sr += rgba[i] as u64;
                    sg += rgba[i + 1] as u64;
                    sb += rgba[i + 2] as u64;
                    sa += rgba[i + 3] as u64;
                    count += 1;
                }
            }
            if count > 0 {
                let r = (sr / count) as u8;
                let g = (sg / count) as u8;
                let b = (sb / count) as u8;
                let a = (sa / count) as u8;
                for y in by..by_end {
                    let row = y * img_w * 4;
                    for x in bx..bx_end {
                        let i = row + x * 4;
                        rgba[i] = r;
                        rgba[i + 1] = g;
                        rgba[i + 2] = b;
                        rgba[i + 3] = a;
                    }
                }
            }
            bx = bx_end;
        }
        by = by_end;
    }
}

/// 三次迭代滑动均值（等效高斯模糊），复杂度 O(rw * rh) 与半径无关
pub fn apply_blur_rgba(
    rgba: &mut [u8],
    img_w: usize,
    img_h: usize,
    rx: usize,
    ry: usize,
    rw: usize,
    rh: usize,
    radius: usize,
) {
    if img_w == 0 || img_h == 0 || rw == 0 || rh == 0 {
        return;
    }
    let expected = img_w.saturating_mul(img_h).saturating_mul(4);
    if rgba.len() < expected {
        return;
    }
    let x0 = rx.min(img_w);
    let y0 = ry.min(img_h);
    let x1 = rx.saturating_add(rw).min(img_w);
    let y1 = ry.saturating_add(rh).min(img_h);
    let w = x1.saturating_sub(x0);
    let h = y1.saturating_sub(y0);
    if w == 0 || h == 0 {
        return;
    }
    let rad = radius.clamp(1, 32);

    let mut buf_a = vec![0u8; w * h * 4];
    let mut buf_b = vec![0u8; w * h * 4];
    for y in 0..h {
        let src_start = ((y0 + y) * img_w + x0) * 4;
        let dst_start = y * w * 4;
        buf_a[dst_start..dst_start + w * 4]
            .copy_from_slice(&rgba[src_start..src_start + w * 4]);
    }

    for _ in 0..2 {
        // Horizontal pass: buf_a -> buf_b
        for y in 0..h {
            let row = y * w * 4;
            let mut sr = 0i32;
            let mut sg = 0i32;
            let mut sb = 0i32;
            let mut sa = 0i32;
            let win = (rad * 2 + 1) as i32;
            for k in -(rad as isize)..=(rad as isize) {
                let cx = k.clamp(0, (w - 1) as isize) as usize;
                let idx = row + cx * 4;
                sr += buf_a[idx] as i32;
                sg += buf_a[idx + 1] as i32;
                sb += buf_a[idx + 2] as i32;
                sa += buf_a[idx + 3] as i32;
            }
            for x in 0..w {
                let dst = row + x * 4;
                buf_b[dst] = (sr / win) as u8;
                buf_b[dst + 1] = (sg / win) as u8;
                buf_b[dst + 2] = (sb / win) as u8;
                buf_b[dst + 3] = (sa / win) as u8;

                let left = (x as isize - rad as isize).clamp(0, (w - 1) as isize) as usize;
                let right = (x as isize + rad as isize + 1).clamp(0, (w - 1) as isize) as usize;
                let li = row + left * 4;
                let ri = row + right * 4;
                sr += buf_a[ri] as i32 - buf_a[li] as i32;
                sg += buf_a[ri + 1] as i32 - buf_a[li + 1] as i32;
                sb += buf_a[ri + 2] as i32 - buf_a[li + 2] as i32;
                sa += buf_a[ri + 3] as i32 - buf_a[li + 3] as i32;
            }
        }
        // Vertical pass: buf_b -> buf_a
        for x in 0..w {
            let mut sr = 0i32;
            let mut sg = 0i32;
            let mut sb = 0i32;
            let mut sa = 0i32;
            let win = (rad * 2 + 1) as i32;
            for k in -(rad as isize)..=(rad as isize) {
                let cy = k.clamp(0, (h - 1) as isize) as usize;
                let idx = (cy * w + x) * 4;
                sr += buf_b[idx] as i32;
                sg += buf_b[idx + 1] as i32;
                sb += buf_b[idx + 2] as i32;
                sa += buf_b[idx + 3] as i32;
            }
            for y in 0..h {
                let dst = (y * w + x) * 4;
                buf_a[dst] = (sr / win) as u8;
                buf_a[dst + 1] = (sg / win) as u8;
                buf_a[dst + 2] = (sb / win) as u8;
                buf_a[dst + 3] = (sa / win) as u8;

                let top = (y as isize - rad as isize).clamp(0, (h - 1) as isize) as usize;
                let bot = (y as isize + rad as isize + 1).clamp(0, (h - 1) as isize) as usize;
                let ti = (top * w + x) * 4;
                let bi = (bot * w + x) * 4;
                sr += buf_b[bi] as i32 - buf_b[ti] as i32;
                sg += buf_b[bi + 1] as i32 - buf_b[ti + 1] as i32;
                sb += buf_b[bi + 2] as i32 - buf_b[ti + 2] as i32;
                sa += buf_b[bi + 3] as i32 - buf_b[ti + 3] as i32;
            }
        }
    }

    for y in 0..h {
        let src_start = y * w * 4;
        let dst_start = ((y0 + y) * img_w + x0) * 4;
        rgba[dst_start..dst_start + w * 4]
            .copy_from_slice(&buf_a[src_start..src_start + w * 4]);
    }
}

/// 顺时针 90° 旋转 RGBA 图像，输出尺寸为 (img_h, img_w)
pub fn rotate_90_cw_rgba(src: &[u8], w: usize, h: usize, dst: &mut [u8]) {
    let expected = w.saturating_mul(h).saturating_mul(4);
    if src.len() < expected || dst.len() < expected {
        return;
    }
    for y in 0..h {
        for x in 0..w {
            let si = (y * w + x) * 4;
            let dx = h - 1 - y;
            let dy = x;
            let di = (dy * h + dx) * 4;
            dst[di..di + 4].copy_from_slice(&src[si..si + 4]);
        }
    }
}

/// 水平镜像翻转 RGBA 图像
pub fn flip_horizontal_rgba(rgba: &mut [u8], w: usize, h: usize) {
    let expected = w.saturating_mul(h).saturating_mul(4);
    if rgba.len() < expected {
        return;
    }
    for y in 0..h {
        let row = y * w * 4;
        for x in 0..(w / 2) {
            let l = row + x * 4;
            let r = row + (w - 1 - x) * 4;
            for c in 0..4 {
                rgba.swap(l + c, r + c);
            }
        }
    }
}
