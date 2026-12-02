// 尾帧闭环（明文层）：给镜头补「尾帧」，供首尾帧视频（i2v）衔接用。
//
// 默认策略 next-keyframe（剪辑衔接型，零模型成本）：
//   本镜尾帧 = 同一集下一镜的已完成关键帧。用于「这一镜结束 → 下一镜开始」的连续运动。
//   同场（scene_no 相同）优先；跨场也允许（剪接点本来就允许硬切），可用 sameSceneOnly 限制。
// 末镜没有下一镜 → 不补（需要模型生成终点帧，等 image 后端的「尾帧」能力）。
//
// 数据：写 shots.tail_image（file_path）；不覆盖已有值（overwrite=true 才重写）。
import { all, get, run } from './db.js';

function keyframeOf(shotId) {
  const rows = all(
    "SELECT id, file_path FROM shot_renders WHERE shot_id=? AND kind='keyframe' AND status='done' AND file_path IS NOT NULL AND file_path<>'' ORDER BY picked DESC, rowid DESC LIMIT 1",
    shotId,
  );
  return rows[0] || null;
}

/** 把 codes 入参收敛成去重、去空白的集号数组；无有效值返回 null（沿用单集/全剧本）。 */
function normalizeCodes(codes) {
  const raw = Array.isArray(codes) ? codes : (typeof codes === 'string' ? codes.split(',') : []);
  const list = [...new Set(raw.map((c) => String(c ?? '').trim()).filter(Boolean))];
  return list.length ? list : null;
}

/**
 * 给一集、多集或整剧本补尾帧。
 * codes 非空时按多集一次补（优先于 code）；codes 为空/未传时沿用 code（单集）或整剧本。
 * 多集请求里出现未知集号 → 整批报错且不写库（先校验后写入，避免半套结果）。
 */
export function linkTailFrames({ scriptId, code = null, codes = null, overwrite = false, sameSceneOnly = false } = {}) {
  const wanted = normalizeCodes(codes);
  const eps = wanted
    ? all(`SELECT id, code, season, episode FROM script_episodes WHERE script_id=? AND code IN (${wanted.map(() => '?').join(',')}) ORDER BY season, episode`, scriptId, ...wanted)
    : code
      ? all('SELECT id, code, season, episode FROM script_episodes WHERE script_id=? AND code=? ORDER BY season, episode', scriptId, code)
      : all('SELECT id, code, season, episode FROM script_episodes WHERE script_id=? ORDER BY season, episode', scriptId);
  if (!eps.length) throw new Error(`没有找到剧集：${scriptId}${wanted ? '/' + wanted.join('、') : code ? '/' + code : ''}`);
  if (wanted) {
    const found = new Set(eps.map((ep) => ep.code));
    const unknown = wanted.filter((c) => !found.has(c));
    if (unknown.length) throw new Error(`未知剧集：${scriptId}/${unknown.join('、')}`);
  }

  const linked = []; const skipped = []; const missing = [];
  const perCode = new Map();
  const bucket = (epCode) => {
    if (!perCode.has(epCode)) perCode.set(epCode, { code: epCode, shots: 0, linked: 0, skipped: 0, missing: 0 });
    return perCode.get(epCode);
  };
  for (const ep of eps) {
    const shots = all('SELECT id, idx, scene_no, tail_image FROM shots WHERE episode_id=? ORDER BY idx', ep.id);
    const stat = bucket(ep.code);
    stat.shots += shots.length;
    const frames = new Map(shots.map((s) => [s.id, keyframeOf(s.id)]));
    shots.forEach((shot, i) => {
      const next = shots[i + 1] || null;
      const here = frames.get(shot.id);
      if (!here) { missing.push({ code: ep.code, shotId: shot.id, why: '本镜没有已完成关键帧' }); stat.missing += 1; return; }
      if (!next) { missing.push({ code: ep.code, shotId: shot.id, why: '末镜无下一镜（需要模型生成终点帧）' }); stat.missing += 1; return; }
      const there = frames.get(next.id);
      if (!there) { missing.push({ code: ep.code, shotId: shot.id, why: `下一镜 ${next.id} 没有关键帧` }); stat.missing += 1; return; }
      if (sameSceneOnly && Number(shot.scene_no || 0) !== Number(next.scene_no || 0)) {
        skipped.push({ code: ep.code, shotId: shot.id, why: '跨场，按设置跳过' }); stat.skipped += 1; return;
      }
      if (String(shot.tail_image || '').trim() && !overwrite) {
        skipped.push({ code: ep.code, shotId: shot.id, why: '已有尾帧' }); stat.skipped += 1; return;
      }
      run('UPDATE shots SET tail_image=? WHERE id=?', there.file_path, shot.id);
      linked.push({ code: ep.code, shotId: shot.id, tailImage: there.file_path, fromShot: next.id });
      stat.linked += 1;
    });
  }
  const episodes = [...perCode.values()];
  return {
    ok: true, scriptId,
    code: wanted ? null : code,
    codes: wanted || (code ? [code] : null),
    mode: 'next-keyframe',
    linked, skipped, missing,
    counts: { linked: linked.length, skipped: skipped.length, missing: missing.length, episodes: episodes.length },
    episodes,
    summary: {
      episodes: episodes.length,
      linked: linked.length, skipped: skipped.length, missing: missing.length,
      byCode: Object.fromEntries(episodes.map((ep) => [ep.code, ep])),
    },
  };
}

/** 尾帧就绪度：多少镜有首帧、多少镜有尾帧、还缺多少。 */
export function tailReadiness({ scriptId, code = null } = {}) {
  const where = code ? 'AND e.code=?' : '';
  const params = code ? [scriptId, code] : [scriptId];
  const rows = all(`SELECT s.id, s.idx, s.tail_image, e.code,
      (SELECT COUNT(*) FROM shot_renders r WHERE r.shot_id=s.id AND r.kind='keyframe' AND r.status='done') AS keyframes
    FROM shots s JOIN script_episodes e ON e.id=s.episode_id
    WHERE e.script_id=? ${where} ORDER BY e.season, e.episode, s.idx`, ...params);
  const perEpisode = new Map();
  for (const r of rows) {
    const st = perEpisode.get(r.code) || { code: r.code, shots: 0, withKeyframe: 0, withTail: 0 };
    st.shots += 1;
    if (Number(r.keyframes) > 0) st.withKeyframe += 1;
    if (String(r.tail_image || '').trim()) st.withTail += 1;
    perEpisode.set(r.code, st);
  }
  const episodes = [...perEpisode.values()];
  const missingTail = rows.filter((r) => Number(r.keyframes) > 0 && !String(r.tail_image || '').trim()).length;
  return {
    ok: true, scriptId, code,
    shots: rows.length,
    withKeyframe: rows.filter((r) => Number(r.keyframes) > 0).length,
    withTail: rows.filter((r) => String(r.tail_image || '').trim()).length,
    missingTail,
    episodes,
  };
}
