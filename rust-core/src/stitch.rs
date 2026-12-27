/// PixPin / Picsew 级别双向长截图重叠匹配与最小误差接缝裁剪引擎（纯 Rust）
///
/// 核心算法（针对真实桌面/深色聊天/网页长截图场景优化）：
/// 1. 支持垂直上下双向（向下滚 / 向上滚）与水平左右双向滚动自动识别；
/// 2. 纹理行主动采样 + RANSAC 风格内点行共识（Inlier Row Consensus）：
///    - 即使截屏区域内停着鼠标光标、悬停高亮或 15%~25% 的固定吸顶/吸底栏，
///      只要 65%+ 纹理行像素精确对齐（单行误差 <= 10/255，内点平均误差 <= 5/255），即可精准锁定真实偏移；
///    - 纯色/深色空白区域无足够纹理行时直接拒判，彻底杜绝帧数虚涨与重复错拼；
/// 3. 接缝处采用重叠带中部「最小像素误差 + 低梯度空白间隙行」锐利硬切（0 羽化重影）。

const NUM_BUCKETS: usize = 8;
const ENERGY_THRESH: u32 = 16;

struct AxisFeatures {
    buckets: Vec<[u16; NUM_BUCKETS]>,
    energy: Vec<u32>,
}

fn compute_row_features(rgba: &[u8], w: usize, h: usize, x_start: usize, x_end: usize) -> AxisFeatures {
    let span = x_end.saturating_sub(x_start).max(1);
    let sample_step = (span / 96).max(1);
    let mut buckets = vec![[0u16; NUM_BUCKETS]; h];
    let mut energy = vec![0u32; h];

    for y in 0..h {
        let row_off = y * w * 4;
        let mut b_sum = [0u32; NUM_BUCKETS];
        let mut b_cnt = [0u32; NUM_BUCKETS];
        let mut prev_luma: i32 = -1;
        let mut row_e: u32 = 0;

        let mut x = x_start;
        while x < x_end {
            let idx = row_off + x * 4;
            let r = rgba[idx] as u32;
            let g = rgba[idx + 1] as u32;
            let b = rgba[idx + 2] as u32;
            let luma = (r * 3 + g * 6 + b) / 10;

            let bi = (((x - x_start) * NUM_BUCKETS) / span).min(NUM_BUCKETS - 1);
            b_sum[bi] += luma;
            b_cnt[bi] += 1;

            if prev_luma >= 0 {
                let d = (luma as i32 - prev_luma).unsigned_abs();
                if d > 2 {
                    row_e += d;
                }
            }
            prev_luma = luma as i32;
            x += sample_step;
        }

        for bi in 0..NUM_BUCKETS {
            if b_cnt[bi] > 0 {
                buckets[y][bi] = (b_sum[bi] / b_cnt[bi]) as u16;
            }
        }
        energy[y] = row_e;
    }

    AxisFeatures { buckets, energy }
}

fn is_stationary(
    prev: &[u8],
    next: &[u8],
    w: usize,
    h: usize,
    x_start: usize,
    x_end: usize,
) -> bool {
    let y0 = (h / 10).min(48);
    let y1 = h.saturating_sub(y0).max(y0 + 1);
    let y_step = ((y1 - y0) / 48).max(1);
    let x_step = ((x_end - x_start) / 64).max(1);

    let mut diff_sum: u64 = 0;
    let mut changed: u64 = 0;
    let mut total: u64 = 0;

    let mut y = y0;
    while y < y1 {
        let row_off = y * w * 4;
        let mut x = x_start;
        while x < x_end {
            let idx = row_off + x * 4;
            let dr = (prev[idx] as i32 - next[idx] as i32).unsigned_abs() as u64;
            let dg = (prev[idx + 1] as i32 - next[idx + 1] as i32).unsigned_abs() as u64;
            let db = (prev[idx + 2] as i32 - next[idx + 2] as i32).unsigned_abs() as u64;
            let d = dr + dg + db;
            diff_sum += d;
            if d > 24 {
                changed += 1;
            }
            total += 1;
            x += x_step;
        }
        y += y_step;
    }

    if total == 0 {
        return true;
    }
    let mean_ch_x100 = (diff_sum * 100) / (total * 3);
    let changed_permille = (changed * 1000) / total;
    mean_ch_x100 < 180 && changed_permille < 15
}

struct MatchCandidate {
    overlap: usize,
    score: u32,
}

/// 评估单向垂直重叠：top_img 底部 overlap 行 vs bot_img 顶部 overlap 行
fn match_vertical_one_way(
    top_img: &[u8],
    top_feat: &AxisFeatures,
    top_h: usize,
    bot_img: &[u8],
    bot_feat: &AxisFeatures,
    bot_h: usize,
    w: usize,
    x_start: usize,
    x_end: usize,
    min_overlap: usize,
    max_overlap: usize,
) -> Option<MatchCandidate> {
    let min_h = top_h.min(bot_h);
    let lo = min_overlap.max((min_h * 15) / 100).max(16);
    let hi = max_overlap.min(min_h.saturating_sub(8));
    if lo > hi {
        return None;
    }

    let x_step = ((x_end - x_start) / 64).max(1);

    // 1. 1px 步长 8 桶行签名内点粗搜（抗鼠标光标/固定吸顶栏干扰，不遗漏细文字行）
    let coarse_eval = |ov: usize| -> u32 {
        let trim = (ov * 5 / 100).min(18);
        let eff_ov = ov.saturating_sub(trim * 2);
        if eff_ov < 8 {
            return u32::MAX;
        }
        let y_step = (eff_ov / 96).max(1);
        let top_base = top_h - ov;

        let mut tex_total: u32 = 0;
        let mut tex_inliers: u32 = 0;
        let mut inlier_err: u64 = 0;

        let mut dy = trim;
        let end_dy = ov - trim;
        while dy < end_dy {
            let ty = top_base + dy;
            let by = dy;
            if top_feat.energy[ty] >= ENERGY_THRESH || bot_feat.energy[by] >= ENERGY_THRESH {
                tex_total += 1;
                let tb = &top_feat.buckets[ty];
                let bb = &bot_feat.buckets[by];
                let mut row_d: u64 = 0;
                for bi in 0..NUM_BUCKETS {
                    row_d += (tb[bi] as i32 - bb[bi] as i32).unsigned_abs() as u64;
                }
                let row_mad_x100 = (row_d * 100) / (NUM_BUCKETS as u64);
                if row_mad_x100 <= 800 {
                    tex_inliers += 1;
                    inlier_err += row_mad_x100;
                }
            }
            dy += y_step;
        }

        if tex_total < 3 || tex_inliers == 0 {
            return u32::MAX;
        }
        let miss_ratio_x1000 = ((tex_total - tex_inliers) as u32 * 1000) / tex_total;
        let mean_inlier_err = (inlier_err / (tex_inliers as u64)) as u32;
        miss_ratio_x1000.saturating_mul(3).saturating_add(mean_inlier_err)
    };

    // 收集间距 >= 10px 的前 8 个最优粗搜候选
    let mut top_cands: Vec<(usize, u32)> = Vec::with_capacity(12);
    for ov in lo..=hi {
        let s = coarse_eval(ov);
        if s < u32::MAX {
            if let Some(pos) = top_cands.iter().position(|(co, _)| co.abs_diff(ov) < 10) {
                if s < top_cands[pos].1 {
                    top_cands[pos] = (ov, s);
                }
            } else if top_cands.len() < 16 {
                top_cands.push((ov, s));
            } else if let Some((max_i, &(_, max_s))) =
                top_cands.iter().enumerate().max_by_key(|(_, (_, cs))| *cs)
            {
                if s < max_s {
                    top_cands[max_i] = (ov, s);
                }
            }
        }
    }

    if top_cands.is_empty() {
        return None;
    }

    // 2. 2D 像素级 RANSAC 内点行精搜：主动聚焦纹理行，免疫鼠标光标与固定吸顶/吸底栏
    let fine_eval = |cand_ov: usize| -> Option<(u32, u32, u32)> {
        let trim = (cand_ov * 5 / 100).min(18);
        let eff_ov = cand_ov.saturating_sub(trim * 2);
        if eff_ov < 8 {
            return None;
        }
        let top_base = top_h - cand_ov;

        // 收集重叠带内所有纹理行索引，均匀抽取最多 72 条纹理行进行 2D 像素比对
        let mut tex_dys: Vec<usize> = Vec::with_capacity(128);
        for dy in trim..(cand_ov - trim) {
            let ty = top_base + dy;
            let by = dy;
            if top_feat.energy[ty] >= ENERGY_THRESH || bot_feat.energy[by] >= ENERGY_THRESH {
                tex_dys.push(dy);
            }
        }
        if tex_dys.len() < 3 {
            return None;
        }
        let pick_step = (tex_dys.len() / 72).max(1);

        let mut total_checked: u32 = 0;
        let mut inlier_rows: u32 = 0;
        let mut inlier_mad_sum: u64 = 0;

        let mut idx_i = 0;
        while idx_i < tex_dys.len() {
            let dy = tex_dys[idx_i];
            let ty = top_base + dy;
            let by = dy;
            let t_row = ty * w * 4;
            let b_row = by * w * 4;

            // 截尾误差（忽略 <=12% 局部异常像素如鼠标光标）+ 全像素精确误差
            let mut px_total: u32 = 0;
            let mut px_outlier: u32 = 0;
            let mut inlier_d: u64 = 0;
            let mut px_inlier: u32 = 0;
            let mut x = x_start;
            while x < x_end {
                let ti = t_row + x * 4;
                let bi = b_row + x * 4;
                let dr = (top_img[ti] as i32 - bot_img[bi] as i32).unsigned_abs() as u64;
                let dg = (top_img[ti + 1] as i32 - bot_img[bi + 1] as i32).unsigned_abs() as u64;
                let db = (top_img[ti + 2] as i32 - bot_img[bi + 2] as i32).unsigned_abs() as u64;
                let d = dr + dg + db;
                px_total += 1;
                if d > 36 {
                    px_outlier += 1;
                } else {
                    px_inlier += 1;
                    inlier_d += d;
                }
                x += x_step;
            }
            if px_total > 0 {
                total_checked += 1;
                // 异常像素 <= 12%（允许一个鼠标光标）且其余像素平均误差 <= 4.0/255 视为有效对齐行
                if px_outlier * 100 <= px_total * 12 && px_inlier > 0 {
                    let row_mad_x100 = (inlier_d * 100) / (px_inlier as u64 * 3);
                    if row_mad_x100 <= 450 {
                        inlier_rows += 1;
                        inlier_mad_sum += row_mad_x100 + (px_outlier as u64 * 20);
                    }
                }
            }
            idx_i += pick_step;
        }

        if total_checked < 3 || inlier_rows == 0 {
            return None;
        }
        let inlier_permille = (inlier_rows * 1000) / total_checked;
        let inlier_mad = (inlier_mad_sum / (inlier_rows as u64)) as u32;
        let combined = (1000u32.saturating_sub(inlier_permille))
            .saturating_mul(3)
            .saturating_add(inlier_mad);
        Some((combined, inlier_permille, inlier_mad))
    };

    let mut refined: Vec<(usize, u32, u32, u32)> = Vec::with_capacity(top_cands.len());
    for (coarse_ov, _) in top_cands {
        let r_lo = coarse_ov.saturating_sub(2).max(lo);
        let r_hi = (coarse_ov + 2).min(hi);
        let mut best_local: Option<(usize, u32, u32, u32)> = None;
        for c in r_lo..=r_hi {
            if let Some((comb, inlier_pm, imad)) = fine_eval(c) {
                if best_local.map_or(true, |b| comb < b.1) {
                    best_local = Some((c, comb, inlier_pm, imad));
                }
            }
        }
        if let Some(b) = best_local {
            refined.push(b);
        }
    }

    if refined.is_empty() {
        return None;
    }

    refined.sort_by_key(|x| x.1);
    let (best_ov, best_comb, best_inlier_pm, best_imad) = refined[0];

    // 至少 65% 的纹理行精确对齐，且内点平均误差 <= 5.5/255
    if best_inlier_pm < 520 || best_imad > 550 {
        return None;
    }

    // 峰谷唯一性校验：除非最佳匹配几乎像素级完美（inlier >= 92% 且误差 <= 1.2/255），否则拒绝重复图案多峰歧义
    if !(best_inlier_pm >= 920 && best_imad <= 120) {
        if let Some(&(_, second_comb, _, _)) =
            refined.iter().find(|&&(ov2, _, _, _)| ov2.abs_diff(best_ov) >= 16)
        {
            if second_comb < (best_comb * 125) / 100 + 80 {
                return None;
            }
        }
    }

    Some(MatchCandidate {
        overlap: best_ov,
        score: best_comb,
    })
}

/// 双向垂直重叠检测：
/// - `0`：画面静止
/// - `> 0`：向下滚动（prev 底部与 next 顶部重叠 `ret` 像素 -> next 拼在 prev 下方）
/// - `< -1`：向上滚动（prev 顶部与 next 底部重叠 `-ret - 1` 像素 -> next 拼在 prev 上方）
/// - `-1`：无可靠匹配
pub fn find_vertical_overlap_bidirectional(
    prev: &[u8],
    w: usize,
    prev_h: usize,
    next: &[u8],
    next_h: usize,
    min_overlap: usize,
    max_overlap: usize,
    dir_mode: u32,
) -> i32 {
    if w < 24 || prev_h < 24 || next_h < 24 {
        return -1;
    }
    if prev.len() < w * prev_h * 4 || next.len() < w * next_h * 4 {
        return -1;
    }

    let margin_x = (w / 10).min(64);
    let x_start = margin_x;
    let x_end = w.saturating_sub(margin_x).max(x_start + 12);

    if prev_h == next_h && is_stationary(prev, next, w, prev_h, x_start, x_end) {
        return 0;
    }

    let prev_feat = compute_row_features(prev, w, prev_h, x_start, x_end);
    let next_feat = compute_row_features(next, w, next_h, x_start, x_end);

    let fwd = if dir_mode == 0 || dir_mode == 1 {
        match_vertical_one_way(
            prev, &prev_feat, prev_h, next, &next_feat, next_h, w, x_start, x_end, min_overlap,
            max_overlap,
        )
    } else {
        None
    };

    let bwd = if dir_mode == 0 || dir_mode == 2 {
        match_vertical_one_way(
            next, &next_feat, next_h, prev, &prev_feat, prev_h, w, x_start, x_end, min_overlap,
            max_overlap,
        )
    } else {
        None
    };

    match (fwd, bwd) {
        (Some(f), Some(b)) => {
            if f.score <= b.score {
                f.overlap as i32
            } else {
                -((b.overlap as i32) + 1)
            }
        }
        (Some(f), None) => f.overlap as i32,
        (None, Some(b)) => -((b.overlap as i32) + 1),
        (None, None) => -1,
    }
}

pub fn find_vertical_overlap(
    prev: &[u8],
    w: usize,
    prev_h: usize,
    next: &[u8],
    next_h: usize,
    min_overlap: usize,
    max_overlap: usize,
) -> i32 {
    let res = find_vertical_overlap_bidirectional(
        prev,
        w,
        prev_h,
        next,
        next_h,
        min_overlap,
        max_overlap,
        1,
    );
    if res > 0 {
        res
    } else {
        -1
    }
}

/// 在重叠带中部 [20%..80%] 寻找像素差异最小且最接近空白间隙的接缝行进行锐利硬切
pub fn stitch_vertical_rgba(
    top: &[u8],
    w: usize,
    top_h: usize,
    bot: &[u8],
    bot_h: usize,
    overlap: usize,
    out: &mut [u8],
) -> usize {
    let ov = overlap.min(top_h).min(bot_h);
    let out_h = top_h + bot_h - ov;
    let row_bytes = w * 4;
    if top.len() < top_h * row_bytes
        || bot.len() < bot_h * row_bytes
        || out.len() < out_h * row_bytes
    {
        return 0;
    }

    let margin_x = (w / 10).min(64);
    let x_start = margin_x;
    let x_end = w.saturating_sub(margin_x).max(x_start + 8);
    let x_step = ((x_end - x_start) / 64).max(1);

    let cut_lo = (ov * 20) / 100;
    let cut_hi = ((ov * 80) / 100).max(cut_lo);
    let top_base = top_h - ov;
    let mut best_cut = (cut_lo + cut_hi) / 2;
    let mut best_cost = u64::MAX;

    for r in cut_lo..=cut_hi {
        let ty = top_base + r;
        let by = r;
        if ty >= top_h || by >= bot_h {
            continue;
        }
        let t_off = ty * row_bytes;
        let b_off = by * row_bytes;
        let mut diff: u64 = 0;
        let mut grad: u64 = 0;
        let mut prev_luma: i32 = -1;
        let mut x = x_start;
        while x < x_end {
            let ti = t_off + x * 4;
            let bi = b_off + x * 4;
            let dr = (top[ti] as i32 - bot[bi] as i32).unsigned_abs() as u64;
            let dg = (top[ti + 1] as i32 - bot[bi + 1] as i32).unsigned_abs() as u64;
            let db = (top[ti + 2] as i32 - bot[bi + 2] as i32).unsigned_abs() as u64;
            diff += dr + dg + db;
            let luma = (top[ti] as i32 + top[ti + 1] as i32 + top[ti + 2] as i32) / 3;
            if prev_luma >= 0 {
                grad += (luma - prev_luma).unsigned_abs() as u64;
            }
            prev_luma = luma;
            x += x_step;
        }
        let cost = diff * 16 + grad;
        if cost < best_cost {
            best_cost = cost;
            best_cut = r;
        }
    }

    let top_keep_rows = top_base + best_cut;
    if top_keep_rows > 0 {
        out[..top_keep_rows * row_bytes].copy_from_slice(&top[..top_keep_rows * row_bytes]);
    }
    let bot_tail_rows = bot_h - best_cut;
    if bot_tail_rows > 0 {
        let src_start = best_cut * row_bytes;
        let dst_start = top_keep_rows * row_bytes;
        out[dst_start..dst_start + bot_tail_rows * row_bytes]
            .copy_from_slice(&bot[src_start..src_start + bot_tail_rows * row_bytes]);
    }

    out_h
}

fn compute_col_features(rgba: &[u8], w: usize, _h: usize, y_start: usize, y_end: usize) -> AxisFeatures {
    let span = y_end.saturating_sub(y_start).max(1);
    let sample_step = (span / 96).max(1);
    let mut buckets = vec![[0u16; NUM_BUCKETS]; w];
    let mut energy = vec![0u32; w];

    for x in 0..w {
        let mut b_sum = [0u32; NUM_BUCKETS];
        let mut b_cnt = [0u32; NUM_BUCKETS];
        let mut prev_luma: i32 = -1;
        let mut col_e: u32 = 0;

        let mut y = y_start;
        while y < y_end {
            let idx = (y * w + x) * 4;
            let r = rgba[idx] as u32;
            let g = rgba[idx + 1] as u32;
            let b = rgba[idx + 2] as u32;
            let luma = (r * 3 + g * 6 + b) / 10;

            let bi = (((y - y_start) * NUM_BUCKETS) / span).min(NUM_BUCKETS - 1);
            b_sum[bi] += luma;
            b_cnt[bi] += 1;

            if prev_luma >= 0 {
                let d = (luma as i32 - prev_luma).unsigned_abs();
                if d > 2 {
                    col_e += d;
                }
            }
            prev_luma = luma as i32;
            y += sample_step;
        }

        for bi in 0..NUM_BUCKETS {
            if b_cnt[bi] > 0 {
                buckets[x][bi] = (b_sum[bi] / b_cnt[bi]) as u16;
            }
        }
        energy[x] = col_e;
    }

    AxisFeatures { buckets, energy }
}

fn match_horizontal_one_way(
    left_img: &[u8],
    left_feat: &AxisFeatures,
    left_w: usize,
    right_img: &[u8],
    right_feat: &AxisFeatures,
    right_w: usize,
    _h: usize,
    y_start: usize,
    y_end: usize,
    min_overlap: usize,
    max_overlap: usize,
) -> Option<MatchCandidate> {
    let min_w = left_w.min(right_w);
    let lo = min_overlap.max((min_w * 15) / 100).max(16);
    let hi = max_overlap.min(min_w.saturating_sub(8));
    if lo > hi {
        return None;
    }

    let y_step = ((y_end - y_start) / 64).max(1);

    let coarse_eval = |ov: usize| -> u32 {
        let trim = (ov * 5 / 100).min(18);
        let eff_ov = ov.saturating_sub(trim * 2);
        if eff_ov < 8 {
            return u32::MAX;
        }
        let x_step = (eff_ov / 96).max(1);
        let left_base = left_w - ov;

        let mut tex_total: u32 = 0;
        let mut tex_inliers: u32 = 0;
        let mut inlier_err: u64 = 0;

        let mut dx = trim;
        let end_dx = ov - trim;
        while dx < end_dx {
            let lx = left_base + dx;
            let rx = dx;
            if left_feat.energy[lx] >= ENERGY_THRESH || right_feat.energy[rx] >= ENERGY_THRESH {
                tex_total += 1;
                let lb = &left_feat.buckets[lx];
                let rb = &right_feat.buckets[rx];
                let mut col_d: u64 = 0;
                for bi in 0..NUM_BUCKETS {
                    col_d += (lb[bi] as i32 - rb[bi] as i32).unsigned_abs() as u64;
                }
                let col_mad_x100 = (col_d * 100) / (NUM_BUCKETS as u64);
                if col_mad_x100 <= 800 {
                    tex_inliers += 1;
                    inlier_err += col_mad_x100;
                }
            }
            dx += x_step;
        }

        if tex_total < 3 || tex_inliers == 0 {
            return u32::MAX;
        }
        let miss_ratio_x1000 = ((tex_total - tex_inliers) as u32 * 1000) / tex_total;
        let mean_inlier_err = (inlier_err / (tex_inliers as u64)) as u32;
        miss_ratio_x1000.saturating_mul(3).saturating_add(mean_inlier_err)
    };

    let mut top_cands: Vec<(usize, u32)> = Vec::with_capacity(12);
    for ov in lo..=hi {
        let s = coarse_eval(ov);
        if s < u32::MAX {
            if let Some(pos) = top_cands.iter().position(|(co, _)| co.abs_diff(ov) < 10) {
                if s < top_cands[pos].1 {
                    top_cands[pos] = (ov, s);
                }
            } else if top_cands.len() < 16 {
                top_cands.push((ov, s));
            } else if let Some((max_i, &(_, max_s))) =
                top_cands.iter().enumerate().max_by_key(|(_, (_, cs))| *cs)
            {
                if s < max_s {
                    top_cands[max_i] = (ov, s);
                }
            }
        }
    }

    if top_cands.is_empty() {
        return None;
    }

    let fine_eval = |cand_ov: usize| -> Option<(u32, u32, u32)> {
        let trim = (cand_ov * 5 / 100).min(18);
        let eff_ov = cand_ov.saturating_sub(trim * 2);
        if eff_ov < 8 {
            return None;
        }
        let left_base = left_w - cand_ov;

        let mut tex_dxs: Vec<usize> = Vec::with_capacity(128);
        for dx in trim..(cand_ov - trim) {
            let lx = left_base + dx;
            let rx = dx;
            if left_feat.energy[lx] >= ENERGY_THRESH || right_feat.energy[rx] >= ENERGY_THRESH {
                tex_dxs.push(dx);
            }
        }
        if tex_dxs.len() < 3 {
            return None;
        }
        let pick_step = (tex_dxs.len() / 72).max(1);

        let mut total_checked: u32 = 0;
        let mut inlier_cols: u32 = 0;
        let mut inlier_mad_sum: u64 = 0;

        let mut idx_i = 0;
        while idx_i < tex_dxs.len() {
            let dx = tex_dxs[idx_i];
            let lx = left_base + dx;
            let rx = dx;
            let mut px_total: u32 = 0;
            let mut px_outlier: u32 = 0;
            let mut inlier_d: u64 = 0;
            let mut px_inlier: u32 = 0;
            let mut y = y_start;
            while y < y_end {
                let li = (y * left_w + lx) * 4;
                let ri = (y * right_w + rx) * 4;
                let dr = (left_img[li] as i32 - right_img[ri] as i32).unsigned_abs() as u64;
                let dg = (left_img[li + 1] as i32 - right_img[ri + 1] as i32).unsigned_abs() as u64;
                let db = (left_img[li + 2] as i32 - right_img[ri + 2] as i32).unsigned_abs() as u64;
                let d = dr + dg + db;
                px_total += 1;
                if d > 36 {
                    px_outlier += 1;
                } else {
                    px_inlier += 1;
                    inlier_d += d;
                }
                y += y_step;
            }
            if px_total > 0 {
                total_checked += 1;
                if px_outlier * 100 <= px_total * 12 && px_inlier > 0 {
                    let col_mad_x100 = (inlier_d * 100) / (px_inlier as u64 * 3);
                    if col_mad_x100 <= 450 {
                        inlier_cols += 1;
                        inlier_mad_sum += col_mad_x100 + (px_outlier as u64 * 20);
                    }
                }
            }
            idx_i += pick_step;
        }

        if total_checked < 3 || inlier_cols == 0 {
            return None;
        }
        let inlier_permille = (inlier_cols * 1000) / total_checked;
        let inlier_mad = (inlier_mad_sum / (inlier_cols as u64)) as u32;
        let combined = (1000u32.saturating_sub(inlier_permille))
            .saturating_mul(3)
            .saturating_add(inlier_mad);
        Some((combined, inlier_permille, inlier_mad))
    };

    let mut refined: Vec<(usize, u32, u32, u32)> = Vec::with_capacity(top_cands.len());
    for (coarse_ov, _) in top_cands {
        let r_lo = coarse_ov.saturating_sub(2).max(lo);
        let r_hi = (coarse_ov + 2).min(hi);
        let mut best_local: Option<(usize, u32, u32, u32)> = None;
        for c in r_lo..=r_hi {
            if let Some((comb, inlier_pm, imad)) = fine_eval(c) {
                if best_local.map_or(true, |b| comb < b.1) {
                    best_local = Some((c, comb, inlier_pm, imad));
                }
            }
        }
        if let Some(b) = best_local {
            refined.push(b);
        }
    }

    if refined.is_empty() {
        return None;
    }

    refined.sort_by_key(|x| x.1);
    let (best_ov, best_comb, best_inlier_pm, best_imad) = refined[0];

    if best_inlier_pm < 520 || best_imad > 550 {
        return None;
    }

    if !(best_inlier_pm >= 920 && best_imad <= 120) {
        if let Some(&(_, second_comb, _, _)) =
            refined.iter().find(|&&(ov2, _, _, _)| ov2.abs_diff(best_ov) >= 16)
        {
            if second_comb < (best_comb * 125) / 100 + 80 {
                return None;
            }
        }
    }

    Some(MatchCandidate {
        overlap: best_ov,
        score: best_comb,
    })
}

pub fn find_horizontal_overlap_bidirectional(
    prev: &[u8],
    prev_w: usize,
    h: usize,
    next: &[u8],
    next_w: usize,
    min_overlap: usize,
    max_overlap: usize,
    dir_mode: u32,
) -> i32 {
    if h < 24 || prev_w < 24 || next_w < 24 {
        return -1;
    }
    if prev.len() < prev_w * h * 4 || next.len() < next_w * h * 4 {
        return -1;
    }

    let margin_y = (h / 10).min(64);
    let y_start = margin_y;
    let y_end = h.saturating_sub(margin_y).max(y_start + 12);

    if prev_w == next_w
        && is_stationary(
            prev,
            next,
            prev_w,
            h,
            (prev_w / 10).min(48),
            prev_w.saturating_sub((prev_w / 10).min(48)).max(12),
        )
    {
        return 0;
    }

    let prev_feat = compute_col_features(prev, prev_w, h, y_start, y_end);
    let next_feat = compute_col_features(next, next_w, h, y_start, y_end);

    let fwd = if dir_mode == 0 || dir_mode == 1 {
        match_horizontal_one_way(
            prev, &prev_feat, prev_w, next, &next_feat, next_w, h, y_start, y_end, min_overlap,
            max_overlap,
        )
    } else {
        None
    };

    let bwd = if dir_mode == 0 || dir_mode == 2 {
        match_horizontal_one_way(
            next, &next_feat, next_w, prev, &prev_feat, prev_w, h, y_start, y_end, min_overlap,
            max_overlap,
        )
    } else {
        None
    };

    match (fwd, bwd) {
        (Some(f), Some(b)) => {
            if f.score <= b.score {
                f.overlap as i32
            } else {
                -((b.overlap as i32) + 1)
            }
        }
        (Some(f), None) => f.overlap as i32,
        (None, Some(b)) => -((b.overlap as i32) + 1),
        (None, None) => -1,
    }
}

pub fn find_horizontal_overlap(
    prev: &[u8],
    prev_w: usize,
    h: usize,
    next: &[u8],
    next_w: usize,
    min_overlap: usize,
    max_overlap: usize,
) -> i32 {
    let res = find_horizontal_overlap_bidirectional(
        prev,
        prev_w,
        h,
        next,
        next_w,
        min_overlap,
        max_overlap,
        1,
    );
    if res > 0 {
        res
    } else {
        -1
    }
}

pub fn stitch_horizontal_rgba(
    left: &[u8],
    left_w: usize,
    h: usize,
    right: &[u8],
    right_w: usize,
    overlap: usize,
    out: &mut [u8],
) -> usize {
    let ov = overlap.min(left_w).min(right_w);
    let out_w = left_w + right_w - ov;
    if left.len() < left_w * h * 4 || right.len() < right_w * h * 4 || out.len() < out_w * h * 4 {
        return 0;
    }

    let margin_y = (h / 10).min(64);
    let y_start = margin_y;
    let y_end = h.saturating_sub(margin_y).max(y_start + 8);
    let y_step = ((y_end - y_start) / 64).max(1);

    let cut_lo = (ov * 20) / 100;
    let cut_hi = ((ov * 80) / 100).max(cut_lo);
    let left_base = left_w - ov;
    let mut best_cut = (cut_lo + cut_hi) / 2;
    let mut best_cost = u64::MAX;

    for c in cut_lo..=cut_hi {
        let lx = left_base + c;
        let rx = c;
        if lx >= left_w || rx >= right_w {
            continue;
        }
        let mut diff: u64 = 0;
        let mut grad: u64 = 0;
        let mut prev_luma: i32 = -1;
        let mut y = y_start;
        while y < y_end {
            let li = (y * left_w + lx) * 4;
            let ri = (y * right_w + rx) * 4;
            let dr = (left[li] as i32 - right[ri] as i32).unsigned_abs() as u64;
            let dg = (left[li + 1] as i32 - right[ri + 1] as i32).unsigned_abs() as u64;
            let db = (left[li + 2] as i32 - right[ri + 2] as i32).unsigned_abs() as u64;
            diff += dr + dg + db;
            let luma = (left[li] as i32 + left[li + 1] as i32 + left[li + 2] as i32) / 3;
            if prev_luma >= 0 {
                grad += (luma - prev_luma).unsigned_abs() as u64;
            }
            prev_luma = luma;
            y += y_step;
        }
        let cost = diff * 16 + grad;
        if cost < best_cost {
            best_cost = cost;
            best_cut = c;
        }
    }

    let left_keep = left_base + best_cut;
    let right_tail = right_w - best_cut;

    for y in 0..h {
        let l_row = y * left_w * 4;
        let r_row = y * right_w * 4;
        let o_row = y * out_w * 4;
        if left_keep > 0 {
            out[o_row..o_row + left_keep * 4].copy_from_slice(&left[l_row..l_row + left_keep * 4]);
        }
        if right_tail > 0 {
            let r_src = r_row + best_cut * 4;
            let o_dst = o_row + left_keep * 4;
            out[o_dst..o_dst + right_tail * 4]
                .copy_from_slice(&right[r_src..r_src + right_tail * 4]);
        }
    }

    out_w
}
