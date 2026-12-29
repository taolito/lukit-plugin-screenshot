use super::{DetectedRect, RegionDetector, GRID_CELL_PX, KIND_EDGE, KIND_ICON};

impl RegionDetector {
    /// Precompute global structural containers (Pass A: Edge-Contour CCL, Pass B: Interior-Face CCL)
    /// and populate the 64px spatial grid for O(1) hover queries.
    pub(super) fn build_precomputed_index(&mut self) {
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
        // Reuse self.visit_stamp (eliminates a separate full-screen visited buffer allocation).
        self.stamp_seq = self.stamp_seq.wrapping_add(1);
        if self.stamp_seq == 0 {
            self.visit_stamp.fill(0);
            self.stamp_seq = 1;
        }
        let stamp_a = self.stamp_seq;
        self.queue.clear();

        for start in 0..n {
            if edge_mask[start] == 0 || self.visit_stamp[start] == stamp_a {
                continue;
            }
            self.visit_stamp[start] = stamp_a;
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
                        if edge_mask[nidx] != 0 && self.visit_stamp[nidx] != stamp_a {
                            self.visit_stamp[nidx] = stamp_a;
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
        self.stamp_seq = self.stamp_seq.wrapping_add(1);
        if self.stamp_seq == 0 {
            self.visit_stamp.fill(0);
            self.stamp_seq = 1;
        }
        let stamp_b = self.stamp_seq;

        for start in 0..n {
            if edge_mask[start] != 0 || self.visit_stamp[start] == stamp_b {
                continue;
            }
            self.visit_stamp[start] = stamp_b;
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
                    if edge_mask[nidx] == 0 && self.visit_stamp[nidx] != stamp_b {
                        self.visit_stamp[nidx] = stamp_b;
                        self.queue.push(nidx as u32);
                    }
                }
                if x + 1 < self.ds_w {
                    let nidx = idx + 1;
                    if edge_mask[nidx] == 0 && self.visit_stamp[nidx] != stamp_b {
                        self.visit_stamp[nidx] = stamp_b;
                        self.queue.push(nidx as u32);
                    }
                }
                if y > 0 {
                    let nidx = idx - self.ds_w;
                    if edge_mask[nidx] == 0 && self.visit_stamp[nidx] != stamp_b {
                        self.visit_stamp[nidx] = stamp_b;
                        self.queue.push(nidx as u32);
                    }
                }
                if y + 1 < self.ds_h {
                    let nidx = idx + self.ds_w;
                    if edge_mask[nidx] == 0 && self.visit_stamp[nidx] != stamp_b {
                        self.visit_stamp[nidx] = stamp_b;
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

        // Release temporary full-screen BFS queue surge from Pass B (keep modest 64K capacity for detect_at)
        self.queue.clear();
        self.queue.shrink_to(65536);
        self.precomputed = deduped;
    }

    /// O(1) Spatial Grid lookup for all precomputed structural containers enclosing (px, py).
    pub(super) fn query_precomputed_grid(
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

}
