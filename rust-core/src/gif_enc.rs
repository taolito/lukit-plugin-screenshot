/// 零依赖纯 Rust GIF89a 动画编码器（供区域录屏导出 GIF，支持 256 色 6x6x6 + 灰度调色板与标准可变宽 LZW 压缩）

const LZW_HASH_SIZE: usize = 8192;

pub struct GifEncoder {
    width: u16,
    height: u16,
    out: Vec<u8>,
    finished: bool,
    // 复用逐帧量化与 LZW 哈希表缓冲，避免 360 帧录屏产生数百 MB 瞬时堆分配
    indices_buf: Vec<u8>,
    lzw_keys: Vec<u32>,
    lzw_vals: Vec<u16>,
    sub_block: Vec<u8>,
}

impl GifEncoder {
    pub fn new(width: u16, height: u16) -> Self {
        let mut out = Vec::with_capacity(64 * 1024);
        // Header: GIF89a
        out.extend_from_slice(b"GIF89a");
        // Logical Screen Descriptor
        out.extend_from_slice(&width.to_le_bytes());
        out.extend_from_slice(&height.to_le_bytes());
        // Packed: Global Color Table Flag=1, Color Res=7, Sort=0, Size=7 (256 colors) -> 0xF7
        out.push(0xF7);
        out.push(0x00); // Background color index
        out.push(0x00); // Pixel aspect ratio

        // Global Color Table: 216 (6x6x6 RGB cube) + 40 grayscale ramp = 256 colors
        let levels = [0u8, 51, 102, 153, 204, 255];
        for &r in &levels {
            for &g in &levels {
                for &b in &levels {
                    out.push(r);
                    out.push(g);
                    out.push(b);
                }
            }
        }
        for i in 0..40u32 {
            let v = ((i * 255) / 39) as u8;
            out.push(v);
            out.push(v);
            out.push(v);
        }

        // Netscape 2.0 Application Extension (infinite loop)
        out.extend_from_slice(&[
            0x21, 0xFF, 0x0B, b'N', b'E', b'T', b'S', b'C', b'A', b'P', b'E', b'2', b'.', b'0',
            0x03, 0x01, 0x00, 0x00, 0x00,
        ]);

        let pixel_count = (width as usize).saturating_mul(height as usize);
        Self {
            width,
            height,
            out,
            finished: false,
            indices_buf: Vec::with_capacity(pixel_count),
            lzw_keys: vec![u32::MAX; LZW_HASH_SIZE],
            lzw_vals: vec![0u16; LZW_HASH_SIZE],
            sub_block: Vec::with_capacity(255),
        }
    }

    #[inline]
    fn rgb_to_index(r: u8, g: u8, b: u8) -> u8 {
        // 近灰度像素映射到 40 级灰度斜坡（索引 216..255），文字/UI 边缘更细腻
        let max_c = r.max(g).max(b);
        let min_c = r.min(g).min(b);
        if max_c - min_c <= 8 {
            let lum = ((r as u32 * 77 + g as u32 * 150 + b as u32 * 29) >> 8) as u32;
            return (216 + ((lum * 39 + 127) / 255)) as u8;
        }
        let ri = ((r as u32 * 5 + 127) / 255) as u8;
        let gi = ((g as u32 * 5 + 127) / 255) as u8;
        let bi = ((b as u32 * 5 + 127) / 255) as u8;
        ri * 36 + gi * 6 + bi
    }

    pub fn add_frame_rgba(&mut self, rgba: &[u8], delay_cs: u16) -> bool {
        if self.finished {
            return false;
        }
        let pixel_count = (self.width as usize) * (self.height as usize);
        if rgba.len() < pixel_count * 4 {
            return false;
        }

        // Graphic Control Extension
        self.out.extend_from_slice(&[0x21, 0xF9, 0x04, 0x04]);
        self.out.extend_from_slice(&delay_cs.max(2).to_le_bytes());
        self.out.push(0x00); // transparent index (unused)
        self.out.push(0x00); // block terminator

        // Image Descriptor
        self.out.push(0x2C);
        self.out.extend_from_slice(&0u16.to_le_bytes()); // left
        self.out.extend_from_slice(&0u16.to_le_bytes()); // top
        self.out.extend_from_slice(&self.width.to_le_bytes());
        self.out.extend_from_slice(&self.height.to_le_bytes());
        self.out.push(0x00); // no local color table

        // Quantize RGBA -> indexed pixels into reusable buffer
        self.indices_buf.clear();
        for px in rgba[..pixel_count * 4].chunks_exact(4) {
            self.indices_buf.push(Self::rgb_to_index(px[0], px[1], px[2]));
        }

        // LZW Minimum Code Size = 8
        self.out.push(8);
        lzw_encode_gif(
            &self.indices_buf,
            &mut self.lzw_keys,
            &mut self.lzw_vals,
            &mut self.sub_block,
            &mut self.out,
        );
        self.out.push(0x00); // sub-block terminator
        true
    }

    pub fn finish(&mut self) -> &[u8] {
        if !self.finished {
            self.out.push(0x3B); // GIF Trailer
            self.finished = true;
        }
        &self.out
    }

    /// 零拷贝移出已编码 GIF 字节，避免 finish 阶段复制整份数 MB 动画缓冲
    pub fn into_bytes(mut self) -> Vec<u8> {
        if !self.finished {
            self.out.push(0x3B);
            self.finished = true;
        }
        self.out
    }
}

/// 标准 GIF LZW 编码器（最小码宽 8，最大码宽 12，支持满表自动 CLEAR）
fn lzw_encode_gif(
    indices: &[u8],
    keys: &mut [u32],
    vals: &mut [u16],
    sub_block: &mut Vec<u8>,
    out: &mut Vec<u8>,
) {
    const MIN_CODE_SIZE: u8 = 8;
    const CLEAR_CODE: u16 = 256;
    const EOI_CODE: u16 = 257;
    const MAX_TABLE: usize = 4096;

    keys.fill(u32::MAX);
    sub_block.clear();

    let mut bit_buf: u32 = 0;
    let mut bit_count: u8 = 0;

    let mut flush_bits = |code: u16, code_size: u8, sub: &mut Vec<u8>, dst: &mut Vec<u8>| {
        bit_buf |= (code as u32) << bit_count;
        bit_count += code_size;
        while bit_count >= 8 {
            sub.push((bit_buf & 0xFF) as u8);
            bit_buf >>= 8;
            bit_count -= 8;
            if sub.len() == 255 {
                dst.push(255);
                dst.extend_from_slice(sub);
                sub.clear();
            }
        }
    };

    let mut next_code: u16 = 258;
    let mut code_size: u8 = MIN_CODE_SIZE + 1;
    flush_bits(CLEAR_CODE, code_size, sub_block, out);

    if indices.is_empty() {
        flush_bits(EOI_CODE, code_size, sub_block, out);
    } else {
        let mut prefix: u16 = indices[0] as u16;
        for &k in &indices[1..] {
            let key = ((prefix as u32) << 8) | (k as u32);
            let mut slot = ((key.wrapping_mul(2654435761)) >> 19) as usize & (LZW_HASH_SIZE - 1);
            let mut found = None;
            loop {
                let cur = keys[slot];
                if cur == u32::MAX {
                    break;
                }
                if cur == key {
                    found = Some(vals[slot]);
                    break;
                }
                slot = (slot + 1) & (LZW_HASH_SIZE - 1);
            }

            if let Some(code) = found {
                prefix = code;
            } else {
                flush_bits(prefix, code_size, sub_block, out);
                if (next_code as usize) < MAX_TABLE {
                    keys[slot] = key;
                    vals[slot] = next_code;
                    if next_code == (1u16 << code_size) && code_size < 12 {
                        code_size += 1;
                    }
                    next_code += 1;
                } else {
                    flush_bits(CLEAR_CODE, code_size, sub_block, out);
                    keys.fill(u32::MAX);
                    next_code = 258;
                    code_size = MIN_CODE_SIZE + 1;
                }
                prefix = k as u16;
            }
        }
        flush_bits(prefix, code_size, sub_block, out);
        flush_bits(EOI_CODE, code_size, sub_block, out);
    }

    if bit_count > 0 {
        sub_block.push((bit_buf & 0xFF) as u8);
    }
    if !sub_block.is_empty() {
        out.push(sub_block.len() as u8);
        out.extend_from_slice(sub_block);
    }
}
