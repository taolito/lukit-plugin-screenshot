//! Precomputed-Index Visual UI Region & Element Detector for Screenshot Smart-Snapping.
//!
//! Architecture (Stage 1 — PixPin-grade pure-visual engine in Rust WASM):
//! 1. **1x Full-Resolution Perceptual Edge Extraction + 2x2 Max-Pooling**:
//!    Computes Weber-Fechner dark-boosted directional gradients at full 1x resolution before
//!    max-pooling into the working grid, preserving 1px subtle dark-mode borders (e.g. +8..16 RGB)
//!    without average-downsampling dilution.
//! 2. **Global Precomputed Structural Index (`region_init`, runs once per capture)**:
//!    - Pass A: 8-connected Edge-Contour CCL extracts closed cards, rounded-corner cards
//!      (`border-radius` tolerant), buttons, inputs, dialogs, images, and badges—immune to
//!      internal text/icon ray occlusion.
//!    - Pass B: 4-connected Edge-Bounded Interior-Face CCL extracts docked panels, split panes,
//!      sidebars, headers, and table cells sharing borders with neighbors.
//!    - Stores deduplicated structural regions in a 64px Spatial Grid for O(1) cursor lookup.
//! 3. **Local 2D Connected-Component (CCL) & Bottom-Up Layout Clustering (`detect_at`, <0.8ms)**:
//!    - Extracts exact 2D foreground connected components inside the local ROI / enclosing card.
//!    - Separates `[Icon] Text`, `[Avatar] + [Multi-line Text]`, `[Text] [Trailing Icon]`,
//!      and `[Toolbar Icons]` bottom-up by 2D geometry, height ratio, color contrast, and gaps.
//!    - Complemented by dark-adaptive uniform-surface flood-fill for borderless flat surfaces.

pub const KIND_EDGE: u32 = 0;
pub const KIND_FLOOD: u32 = 1;
pub const KIND_TEXT_LINE: u32 = 2;
pub const KIND_TEXT_BLOCK: u32 = 3;
pub const KIND_ICON: u32 = 4;

const GRID_CELL_PX: usize = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DetectedRect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    /// Packed as `(kind << 16) | (score & 0xFFFF)`
    pub score: u32,
}

impl DetectedRect {
    #[inline]
    pub fn pack_score(kind: u32, score: u32) -> u32 {
        (kind << 16) | (score & 0xFFFF)
    }

    #[inline]
    pub fn raw_score(&self) -> u32 {
        self.score & 0xFFFF
    }
}

#[derive(Clone, Copy, Debug)]
struct FgComp {
    x0: usize,
    y0: usize,
    x1: usize,
    y1: usize,
    pixels: usize,
    sr: u64,
    sg: u64,
    sb: u64,
}

impl FgComp {
    #[inline]
    fn width(&self) -> usize {
        self.x1 - self.x0 + 1
    }

    #[inline]
    fn height(&self) -> usize {
        self.y1 - self.y0 + 1
    }

    #[inline]
    fn avg_rgb(&self) -> [u8; 3] {
        let n = self.pixels.max(1) as u64;
        [
            (self.sr / n) as u8,
            (self.sg / n) as u8,
            (self.sb / n) as u8,
        ]
    }

    #[inline]
    fn merge_from(&mut self, other: &FgComp) {
        self.x0 = self.x0.min(other.x0);
        self.y0 = self.y0.min(other.y0);
        self.x1 = self.x1.max(other.x1);
        self.y1 = self.y1.max(other.y1);
        self.pixels += other.pixels;
        self.sr += other.sr;
        self.sg += other.sg;
        self.sb += other.sb;
    }
}

pub struct RegionDetector {
    full_w: usize,
    full_h: usize,
    ds_w: usize,
    ds_h: usize,
    scale: usize,
    /// Downsampled RGB (3 bytes per pixel)
    rgb: Vec<u8>,
    /// Max-pooled horizontal edge strength (vertical gradient, detects top/bottom borders)
    edge_h: Vec<u8>,
    /// Max-pooled vertical edge strength (horizontal gradient, detects left/right borders)
    edge_v: Vec<u8>,
    /// Precomputed global structural regions (sorted by area ascending)
    precomputed: Vec<DetectedRect>,
    /// Coarse 64px spatial grid mapping cell -> indices into `precomputed`
    grid_w: usize,
    grid_h: usize,
    grid_cells: Vec<Vec<u16>>,
    /// Reusable BFS stamp buffer for zero-allocation queries
    visit_stamp: Vec<u32>,
    stamp_seq: u32,
    queue: Vec<u32>,
}

#[inline]
fn color_diff3(a: &[u8], b: &[u8]) -> u32 {
    let dr = (a[0] as i32 - b[0] as i32).unsigned_abs();
    let dg = (a[1] as i32 - b[1] as i32).unsigned_abs();
    let db = (a[2] as i32 - b[2] as i32).unsigned_abs();
    dr + dg + db
}

#[inline]
fn rgba_diff3(rgba: &[u8], i1: usize, i2: usize) -> u32 {
    let dr = (rgba[i1] as i32 - rgba[i2] as i32).unsigned_abs();
    let dg = (rgba[i1 + 1] as i32 - rgba[i2 + 1] as i32).unsigned_abs();
    let db = (rgba[i1 + 2] as i32 - rgba[i2 + 2] as i32).unsigned_abs();
    dr + dg + db
}

/// Perceptually weighted L1 RGB difference at full 1x resolution:
/// boosts subtle dark-mode UI deltas (sRGB gamma compresses dark luminance).
#[inline]
fn perceptual_rgba_diff3(rgba: &[u8], i1: usize, i2: usize) -> u32 {
    let d = rgba_diff3(rgba, i1, i2);
    if d == 0 {
        return 0;
    }
    let sum = rgba[i1] as u32
        + rgba[i1 + 1] as u32
        + rgba[i1 + 2] as u32
        + rgba[i2] as u32
        + rgba[i2 + 1] as u32
        + rgba[i2 + 2] as u32;
    if sum < 270 {
        // Deep dark mode (avg luma < 45): 2.2x perceptual boost
        (d * 22) / 10
    } else if sum < 510 {
        // Dark gray mode (avg luma < 85): 1.5x perceptual boost
        (d * 15) / 10
    } else {
        d
    }
}

#[inline]
fn rgb_luma(c: &[u8]) -> u32 {
    (c[0] as u32 + c[1] as u32 + c[2] as u32) / 3
}

impl RegionDetector {
    pub fn new(rgba: &[u8], full_w: usize, full_h: usize) -> Self {
        let scale = if full_w >= 1200 || full_h >= 800 { 2 } else { 1 };
        let ds_w = (full_w / scale).max(1);
        let ds_h = (full_h / scale).max(1);
        let n = ds_w * ds_h;

        let mut rgb = vec![0u8; n * 3];
        let mut edge_h = vec![0u8; n];
        let mut edge_v = vec![0u8; n];

        // 1. Build downsampled RGB + 1x full-resolution Max-Pooled perceptual directional edges
        if scale == 2 {
            for y in 0..ds_h {
                let sy0 = y * 2;
                let sy1 = (sy0 + 1).min(full_h - 1);
                let row0 = sy0 * full_w * 4;
                let row1 = sy1 * full_w * 4;
                let dst_row = y * ds_w;

                for x in 0..ds_w {
                    let sx0 = x * 2;
                    let sx1 = (sx0 + 1).min(full_w - 1);
                    let i00 = row0 + sx0 * 4;
                    let i10 = row0 + sx1 * 4;
                    let i01 = row1 + sx0 * 4;
                    let i11 = row1 + sx1 * 4;
                    let di = (dst_row + x) * 3;

                    rgb[di] = ((rgba[i00] as u16 + rgba[i10] as u16 + rgba[i01] as u16 + rgba[i11] as u16) >> 2) as u8;
                    rgb[di + 1] = ((rgba[i00 + 1] as u16 + rgba[i10 + 1] as u16 + rgba[i01 + 1] as u16 + rgba[i11 + 1] as u16) >> 2) as u8;
                    rgb[di + 2] = ((rgba[i00 + 2] as u16 + rgba[i10 + 2] as u16 + rgba[i01 + 2] as u16 + rgba[i11 + 2] as u16) >> 2) as u8;

                    // 1x adjacent step gradients inside & across the 2x2 block (preserves 1px borders!)
                    let mut mv = perceptual_rgba_diff3(rgba, i00, i10)
                        .max(perceptual_rgba_diff3(rgba, i01, i11));
                    if sx1 + 1 < full_w {
                        mv = mv
                            .max(perceptual_rgba_diff3(rgba, i10, i10 + 4))
                            .max(perceptual_rgba_diff3(rgba, i11, i11 + 4));
                    }

                    let mut mh = perceptual_rgba_diff3(rgba, i00, i01)
                        .max(perceptual_rgba_diff3(rgba, i10, i11));
                    if sy1 + 1 < full_h {
                        let next_row = (sy1 + 1) * full_w * 4;
                        mh = mh
                            .max(perceptual_rgba_diff3(rgba, i01, next_row + sx0 * 4))
                            .max(perceptual_rgba_diff3(rgba, i11, next_row + sx1 * 4));
                    }

                    let idx = dst_row + x;
                    edge_v[idx] = (mv / 3).min(255) as u8;
                    edge_h[idx] = (mh / 3).min(255) as u8;
                }
            }
        } else {
            for y in 0..ds_h {
                let row = y * full_w * 4;
                let dst_row = y * ds_w;
                for x in 0..ds_w {
                    let i = row + x * 4;
                    let di = (dst_row + x) * 3;
                    rgb[di] = rgba[i];
                    rgb[di + 1] = rgba[i + 1];
                    rgb[di + 2] = rgba[i + 2];

                    let mv = if x + 1 < full_w {
                        perceptual_rgba_diff3(rgba, i, i + 4)
                    } else {
                        0
                    };
                    let mh = if y + 1 < full_h {
                        perceptual_rgba_diff3(rgba, i, i + full_w * 4)
                    } else {
                        0
                    };
                    let idx = dst_row + x;
                    edge_v[idx] = (mv / 3).min(255) as u8;
                    edge_h[idx] = (mh / 3).min(255) as u8;
                }
            }
        }

        let grid_w = (full_w + GRID_CELL_PX - 1) / GRID_CELL_PX;
        let grid_h = (full_h + GRID_CELL_PX - 1) / GRID_CELL_PX;

        let mut det = Self {
            full_w,
            full_h,
            ds_w,
            ds_h,
            scale,
            rgb,
            edge_h,
            edge_v,
            precomputed: Vec::new(),
            grid_w,
            grid_h,
            grid_cells: vec![Vec::new(); grid_w * grid_h],
            visit_stamp: vec![0u32; n],
            stamp_seq: 1,
            queue: Vec::with_capacity(65536),
        };

        // 2. Precompute global structural region index once per screenshot
        det.build_precomputed_index();
        det
    }

    #[inline]
    fn px_rgb(&self, x: usize, y: usize) -> &[u8] {
        let i = (y * self.ds_w + x) * 3;
        &self.rgb[i..i + 3]
    }

    /// Adaptive binary edge test at downsampled pixel `idx`.
    #[inline]
    fn is_structural_edge(&self, idx: usize) -> bool {
        let mag = self.edge_v[idx].max(self.edge_h[idx]);
        if mag < 6 {
            return false;
        }
        let i3 = idx * 3;
        let luma = (self.rgb[i3] as u32 + self.rgb[i3 + 1] as u32 + self.rgb[i3 + 2] as u32) / 3;
        let thresh: u8 = if luma < 65 {
            7
        } else if luma < 120 {
            9
        } else {
            11
        };
        mag >= thresh
    }

    /// Check balanced edge support along a horizontal box edge with generous corner inset
    /// (handles both sharp 90-degree rects and large `border-radius` rounded cards/bubbles).
    fn h_edge_support_rounded(&self, y: usize, x0: usize, x1: usize, min_thresh: u8) -> u32 {
        if x1 <= x0 + 6 || y >= self.ds_h {
            return 0;
        }
        let w = x1 - x0 + 1;
        // Allow up to 22% corner inset on each side for rounded corners (capped at 14 ds-px)
        let inset = (w * 22 / 100).clamp(2, 14).min(w / 3);
        let sx = x0 + inset;
        let ex = x1.saturating_sub(inset);
        if ex <= sx + 1 {
            return 0;
        }
        let mid = (sx + ex) / 2;
        let mut h1 = 0u32;
        let mut h2 = 0u32;
        for x in sx..mid {
            let ok = self.edge_h[y * self.ds_w + x] >= min_thresh
                || (y > 0 && self.edge_h[(y - 1) * self.ds_w + x] >= min_thresh)
                || (y + 1 < self.ds_h && self.edge_h[(y + 1) * self.ds_w + x] >= min_thresh);
            if ok {
                h1 += 1;
            }
        }
        for x in mid..ex {
            let ok = self.edge_h[y * self.ds_w + x] >= min_thresh
                || (y > 0 && self.edge_h[(y - 1) * self.ds_w + x] >= min_thresh)
                || (y + 1 < self.ds_h && self.edge_h[(y + 1) * self.ds_w + x] >= min_thresh);
            if ok {
                h2 += 1;
            }
        }
        let r1 = (h1 * 100) / (mid - sx).max(1) as u32;
        let r2 = (h2 * 100) / (ex - mid).max(1) as u32;
        r1.min(r2)
    }

    /// Check balanced edge support along a vertical box edge with generous corner inset.
    fn v_edge_support_rounded(&self, x: usize, y0: usize, y1: usize, min_thresh: u8) -> u32 {
        if y1 <= y0 + 6 || x >= self.ds_w {
            return 0;
        }
        let h = y1 - y0 + 1;
        let inset = (h * 22 / 100).clamp(2, 14).min(h / 3);
        let sy = y0 + inset;
        let ey = y1.saturating_sub(inset);
        if ey <= sy + 1 {
            return 0;
        }
        let mid = (sy + ey) / 2;
        let mut h1 = 0u32;
        let mut h2 = 0u32;
        for y in sy..mid {
            let ok = self.edge_v[y * self.ds_w + x] >= min_thresh
                || (x > 0 && self.edge_v[y * self.ds_w + x - 1] >= min_thresh)
                || (x + 1 < self.ds_w && self.edge_v[y * self.ds_w + x + 1] >= min_thresh);
            if ok {
                h1 += 1;
            }
        }
        for y in mid..ey {
            let ok = self.edge_v[y * self.ds_w + x] >= min_thresh
                || (x > 0 && self.edge_v[y * self.ds_w + x - 1] >= min_thresh)
                || (x + 1 < self.ds_w && self.edge_v[y * self.ds_w + x + 1] >= min_thresh);
            if ok {
                h2 += 1;
            }
        }
        let r1 = (h1 * 100) / (mid - sy).max(1) as u32;
        let r2 = (h2 * 100) / (ey - mid).max(1) as u32;
        r1.min(r2)
    }

    /// Precompute global structural containers (Pass A: Edge-Contour CCL, Pass B: Interior-Face CCL)
    /// and populate the 64px spatial grid for O(1) hover queries.
    fn build_precomputed_index(&mut self) {
        let n = self.ds_w * self.ds_h;
        let mut edge_mask = vec![0u8; n];
        for idx in 0..n {
            if self.is_structural_edge(idx) {
                edge_mask[idx] = 1;
            }
        }

        let mut raw: Vec<DetectedRect> = Vec::with_capacity(256);
        let total_ds_area = n.max(1);

        // --- Pass A: 8-connected Edge-Contour CCL ---
        // Captures closed cards, rounded cards, dialogs, buttons, images, inputs—even with dense text inside!
        let mut visited = vec![0u8; n];
        self.queue.clear();

        for start in 0..n {
            if edge_mask[start] == 0 || visited[start] != 0 {
                continue;
            }
            visited[start] = 1;
            self.queue.clear();
            self.queue.push(start as u32);

            let mut min_x = start % self.ds_w;
            let mut max_x = min_x;
            let mut min_y = start / self.ds_w;
            let mut max_y = min_y;
            let mut count = 0usize;

            let mut head = 0usize;
            while head < self.queue.len() {
                let idx = self.queue[head] as usize;
                head += 1;
                count += 1;

                let x = idx % self.ds_w;
                let y = idx / self.ds_w;
                if x < min_x { min_x = x; }
                if x > max_x { max_x = x; }
                if y < min_y { min_y = y; }
                if y > max_y { max_y = y; }

                let y0 = y.saturating_sub(1);
                let y1 = (y + 1).min(self.ds_h - 1);
                let x0 = x.saturating_sub(1);
                let x1 = (x + 1).min(self.ds_w - 1);
                for ny in y0..=y1 {
                    let nrow = ny * self.ds_w;
                    for nx in x0..=x1 {
                        let nidx = nrow + nx;
                        if edge_mask[nidx] != 0 && visited[nidx] == 0 {
                            visited[nidx] = 1;
                            self.queue.push(nidx as u32);
                        }
                    }
                }
            }

            let bw = max_x - min_x + 1;
            let bh = max_y - min_y + 1;
            let box_area = bw * bh;
            // Require meaningful container dimensions (avoid tiny text strokes or full-screen frame)
            if bw < 10 || bh < 9 || count < 28 || box_area * 100 >= total_ds_area * 95 {
                continue;
            }

            // Validate rectangular/rounded-rect perimeter support
            let s_t = self.h_edge_support_rounded(min_y, min_x, max_x, 6);
            let s_b = self.h_edge_support_rounded(max_y, min_x, max_x, 6);
            let s_l = self.v_edge_support_rounded(min_x, min_y, max_y, 6);
            let s_r = self.v_edge_support_rounded(max_x, min_y, max_y, 6);
            let min_s = s_t.min(s_b).min(s_l).min(s_r);
            let avg_s = (s_t + s_b + s_l + s_r) / 4;

            if min_s >= 50 && avg_s >= 68 {
                let fx = (min_x * self.scale) as u32;
                let fy = (min_y * self.scale) as u32;
                let fw = ((bw * self.scale).min(self.full_w - fx as usize)) as u32;
                let fh = ((bh * self.scale).min(self.full_h - fy as usize)) as u32;
                if fw >= 16 && fh >= 16 {
                    let is_icon = fw <= 68 && fh <= 68 && fw * 10 <= fh * 17 && fh * 10 <= fw * 17;
                    let kind = if is_icon { KIND_ICON } else { KIND_EDGE };
                    raw.push(DetectedRect {
                        x: fx,
                        y: fy,
                        w: fw,
                        h: fh,
                        score: DetectedRect::pack_score(kind, 78 + avg_s / 6),
                    });
                }
            }
        }

        // --- Pass B: 4-connected Edge-Bounded Interior-Face CCL ---
        // Captures docked sidebars, split panes, headers, and adjacent cards sharing a 1px divider!
        visited.fill(0);
        for start in 0..n {
            if edge_mask[start] != 0 || visited[start] != 0 {
                continue;
            }
            visited[start] = 1;
            self.queue.clear();
            self.queue.push(start as u32);

            let mut min_x = start % self.ds_w;
            let mut max_x = min_x;
            let mut min_y = start / self.ds_w;
            let mut max_y = min_y;
            let mut count = 0usize;

            let mut head = 0usize;
            while head < self.queue.len() {
                let idx = self.queue[head] as usize;
                head += 1;
                count += 1;

                let x = idx % self.ds_w;
                let y = idx / self.ds_w;
                if x < min_x { min_x = x; }
                if x > max_x { max_x = x; }
                if y < min_y { min_y = y; }
                if y > max_y { max_y = y; }

                if x > 0 {
                    let nidx = idx - 1;
                    if edge_mask[nidx] == 0 && visited[nidx] == 0 {
                        visited[nidx] = 1;
                        self.queue.push(nidx as u32);
                    }
                }
                if x + 1 < self.ds_w {
                    let nidx = idx + 1;
                    if edge_mask[nidx] == 0 && visited[nidx] == 0 {
                        visited[nidx] = 1;
                        self.queue.push(nidx as u32);
                    }
                }
                if y > 0 {
                    let nidx = idx - self.ds_w;
                    if edge_mask[nidx] == 0 && visited[nidx] == 0 {
                        visited[nidx] = 1;
                        self.queue.push(nidx as u32);
                    }
                }
                if y + 1 < self.ds_h {
                    let nidx = idx + self.ds_w;
                    if edge_mask[nidx] == 0 && visited[nidx] == 0 {
                        visited[nidx] = 1;
                        self.queue.push(nidx as u32);
                    }
                }
            }

            let bw = max_x - min_x + 1;
            let bh = max_y - min_y + 1;
            let box_area = bw * bh;
            if bw < 10 || bh < 9 || box_area * 100 >= total_ds_area * 92 {
                continue;
            }
            // Must be reasonably rectangular/filled (allows text/icons punched out inside the face)
            let fill_ratio = (count * 100) / box_area.max(1);
            if fill_ratio < 38 {
                continue;
            }

            // Expand by 1 ds-px to snap tightly onto the surrounding 1px edge border
            let ex0 = min_x.saturating_sub(1);
            let ey0 = min_y.saturating_sub(1);
            let ex1 = (max_x + 1).min(self.ds_w - 1);
            let ey1 = (max_y + 1).min(self.ds_h - 1);

            let s_t = if ey0 == 0 { 80 } else { self.h_edge_support_rounded(ey0, ex0, ex1, 6) };
            let s_b = if ey1 + 1 >= self.ds_h { 80 } else { self.h_edge_support_rounded(ey1, ex0, ex1, 6) };
            let s_l = if ex0 == 0 { 80 } else { self.v_edge_support_rounded(ex0, ey0, ey1, 6) };
            let s_r = if ex1 + 1 >= self.ds_w { 80 } else { self.v_edge_support_rounded(ex1, ey0, ey1, 6) };
            let min_s = s_t.min(s_b).min(s_l).min(s_r);
            let avg_s = (s_t + s_b + s_l + s_r) / 4;

            if min_s >= 45 && avg_s >= 64 {
                let fx = (ex0 * self.scale) as u32;
                let fy = (ey0 * self.scale) as u32;
                let fw = (((ex1 - ex0 + 1) * self.scale).min(self.full_w - fx as usize)) as u32;
                let fh = (((ey1 - ey0 + 1) * self.scale).min(self.full_h - fy as usize)) as u32;
                if fw >= 16 && fh >= 16 {
                    let is_icon = fw <= 68 && fh <= 68 && fw * 10 <= fh * 17 && fh * 10 <= fw * 17;
                    let kind = if is_icon { KIND_ICON } else { KIND_EDGE };
                    raw.push(DetectedRect {
                        x: fx,
                        y: fy,
                        w: fw,
                        h: fh,
                        score: DetectedRect::pack_score(kind, 74 + avg_s / 6),
                    });
                }
            }
        }

        // Deduplicate & sort precomputed structural regions by area ascending
        raw.sort_by(|a, b| {
            let area_a = (a.w as u64) * (a.h as u64);
            let area_b = (b.w as u64) * (b.h as u64);
            area_a.cmp(&area_b).then_with(|| b.raw_score().cmp(&a.raw_score()))
        });

        let mut deduped: Vec<DetectedRect> = Vec::with_capacity(raw.len().min(512));
        for cand in raw {
            let mut merged = false;
            for existing in &mut deduped {
                let dx = (existing.x as i64 - cand.x as i64).abs();
                let dy = (existing.y as i64 - cand.y as i64).abs();
                let dw = (existing.w as i64 - cand.w as i64).abs();
                let dh = (existing.h as i64 - cand.h as i64).abs();
                if dx <= 8 && dy <= 8 && dw <= 12 && dh <= 12 {
                    if cand.raw_score() > existing.raw_score() {
                        *existing = cand;
                    }
                    merged = true;
                    break;
                }
            }
            if !merged {
                deduped.push(cand);
                if deduped.len() >= 1024 {
                    break;
                }
            }
        }

        // Insert into 64px Spatial Grid
        for (i, r) in deduped.iter().enumerate() {
            let gx0 = (r.x as usize) / GRID_CELL_PX;
            let gy0 = (r.y as usize) / GRID_CELL_PX;
            let gx1 = (((r.x + r.w).saturating_sub(1)) as usize / GRID_CELL_PX).min(self.grid_w - 1);
            let gy1 = (((r.y + r.h).saturating_sub(1)) as usize / GRID_CELL_PX).min(self.grid_h - 1);
            for gy in gy0..=gy1 {
                let row = gy * self.grid_w;
                for gx in gx0..=gx1 {
                    self.grid_cells[row + gx].push(i as u16);
                }
            }
        }

        self.precomputed = deduped;
    }

    /// O(1) Spatial Grid lookup for all precomputed structural containers enclosing (px, py).
    fn query_precomputed_grid(
        &self,
        px: u32,
        py: u32,
        bound_x: u32,
        bound_y: u32,
        bound_w: u32,
        bound_h: u32,
        out: &mut Vec<DetectedRect>,
    ) {
        let gx = ((px as usize) / GRID_CELL_PX).min(self.grid_w.saturating_sub(1));
        let gy = ((py as usize) / GRID_CELL_PX).min(self.grid_h.saturating_sub(1));
        let cell = &self.grid_cells[gy * self.grid_w + gx];
        let bx1 = bound_x.saturating_add(bound_w);
        let by1 = bound_y.saturating_add(bound_h);
        let bound_area = (bound_w as u64) * (bound_h as u64);

        for &idx in cell {
            let r = self.precomputed[idx as usize];
            if px >= r.x && px < r.x + r.w && py >= r.y && py < r.y + r.h {
                // Must lie substantially inside the active window bound
                if r.x + 6 >= bound_x
                    && r.y + 6 >= bound_y
                    && r.x + r.w <= bx1 + 6
                    && r.y + r.h <= by1 + 6
                {
                    let area = (r.w as u64) * (r.h as u64);
                    if area * 100 < bound_area.max(1) * 96 {
                        out.push(r);
                    }
                }
            }
        }
    }

    /// Complement Detector: Dark-adaptive bounded uniform-surface flood-fill
    /// (catches borderless flat buttons, chat bubbles, subtle dark cards with soft edges, and solid badges).
    fn detect_flood_box(
        &mut self,
        cx: usize,
        cy: usize,
        bx0: usize,
        by0: usize,
        bx1: usize,
        by1: usize,
        out: &mut Vec<DetectedRect>,
    ) {
        self.stamp_seq = self.stamp_seq.wrapping_add(1);
        if self.stamp_seq == 0 {
            self.visit_stamp.fill(0);
            self.stamp_seq = 1;
        }
        let stamp = self.stamp_seq;

        let seed = {
            let s = self.px_rgb(cx, cy);
            [s[0], s[1], s[2]]
        };
        let seed_luma = rgb_luma(&seed);

        let (tol_seed, tol_step, edge_stop): (u32, u32, u8) = if seed_luma < 55 {
            (11, 7, 8)
        } else if seed_luma < 110 {
            (17, 11, 10)
        } else {
            (24, 15, 13)
        };

        self.queue.clear();
        let start_idx = cy * self.ds_w + cx;
        self.visit_stamp[start_idx] = stamp;
        self.queue.push(start_idx as u32);

        let mut min_x = cx;
        let mut max_x = cx;
        let mut min_y = cy;
        let mut max_y = cy;
        let mut visited = 0usize;
        let max_pixels = 42_000usize;

        let mut head = 0usize;
        while head < self.queue.len() && visited < max_pixels {
            let idx = self.queue[head] as usize;
            head += 1;
            visited += 1;

            let x = idx % self.ds_w;
            let y = idx / self.ds_w;
            if x < min_x { min_x = x; }
            if x > max_x { max_x = x; }
            if y < min_y { min_y = y; }
            if y > max_y { max_y = y; }

            let cur_i = idx * 3;
            let cur_rgb = [self.rgb[cur_i], self.rgb[cur_i + 1], self.rgb[cur_i + 2]];

            let neighbors = [
                if x > bx0 { Some(idx - 1) } else { None },
                if x + 1 < bx1 { Some(idx + 1) } else { None },
                if y > by0 { Some(idx - self.ds_w) } else { None },
                if y + 1 < by1 { Some(idx + self.ds_w) } else { None },
            ];
            for n_opt in neighbors {
                let Some(nidx) = n_opt else { continue };
                if self.visit_stamp[nidx] == stamp {
                    continue;
                }
                let ni = nidx * 3;
                let nrgb = &self.rgb[ni..ni + 3];
                if color_diff3(&seed, nrgb) <= tol_seed
                    && color_diff3(&cur_rgb, nrgb) <= tol_step
                    && self.edge_v[nidx] < edge_stop
                    && self.edge_h[nidx] < edge_stop
                {
                    self.visit_stamp[nidx] = stamp;
                    self.queue.push(nidx as u32);
                }
            }
        }

        if visited >= max_pixels {
            return;
        }

        let bw = max_x - min_x + 1;
        let bh = max_y - min_y + 1;
        let bound_area = (bx1.saturating_sub(bx0) * by1.saturating_sub(by0)).max(1);
        let box_area = bw * bh;

        if bw < 6 || bh < 6 || box_area * 100 >= bound_area * 88 {
            return;
        }
        let fill_ratio = (visited * 100) / box_area.max(1);
        let min_fill = if bw < 12 || bh < 10 { 52 } else { 42 };
        if fill_ratio < min_fill {
            return;
        }

        let fx0 = (min_x.saturating_sub(1) * self.scale) as u32;
        let fy0 = (min_y.saturating_sub(1) * self.scale) as u32;
        let fx1 = (((max_x + 2) * self.scale).min(self.full_w)) as u32;
        let fy1 = (((max_y + 2) * self.scale).min(self.full_h)) as u32;
        let fw = fx1.saturating_sub(fx0);
        let fh = fy1.saturating_sub(fy0);

        if fw >= 14 && fh >= 14 {
            let is_compact_badge = fw <= 56 && fh <= 56 && fw * 10 <= fh * 17 && fh * 10 <= fw * 17;
            let kind = if is_compact_badge { KIND_ICON } else { KIND_FLOOD };
            out.push(DetectedRect {
                x: fx0,
                y: fy0,
                w: fw,
                h: fh,
                score: DetectedRect::pack_score(kind, 74 + (fill_ratio as u32 / 5)),
            });
        }
    }

    #[inline]
    fn is_ink(&self, x: usize, y: usize, bg: &[u8; 3], thresh: u32) -> bool {
        color_diff3(self.px_rgb(x, y), bg) >= thresh
    }

    #[inline]
    fn is_icon_like_comp(&self, c: &FgComp) -> bool {
        let w = c.width();
        let h = c.height();
        let pw = w * self.scale;
        let ph = h * self.scale;
        pw >= 8
            && ph >= 8
            && pw <= 68
            && ph <= 68
            && w * 10 <= h * 17
            && h * 10 <= w * 18
    }

    /// Local 2D Connected-Component Labeling (CCL) + Bottom-Up Layout Clustering:
    /// Accurately separates `[Icon] Text`, `[Avatar] + [Multi-line Text]`, `[Toolbar Icons]`,
    /// and clusters text lines & paragraphs with pixel-tight bounding boxes.
    fn detect_local_ccl_elements(
        &mut self,
        cx: usize,
        cy: usize,
        bx0: usize,
        by0: usize,
        bx1: usize,
        by1: usize,
        out: &mut Vec<DetectedRect>,
    ) {
        // 1. Estimate dominant local background via 5x5 grid around cursor
        let mut samples = [[0u8; 3]; 25];
        let mut scount = 0usize;
        let offsets: [isize; 5] = [-20, -10, 0, 10, 20];
        for &dy in &offsets {
            let sy = (cy as isize + dy).clamp(by0 as isize, (by1.saturating_sub(1)) as isize) as usize;
            for &dx in &offsets {
                let sx = (cx as isize + dx).clamp(bx0 as isize, (bx1.saturating_sub(1)) as isize) as usize;
                let p = self.px_rgb(sx, sy);
                samples[scount] = [p[0], p[1], p[2]];
                scount += 1;
            }
        }

        let mut best_bg = samples[0];
        let mut best_votes = 0usize;
        for i in 0..scount {
            let mut votes = 0usize;
            for j in 0..scount {
                if color_diff3(&samples[i], &samples[j]) <= 22 {
                    votes += 1;
                }
            }
            if votes > best_votes {
                best_votes = votes;
                best_bg = samples[i];
            }
        }
        if best_votes < 10 {
            return;
        }

        let bg_luma = rgb_luma(&best_bg);
        let ink_thresh: u32 = if bg_luma < 65 {
            22
        } else if bg_luma < 120 {
            28
        } else {
            34
        };

        // 2. Quick gate: cursor must be on or immediately near foreground ink
        let wx0 = cx.saturating_sub(6).max(bx0);
        let wx1 = (cx + 6).min(bx1.saturating_sub(1));
        let wy0 = cy.saturating_sub(5).max(by0);
        let wy1 = (cy + 5).min(by1.saturating_sub(1));
        let mut local_ink = 0usize;
        for y in wy0..=wy1 {
            for x in wx0..=wx1 {
                if self.is_ink(x, y, &best_bg, ink_thresh) {
                    local_ink += 1;
                }
            }
        }
        if local_ink < 2 {
            return;
        }

        // 3. Extract 2D 8-connected foreground components in a bounded local ROI around (cx, cy)
        let roi_x0 = cx.saturating_sub(240).max(bx0);
        let roi_x1 = (cx + 240).min(bx1.saturating_sub(1));
        let roi_y0 = cy.saturating_sub(140).max(by0);
        let roi_y1 = (cy + 140).min(by1.saturating_sub(1));
        if roi_x1 <= roi_x0 + 4 || roi_y1 <= roi_y0 + 4 {
            return;
        }

        self.stamp_seq = self.stamp_seq.wrapping_add(1);
        if self.stamp_seq == 0 {
            self.visit_stamp.fill(0);
            self.stamp_seq = 1;
        }
        let stamp = self.stamp_seq;

        let mut comps: Vec<FgComp> = Vec::with_capacity(128);
        for sy in roi_y0..=roi_y1 {
            for sx in roi_x0..=roi_x1 {
                let start = sy * self.ds_w + sx;
                if self.visit_stamp[start] == stamp || !self.is_ink(sx, sy, &best_bg, ink_thresh) {
                    continue;
                }
                self.visit_stamp[start] = stamp;
                self.queue.clear();
                self.queue.push(start as u32);

                let mut comp = FgComp {
                    x0: sx,
                    y0: sy,
                    x1: sx,
                    y1: sy,
                    pixels: 0,
                    sr: 0,
                    sg: 0,
                    sb: 0,
                };
                let mut head = 0usize;
                let mut overflow = false;
                while head < self.queue.len() {
                    let idx = self.queue[head] as usize;
                    head += 1;
                    let x = idx % self.ds_w;
                    let y = idx / self.ds_w;
                    if x < comp.x0 { comp.x0 = x; }
                    if x > comp.x1 { comp.x1 = x; }
                    if y < comp.y0 { comp.y0 = y; }
                    if y > comp.y1 { comp.y1 = y; }
                    let p = self.px_rgb(x, y);
                    comp.sr += p[0] as u64;
                    comp.sg += p[1] as u64;
                    comp.sb += p[2] as u64;
                    comp.pixels += 1;

                    if comp.pixels > 6000 {
                        overflow = true;
                        break;
                    }

                    let ny0 = y.saturating_sub(1).max(roi_y0);
                    let ny1 = (y + 1).min(roi_y1);
                    let nx0 = x.saturating_sub(1).max(roi_x0);
                    let nx1 = (x + 1).min(roi_x1);
                    for ny in ny0..=ny1 {
                        let nrow = ny * self.ds_w;
                        for nx in nx0..=nx1 {
                            let nidx = nrow + nx;
                            if self.visit_stamp[nidx] != stamp && self.is_ink(nx, ny, &best_bg, ink_thresh) {
                                self.visit_stamp[nidx] = stamp;
                                self.queue.push(nidx as u32);
                            }
                        }
                    }
                }

                // Skip huge background walls, long divider lines, or 1-pixel dust
                if overflow || comp.pixels < 2 {
                    continue;
                }
                let cw = comp.width();
                let ch = comp.height();
                if cw > 260 && ch <= 3 {
                    // Horizontal divider rule
                    continue;
                }
                if ch > 220 && cw <= 3 {
                    // Vertical divider rule
                    continue;
                }
                if cw > 180 && ch > 90 {
                    // Large solid/photo block (handled by structural detector, not text/icon CCL)
                    continue;
                }
                comps.push(comp);
                if comps.len() >= 480 {
                    break;
                }
            }
            if comps.len() >= 480 {
                break;
            }
        }

        if comps.is_empty() {
            return;
        }

        // 4. Merge sub-strokes of the same glyph / multi-part icon (tight intra-glyph proximity)
        // Two components merge into one atomic glyph/icon if they overlap horizontally with <= 2 ds-px vertical gap
        // (e.g. 'i' dot, CJK top/bottom) OR overlap vertically with <= 1 ds-px horizontal gap (e.g. CJK radicals, vector icon strokes).
        let mut atomic: Vec<FgComp> = Vec::with_capacity(comps.len());
        let mut used = vec![false; comps.len()];
        let intra_h_gap = if self.scale == 2 { 1usize } else { 2usize };
        let intra_v_gap = if self.scale == 2 { 2usize } else { 3usize };

        for i in 0..comps.len() {
            if used[i] {
                continue;
            }
            used[i] = true;
            let mut cur = comps[i];
            let mut changed = true;
            while changed {
                changed = false;
                for j in 0..comps.len() {
                    if used[j] {
                        continue;
                    }
                    let o = &comps[j];
                    let h_overlap = cur.x0 <= o.x1 && o.x0 <= cur.x1;
                    let v_overlap = cur.y0 <= o.y1 && o.y0 <= cur.y1;
                    let h_gap = if cur.x1 < o.x0 {
                        o.x0 - cur.x1 - 1
                    } else if o.x1 < cur.x0 {
                        cur.x0 - o.x1 - 1
                    } else {
                        0
                    };
                    let v_gap = if cur.y1 < o.y0 {
                        o.y0 - cur.y1 - 1
                    } else if o.y1 < cur.y0 {
                        cur.y0 - o.y1 - 1
                    } else {
                        0
                    };

                    // Prevent merging across tall vertical spans (> 36 ds-px)
                    let merged_h = cur.y1.max(o.y1) - cur.y0.min(o.y0) + 1;
                    let merged_w = cur.x1.max(o.x1) - cur.x0.min(o.x0) + 1;
                    if merged_h > 36 || merged_w > 64 {
                        continue;
                    }

                    let same_glyph_or_icon = (h_overlap && v_gap <= intra_v_gap)
                        || (v_overlap && h_gap <= intra_h_gap && merged_h <= cur.height().max(o.height()) * 2);

                    if same_glyph_or_icon {
                        cur.merge_from(o);
                        used[j] = true;
                        changed = true;
                    }
                }
            }
            atomic.push(cur);
        }

        // 5. Group horizontally aligned text glyphs into text lines while keeping icons/avatars cleanly separated!
        // Sort atomic components left-to-right
        atomic.sort_by_key(|c| (c.x0, c.y0));

        let min_icon_gap = if self.scale == 2 { 3usize } else { 5usize }; // >= 5-6px physical
        let color_icon_gap = if self.scale == 2 { 2usize } else { 4usize }; // >= 4px physical if colors differ

        // First, build tight word/CJK-phrase clusters (gap <= tight_gap AND compatible height/color)
        let tight_word_gap = if self.scale == 2 { 2usize } else { 4usize };
        let mut clusters: Vec<FgComp> = Vec::with_capacity(atomic.len());
        let mut c_used = vec![false; atomic.len()];

        for i in 0..atomic.len() {
            if c_used[i] {
                continue;
            }
            c_used[i] = true;
            let mut grp = atomic[i];
            let mut changed = true;
            while changed {
                changed = false;
                for j in 0..atomic.len() {
                    if c_used[j] {
                        continue;
                    }
                    let o = &atomic[j];
                    let v_ov = grp.y1.min(o.y1).saturating_sub(grp.y0.max(o.y0));
                    let min_h = grp.height().min(o.height()).max(1);
                    let max_h = grp.height().max(o.height());
                    if v_ov * 100 < min_h * 45 || max_h * 10 > min_h * 16 {
                        continue;
                    }
                    let h_gap = if grp.x1 < o.x0 {
                        o.x0 - grp.x1 - 1
                    } else if o.x1 < grp.x0 {
                        grp.x0 - o.x1 - 1
                    } else {
                        0
                    };
                    if h_gap > tight_word_gap {
                        continue;
                    }
                    // Even within tight_word_gap, don't merge a distinctly colored compact icon into text
                    let color_diff = color_diff3(&grp.avg_rgb(), &o.avg_rgb());
                    if h_gap >= color_icon_gap
                        && color_diff >= 35
                        && (self.is_icon_like_comp(&grp) || self.is_icon_like_comp(o))
                    {
                        continue;
                    }
                    grp.merge_from(o);
                    c_used[j] = true;
                    changed = true;
                }
            }
            clusters.push(grp);
        }

        // Second, merge normal text words on the same horizontal baseline into lines,
        // while preserving crisp boundaries around icons/avatars!
        clusters.sort_by_key(|c| (c.y0 / 4, c.x0));
        let mut lines: Vec<FgComp> = Vec::with_capacity(clusters.len());
        let mut l_used = vec![false; clusters.len()];

        for i in 0..clusters.len() {
            if l_used[i] {
                continue;
            }
            l_used[i] = true;
            let mut line = clusters[i];
            let mut changed = true;
            while changed {
                changed = false;
                for j in 0..clusters.len() {
                    if l_used[j] {
                        continue;
                    }
                    let o = &clusters[j];
                    let v_ov = line.y1.min(o.y1).saturating_sub(line.y0.max(o.y0));
                    let min_h = line.height().min(o.height()).max(1);
                    let max_h = line.height().max(o.height());
                    // Require strong baseline/height alignment (rejects tall avatar next to short text line!)
                    if v_ov * 100 < min_h * 50 || max_h * 10 > min_h * 15 {
                        continue;
                    }
                    let h_gap = if line.x1 < o.x0 {
                        o.x0 - line.x1 - 1
                    } else if o.x1 < line.x0 {
                        line.x0 - o.x1 - 1
                    } else {
                        0
                    };
                    let max_word_gap = (min_h + 4).clamp(6, 12);
                    if h_gap > max_word_gap {
                        continue;
                    }

                    let line_is_icon = self.is_icon_like_comp(&line);
                    let o_is_icon = self.is_icon_like_comp(o);
                    let color_distinct = color_diff3(&line.avg_rgb(), &o.avg_rgb()) >= 35;

                    let is_icon_boundary = (line_is_icon && (h_gap >= min_icon_gap || (h_gap >= color_icon_gap && color_distinct)))
                        || (o_is_icon && (h_gap >= min_icon_gap || (h_gap >= color_icon_gap && color_distinct)));
                    if is_icon_boundary {
                        continue;
                    }

                    line.merge_from(o);
                    l_used[j] = true;
                    changed = true;
                }
            }
            lines.push(line);
        }

        // 6. Find which element (icon or text line) the cursor is hovering over
        let pad_tight = if self.scale == 2 { 2usize } else { 3usize };
        let mut hit_idx: Option<usize> = None;
        let mut best_dist = usize::MAX;
        for (i, seg) in lines.iter().enumerate() {
            let ex0 = seg.x0.saturating_sub(pad_tight + 1);
            let ex1 = seg.x1 + pad_tight + 1;
            let ey0 = seg.y0.saturating_sub(pad_tight + 1);
            let ey1 = seg.y1 + pad_tight + 1;
            if cx >= ex0 && cx <= ex1 && cy >= ey0 && cy <= ey1 {
                let d = cx.abs_diff((seg.x0 + seg.x1) / 2) + cy.abs_diff((seg.y0 + seg.y1) / 2);
                if d < best_dist {
                    best_dist = d;
                    hit_idx = Some(i);
                }
            }
        }

        let Some(hi) = hit_idx else {
            return;
        };
        let hit = lines[hi];
        let hit_is_icon = self.is_icon_like_comp(&hit);

        // Emit pixel-tight innermost element (Icon or Text Line)
        let emit_comp = |c: &FgComp, pad: usize, kind: u32, score: u32, dst: &mut Vec<DetectedRect>| {
            let fx0 = (c.x0.saturating_sub(pad).max(bx0) * self.scale) as u32;
            let fy0 = (c.y0.saturating_sub(pad).max(by0) * self.scale) as u32;
            let fx1 = (((c.x1 + 1 + pad).min(bx1) * self.scale).min(self.full_w)) as u32;
            let fy1 = (((c.y1 + 1 + pad).min(by1) * self.scale).min(self.full_h)) as u32;
            let fw = fx1.saturating_sub(fx0);
            let fh = fy1.saturating_sub(fy0);
            if fw >= 12 && fh >= 12 {
                dst.push(DetectedRect {
                    x: fx0,
                    y: fy0,
                    w: fw,
                    h: fh,
                    score: DetectedRect::pack_score(kind, score),
                });
            }
        };

        if hit_is_icon {
            emit_comp(&hit, pad_tight, KIND_ICON, 98, out);
        } else {
            emit_comp(&hit, pad_tight, KIND_TEXT_LINE, 96, out);
        }

        // 7. Emit combined single-row parent if an icon sits directly beside text on the same row
        // (so Tab / wheel expands cleanly: Icon/Text -> Combined Row -> Card -> Window)
        let mut combined_row = hit;
        let mut row_peers = 0usize;
        for (i, other) in lines.iter().enumerate() {
            if i == hi {
                continue;
            }
            let v_ov = hit.y1.min(other.y1).saturating_sub(hit.y0.max(other.y0));
            let min_h = hit.height().min(other.height()).max(1);
            let max_h = hit.height().max(other.height());
            if v_ov * 100 >= min_h * 50 && max_h * 10 <= min_h * 16 {
                let h_gap = if combined_row.x1 < other.x0 {
                    other.x0 - combined_row.x1 - 1
                } else if other.x1 < combined_row.x0 {
                    combined_row.x0 - other.x1 - 1
                } else {
                    0
                };
                if h_gap <= 14 {
                    combined_row.merge_from(other);
                    row_peers += 1;
                }
            }
        }
        if row_peers >= 1 {
            emit_comp(&combined_row, pad_tight + 1, KIND_TEXT_LINE, 90, out);
        }

        // 8. Bottom-up vertical paragraph clustering (only for text lines, cleanly excluding side avatars!)
        if !hit_is_icon {
            let mut para = hit;
            let mut para_lines = 1usize;
            let mut p_used = vec![false; lines.len()];
            p_used[hi] = true;
            let mut changed = true;
            while changed {
                changed = false;
                for (i, other) in lines.iter().enumerate() {
                    if p_used[i] || self.is_icon_like_comp(other) {
                        continue;
                    }
                    // Must overlap horizontally with current paragraph column (excludes left/right sidebar avatars)
                    let h_ov = para.x1.min(other.x1).saturating_sub(para.x0.max(other.x0));
                    let min_w = para.width().min(other.width()).max(1);
                    if h_ov * 100 < min_w * 30 {
                        continue;
                    }
                    let v_gap = if para.y1 < other.y0 {
                        other.y0 - para.y1 - 1
                    } else if other.y1 < para.y0 {
                        para.y0 - other.y1 - 1
                    } else {
                        0
                    };
                    let max_line_gap = (hit.height() + 4).clamp(6, 14);
                    if v_gap <= max_line_gap {
                        para.merge_from(other);
                        p_used[i] = true;
                        para_lines += 1;
                        changed = true;
                    }
                }
            }

            if para_lines >= 2 {
                let bound_area = (bx1.saturating_sub(bx0) * by1.saturating_sub(by0)).max(1);
                if (para.width() * para.height()) * 100 < bound_area * 82 {
                    emit_comp(&para, pad_tight + 2, KIND_TEXT_BLOCK, 91, out);
                }
            }
        }
    }

    /// Detect up to 6 nested visual regions enclosing (px, py) inside the given physical bounds.
    pub fn detect_at(
        &mut self,
        px: u32,
        py: u32,
        bound_x: u32,
        bound_y: u32,
        bound_w: u32,
        bound_h: u32,
    ) -> Vec<DetectedRect> {
        let bx0 = ((bound_x as usize) / self.scale).min(self.ds_w.saturating_sub(1));
        let by0 = ((bound_y as usize) / self.scale).min(self.ds_h.saturating_sub(1));
        let bx1 = (((bound_x + bound_w) as usize) / self.scale).min(self.ds_w.saturating_sub(1));
        let by1 = (((bound_y + bound_h) as usize) / self.scale).min(self.ds_h.saturating_sub(1));
        if bx1 <= bx0 + 8 || by1 <= by0 + 8 {
            return Vec::new();
        }
        let cx = ((px as usize) / self.scale).clamp(bx0 + 1, bx1.saturating_sub(1));
        let cy = ((py as usize) / self.scale).clamp(by0 + 1, by1.saturating_sub(1));

        let mut raw = Vec::with_capacity(32);

        // 1. O(1) lookup in precomputed global structural index (cards, rounded panels, buttons, sidebars)
        self.query_precomputed_grid(px, py, bound_x, bound_y, bound_w, bound_h, &mut raw);

        // Clamp local CCL search to the innermost precomputed container if one encloses the cursor
        // (dramatically speeds up 2D CCL and prevents text/icons from leaking across card borders!)
        let mut ccl_bx0 = bx0;
        let mut ccl_by0 = by0;
        let mut ccl_bx1 = bx1;
        let mut ccl_by1 = by1;
        if let Some(inner) = raw.iter().min_by_key(|r| (r.w as u64) * (r.h as u64)) {
            if inner.w >= 40 && inner.h >= 28 {
                ccl_bx0 = ((inner.x as usize) / self.scale + 1).max(bx0);
                ccl_by0 = ((inner.y as usize) / self.scale + 1).max(by0);
                ccl_bx1 = (((inner.x + inner.w) as usize) / self.scale).saturating_sub(1).min(bx1);
                ccl_by1 = (((inner.y + inner.h) as usize) / self.scale).saturating_sub(1).min(by1);
                if ccl_bx1 <= ccl_bx0 + 4 || ccl_by1 <= ccl_by0 + 4 {
                    ccl_bx0 = bx0;
                    ccl_by0 = by0;
                    ccl_bx1 = bx1;
                    ccl_by1 = by1;
                }
            }
        }

        // 2. Dark-adaptive uniform-surface flood-fill (borderless buttons, subtle cards, solid badges)
        self.detect_flood_box(cx, cy, bx0, by0, bx1, by1, &mut raw);

        // 3. Local 2D CCL + bottom-up icon/avatar/text/paragraph clustering
        if cx > ccl_bx0 && cx < ccl_bx1 && cy > ccl_by0 && cy < ccl_by1 {
            self.detect_local_ccl_elements(cx, cy, ccl_bx0, ccl_by0, ccl_bx1, ccl_by1, &mut raw);
        }

        // Sort by area ascending, then score descending
        raw.sort_by(|a, b| {
            let area_a = (a.w as u64) * (a.h as u64);
            let area_b = (b.w as u64) * (b.h as u64);
            area_a.cmp(&area_b).then_with(|| b.raw_score().cmp(&a.raw_score()))
        });

        // Deduplicate near-identical rects (tighter tolerance for small icons/buttons)
        let mut deduped: Vec<DetectedRect> = Vec::with_capacity(6);
        for cand in raw {
            let mut merged = false;
            for existing in &mut deduped {
                let small = existing.w <= 64 && existing.h <= 64;
                let pos_tol = if small { 6 } else { 10 };
                let size_tol = if small { 8 } else { 14 };
                let dx = (existing.x as i64 - cand.x as i64).abs();
                let dy = (existing.y as i64 - cand.y as i64).abs();
                let dw = (existing.w as i64 - cand.w as i64).abs();
                let dh = (existing.h as i64 - cand.h as i64).abs();
                if dx <= pos_tol && dy <= pos_tol && dw <= size_tol && dh <= size_tol {
                    if cand.raw_score() > existing.raw_score() {
                        *existing = cand;
                    }
                    merged = true;
                    break;
                }
            }
            if !merged {
                deduped.push(cand);
                if deduped.len() >= 6 {
                    break;
                }
            }
        }
        deduped
    }
}
