// 订单控制台（明文层）：把订单里的集与真实生产数据对上。
//
// 为什么单独做：production_order_episodes 只有 code/status/shot_total/shot_done（上游回写），
// 界面要看「这集出到哪一步、成片有没有、能不能点渲染」，必须 join 真实镜头/渲染/成片。
//
// 口径：
//   · 集 → script_episodes：按 order.project_id + code 匹配；同集号多行时取「渲染最多」的那行
//   · 关键帧/视频完成数 = shot_renders status='done'（按该 script_episode 的镜头统计）
//   · 成片 = episode_films 里该集最新一条（按 rowid）
//   · 同步进度：shot_total/done 回写 production_order_episodes，成片存在则 status=done
import { all, get, run } from './db.js';
import { ensureOrderSchema, getOrder, upsertEpisode } from './production-order.js';

function scriptEpisodeOf(scriptId, code) {
  const rows = all('SELECT id FROM script_episodes WHERE script_id=? AND code=? ORDER BY rowid', scriptId, code);
  if (!rows.length) return null;
  let best = null; let bestScore = -1;
  for (const r of rows) {
    // 渲染权重高，但有成片/镜头的行也要优先（避免撞号时选到空壳）
    const renders = get('SELECT COUNT(*) AS n FROM shot_renders WHERE episode_id=?', r.id)?.n || 0;
    const films = get('SELECT COUNT(*) AS n FROM episode_films WHERE episode_id=?', r.id)?.n || 0;
    const score = renders * 10 + films * 5;
    if (score > bestScore) { best = r.id; bestScore = score; }
  }
  return best;
}

/** 订单逐集真实进度（只读）。 */
export function orderEpisodes(orderId) {
  ensureOrderSchema();
  const order = getOrder(orderId);
  if (!order) throw new Error(`订单不存在：${orderId}`);
  const rows = all('SELECT * FROM production_order_episodes WHERE order_id=? ORDER BY code', orderId);
  const episodes = rows.map((r) => {
    const epId = scriptEpisodeOf(order.project_id, r.code);
    let shots = 0; let keyframes = 0; let videos = 0; let film = null;
    if (epId) {
      shots = get('SELECT COUNT(*) AS n FROM shots WHERE episode_id=?', epId)?.n || 0;
      keyframes = get("SELECT COUNT(DISTINCT shot_id) AS n FROM shot_renders WHERE episode_id=? AND kind='keyframe' AND status='done'", epId)?.n || 0;
      videos = get("SELECT COUNT(DISTINCT shot_id) AS n FROM shot_renders WHERE episode_id=? AND kind='video' AND status='done'", epId)?.n || 0;
      const f = get('SELECT id, file_path, status, duration FROM episode_films WHERE episode_id=? ORDER BY rowid DESC LIMIT 1', epId);
      if (f) film = { id: f.id, file: f.file_path, status: f.status, duration: f.duration };
    }
    const stage = !epId ? 'no-episode' : (film ? 'filmed' : videos > 0 ? 'video' : keyframes > 0 ? 'keyframe' : 'empty');
    return {
      code: r.code,
      orderStatus: r.status,
      scriptEpisodeId: epId,
      shots, keyframes, videos, film, stage,
      shotTotal: Number(r.shot_total) || 0,
      shotDone: Number(r.shot_done) || 0,
      updatedAt: r.updated_at,
    };
  });
  return { ok: true, orderId, projectId: order.project_id, title: order.title, episodes };
}

/** 用真实数据回写订单集进度。 */
export function syncOrderProgress(orderId) {
  const view = orderEpisodes(orderId);
  const updated = [];
  for (const e of view.episodes) {
    const done = Math.min(e.shots, Math.max(e.videos, e.keyframes));
    let status = e.film ? 'done' : (e.videos > 0 || e.keyframes > 0) ? 'running' : 'pending';
    if (e.shots > 0 && done >= e.shots && !e.film) status = 'rendered';
    upsertEpisode({ orderId, code: e.code, status, shotTotal: e.shots, shotDone: done });
    updated.push({ code: e.code, status, shotTotal: e.shots, shotDone: done, film: Boolean(e.film) });
  }
  return { ok: true, orderId, updated };
}
