// 占位产物闸门（明文层）：调试卡/本地推拉不能当成交付物。
//
// 判定：
//   · 占位后端 = placeholder / mock（本地 Ken Burns 记 placeholder，同样不算真实镜头）
//   · 一集合格 = 每个镜头都有「非占位」关键帧 + 非占位视频
//   · 成片合格 = episode_films.backend 非占位 且 该集镜头合格
import { all, get } from './db.js';

export const FAKE_BACKENDS = new Set(['placeholder', 'mock']);

export function isFakeBackend(backend) {
  return FAKE_BACKENDS.has(String(backend || '').toLowerCase());
}

export function qualityOfEpisode({ episodeId }) {
  if (!episodeId) return { ok: false, reason: '缺少 episodeId', shots: 0 };
  const shots = get('SELECT COUNT(*) AS n FROM shots WHERE episode_id=?', episodeId)?.n || 0;
  const realKf = get("SELECT COUNT(DISTINCT shot_id) AS n FROM shot_renders WHERE episode_id=? AND kind='keyframe' AND status='done' AND COALESCE(backend,'') NOT IN ('placeholder','mock')", episodeId)?.n || 0;
  const realVid = get("SELECT COUNT(DISTINCT shot_id) AS n FROM shot_renders WHERE episode_id=? AND kind='video' AND status='done' AND COALESCE(backend,'') NOT IN ('placeholder','mock')", episodeId)?.n || 0;
  const anyKf = get("SELECT COUNT(DISTINCT shot_id) AS n FROM shot_renders WHERE episode_id=? AND kind='keyframe' AND status='done'", episodeId)?.n || 0;
  const anyVid = get("SELECT COUNT(DISTINCT shot_id) AS n FROM shot_renders WHERE episode_id=? AND kind='video' AND status='done'", episodeId)?.n || 0;
  const ok = shots > 0 && realKf >= shots && realVid >= shots;
  const missing = [];
  if (!ok) {
    if (realKf < shots) missing.push(`真实关键帧 ${realKf}/${shots}`);
    if (realVid < shots) missing.push(`真实视频 ${realVid}/${shots}`);
    if (anyKf > realKf) missing.push(`占位关键帧 ${anyKf - realKf} 镜`);
    if (anyVid > realVid) missing.push(`占位视频 ${anyVid - realVid} 镜`);
  }
  return { ok, shots, realKf, realVid, anyKf, anyVid, missing };
}

/** 成片是否可交付：backend 非占位 + 该集镜头合格。 */
export function qualityOfFilm({ filmId }) {
  const f = get('SELECT id, episode_id, code, backend, status, file_path FROM episode_films WHERE id=?', filmId);
  if (!f) return { ok: false, reason: `成片不存在：${filmId}` };
  const ep = qualityOfEpisode({ episodeId: f.episode_id });
  const reasons = [];
  if (isFakeBackend(f.backend)) reasons.push(`成片后端为 ${f.backend}（占位产物）`);
  if (!ep.ok) reasons.push(`镜头未全部真实：${ep.missing.join('；')}`);
  return {
    ok: reasons.length === 0,
    filmId: f.id, code: f.code, backend: f.backend,
    episode: ep, reasons,
  };
}

/** 订单级：逐集给出「可交付 / 不可交付 + 原因」。 */
export function qualityOfOrder({ orderId, episodes = [] }) {
  const results = episodes.map((e) => {
    if (!e.film?.id) return { code: e.code, ok: false, skipped: true, reasons: ['未合成'] };
    const q = qualityOfFilm({ filmId: e.film.id });
    return { code: e.code, filmId: e.film.id, ok: q.ok, reasons: q.reasons, backend: q.backend, episode: q.episode };
  });
  return { ok: results.every((r) => r.ok), results };
}
