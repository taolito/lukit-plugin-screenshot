use super::{DetectedRect, FgComp, RegionDetector, KIND_ICON, KIND_TEXT_BLOCK, KIND_TEXT_LINE, color_diff3, rgb_luma};

impl RegionDetector {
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
    pub(super) fn detect_local_ccl_elements(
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
        // Sort by y0 so we can early-break as soon as o.y0 exceeds cur.y1 + intra_v_gap.
        comps.sort_by_key(|c| (c.y0, c.x0));
        let mut atomic: Vec<FgComp> = Vec::with_capacity(comps.len());
        let mut used = vec![false; comps.len()];
        let intra_h_gap = if self.scale == 2 { 1usize } else { 2usize };
        let intra_v_gap = if self.scale == 2 { 2usize } else { 3usize };
        let mut first_unused = 0usize;

        for i in 0..comps.len() {
            if used[i] {
                continue;
            }
            used[i] = true;
            while first_unused < comps.len() && used[first_unused] {
                first_unused += 1;
            }
            let mut cur = comps[i];
            let mut changed = true;
            while changed {
                changed = false;
                let max_y0 = cur.y1 + intra_v_gap;
                for j in first_unused..comps.len() {
                    if used[j] {
                        continue;
                    }
                    let o = &comps[j];
                    if o.y0 > max_y0 {
                        break;
                    }
                    if o.y1 + intra_v_gap < cur.y0 {
                        continue;
                    }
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
        // Sort atomic components left-to-right so we can early-break once o.x0 > grp.x1 + tight_word_gap + 1.
        atomic.sort_by_key(|c| (c.x0, c.y0));

        let min_icon_gap = if self.scale == 2 { 3usize } else { 5usize }; // >= 5-6px physical
        let color_icon_gap = if self.scale == 2 { 2usize } else { 4usize }; // >= 4px physical if colors differ

        // First, build tight word/CJK-phrase clusters (gap <= tight_gap AND compatible height/color)
        let tight_word_gap = if self.scale == 2 { 2usize } else { 4usize };
        let mut clusters: Vec<FgComp> = Vec::with_capacity(atomic.len());
        let mut c_used = vec![false; atomic.len()];
        let mut c_first_unused = 0usize;

        for i in 0..atomic.len() {
            if c_used[i] {
                continue;
            }
            c_used[i] = true;
            while c_first_unused < atomic.len() && c_used[c_first_unused] {
                c_first_unused += 1;
            }
            let mut grp = atomic[i];
            let mut changed = true;
            while changed {
                changed = false;
                let max_x0 = grp.x1 + tight_word_gap + 1;
                for j in c_first_unused..atomic.len() {
                    if c_used[j] {
                        continue;
                    }
                    let o = &atomic[j];
                    if o.x0 > max_x0 {
                        break;
                    }
                    if o.x1 + tight_word_gap + 1 < grp.x0 {
                        continue;
                    }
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
        // Sort by y0 so non-overlapping lower rows early-break immediately (v_ov > 0 requires o.y0 <= line.y1).
        clusters.sort_by_key(|c| (c.y0, c.x0));
        let mut lines: Vec<FgComp> = Vec::with_capacity(clusters.len());
        let mut l_used = vec![false; clusters.len()];
        let mut l_first_unused = 0usize;

        for i in 0..clusters.len() {
            if l_used[i] {
                continue;
            }
            l_used[i] = true;
            while l_first_unused < clusters.len() && l_used[l_first_unused] {
                l_first_unused += 1;
            }
            let mut line = clusters[i];
            let mut changed = true;
            while changed {
                changed = false;
                for j in l_first_unused..clusters.len() {
                    if l_used[j] {
                        continue;
                    }
                    let o = &clusters[j];
                    if o.y0 > line.y1 {
                        break;
                    }
                    if o.y1 < line.y0 {
                        continue;
                    }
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
        // Hit-test keeps a forgiving margin while emitted visual boxes use crisp PixPin-grade 2px physical padding
        // (since selection border is now drawn strictly outside the box with 0px inner occlusion).
        let hit_pad = if self.scale == 2 { 2usize } else { 3usize };
        let pad_tight_px: usize = 2;
        let mut hit_idx: Option<usize> = None;
        let mut best_dist = usize::MAX;
        for (i, seg) in lines.iter().enumerate() {
            let ex0 = seg.x0.saturating_sub(hit_pad);
            let ex1 = seg.x1 + hit_pad;
            let ey0 = seg.y0.saturating_sub(hit_pad);
            let ey1 = seg.y1 + hit_pad;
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

        // Emit pixel-tight innermost element using exact physical-pixel padding (2px for text/icon, 3-4px for row/block)
        let bx0_px = bx0 * self.scale;
        let by0_px = by0 * self.scale;
        let bx1_px = (bx1 * self.scale).min(self.full_w);
        let by1_px = (by1 * self.scale).min(self.full_h);
        let emit_comp = |c: &FgComp, pad_px: usize, kind: u32, score: u32, dst: &mut Vec<DetectedRect>| {
            let fx0 = (c.x0 * self.scale).saturating_sub(pad_px).max(bx0_px) as u32;
            let fy0 = (c.y0 * self.scale).saturating_sub(pad_px).max(by0_px) as u32;
            let fx1 = (((c.x1 + 1) * self.scale) + pad_px).min(bx1_px) as u32;
            let fy1 = (((c.y1 + 1) * self.scale) + pad_px).min(by1_px) as u32;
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
            emit_comp(&hit, pad_tight_px, KIND_ICON, 98, out);
        } else {
            emit_comp(&hit, pad_tight_px, KIND_TEXT_LINE, 96, out);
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
            emit_comp(&combined_row, pad_tight_px + 1, KIND_TEXT_LINE, 90, out);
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
                    emit_comp(&para, pad_tight_px + 2, KIND_TEXT_BLOCK, 91, out);
                }
            }
        }
    }
}
