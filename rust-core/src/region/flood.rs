use super::{DetectedRect, RegionDetector, KIND_FLOOD, KIND_ICON, color_diff3, rgb_luma};

impl RegionDetector {
    /// Complement Detector: Dark-adaptive bounded uniform-surface flood-fill
    /// (catches borderless flat buttons, chat bubbles, subtle dark cards with soft edges, and solid badges).
    pub(super) fn detect_flood_box(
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

}
