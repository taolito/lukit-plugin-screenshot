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

mod ccl;
mod flood;
mod grid;

pub const KIND_EDGE: u32 = 0;
pub const KIND_FLOOD: u32 = 1;
pub const KIND_TEXT_LINE: u32 = 2;
pub const KIND_TEXT_BLOCK: u32 = 3;
pub const KIND_ICON: u32 = 4;

pub(super) const GRID_CELL_PX: usize = 64;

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
pub(super) struct FgComp {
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
pub(super) fn color_diff3(a: &[u8], b: &[u8]) -> u32 {
    let dr = (a[0] as i32 - b[0] as i32).unsigned_abs();
    let dg = (a[1] as i32 - b[1] as i32).unsigned_abs();
    let db = (a[2] as i32 - b[2] as i32).unsigned_abs();
    dr + dg + db
}

#[inline]
pub(super) fn rgba_diff3(rgba: &[u8], i1: usize, i2: usize) -> u32 {
    let dr = (rgba[i1] as i32 - rgba[i2] as i32).unsigned_abs();
    let dg = (rgba[i1 + 1] as i32 - rgba[i2 + 1] as i32).unsigned_abs();
    let db = (rgba[i1 + 2] as i32 - rgba[i2 + 2] as i32).unsigned_abs();
    dr + dg + db
}

/// Perceptually weighted L1 RGB difference at full 1x resolution:
/// boosts subtle dark-mode UI deltas (sRGB gamma compresses dark luminance).
#[inline]
pub(super) fn perceptual_rgba_diff3(rgba: &[u8], i1: usize, i2: usize) -> u32 {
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
pub(super) fn rgb_luma(c: &[u8]) -> u32 {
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
