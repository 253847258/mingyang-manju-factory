// 排产运维（明文层）：把失败的渲染归类，并按镜头批量重排。
//
// 不做新的渲染实现：重排直接调用现有公开接口（/api/render/keyframes、/api/render/videos），
// 这样和界面按钮走同一条路，不会出现「看板重试成功、界面还是失败」的双口径。
//
// 口径：
//   · 失败 = shot_renders.status='error'
//   · 同一镜头多次失败只算一次（重排时按 shot_id 去重）
//   · 错误文本归一化（去掉 id/时间/数字），用于归类 Top N
import { all } from './db.js';
import { imageReachable } from './backend-health.js';
import { loadConfig } from './config.js';

const KIND_LABEL = { keyframe: '关键帧', video: '视频' };

function normalizeError(text) {
  return String(text || '未知错误')
    .replace(/[0-9a-f]{8,}/gi, '<id>')
    .replace(/\d+(\.\d+)?/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/** 失败归因：按 类型 / 后端 / 错误 / 集 四个维度汇总。 */
export function failureDigest({ scriptId = null, kind = null, limit = 10 } = {}) {
  const where = ["r.status='error'"];
  const params = [];
  if (scriptId) { where.push('r.script_id=?'); params.push(scriptId); }
  if (kind) { where.push('r.kind=?'); params.push(kind); }
  // 只看「最新一次仍是失败」的镜头：失败后已经补成功的，不算未解决
  where.push('r.rowid = (SELECT MAX(x.rowid) FROM shot_renders x WHERE x.shot_id=r.shot_id AND x.kind=r.kind)');
  // 孤儿失败（镜头已被删/重生成）不算待办：它们没有可重排的对象
  where.push('EXISTS (SELECT 1 FROM shots s WHERE s.id=r.shot_id)');
  const rows = all(`SELECT r.id, r.script_id, r.episode_id, r.shot_id, r.kind, r.backend, r.model, r.error, r.created_at,
                           e.code AS episode_code
                    FROM shot_renders r LEFT JOIN script_episodes e ON e.id=r.episode_id
                    WHERE ${where.join(' AND ')}`, ...params);

  const byKind = {}; const byBackend = {}; const byError = {}; const byEpisode = {};
  const shots = new Set();
  for (const r of rows) {
    const k = r.kind || 'unknown';
    byKind[k] = (byKind[k] || 0) + 1;
    const b = `${r.backend || '未标后端'}${r.model ? ' / ' + r.model : ''}`;
    byBackend[b] = (byBackend[b] || 0) + 1;
    const e = normalizeError(r.error);
    byError[e] = (byError[e] || 0) + 1;
    const ep = r.episode_code || r.episode_id || '未归属集';
    byEpisode[ep] = (byEpisode[ep] || 0) + 1;
    shots.add(r.shot_id);
  }
  const top = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([key, count]) => ({ key, count }));
  const orphanWhere = ["status='error'", 'EXISTS (SELECT 1 FROM shots s WHERE s.id=shot_renders.shot_id) = 0'];
  const orphanParams = [];
  if (scriptId) { orphanWhere.push('script_id=?'); orphanParams.push(scriptId); }
  if (kind) { orphanWhere.push('kind=?'); orphanParams.push(kind); }
  const orphaned = all(`SELECT COUNT(*) AS n FROM shot_renders WHERE ${orphanWhere.join(' AND ')}`, ...orphanParams)[0]?.n || 0;

  return {
    ok: true, scriptId, kind,
    total: rows.length,
    orphaned,
    uniqueShots: shots.size,
    byKind: top(byKind),
    byBackend: top(byBackend),
    byError: top(byError),
    byEpisode: top(byEpisode),
  };
}

function endpointFor(kind) {
  return kind === 'video' ? '/api/render/videos' : '/api/render/keyframes';
}

export function selfBase() {
  try {
    const cfg = loadConfig() || {};
    const port = cfg.server?.port || process.env.PORT || 8788;
    return process.env.FACTORY_SELF_URL || `http://127.0.0.1:${port}`;
  } catch {
    return process.env.FACTORY_SELF_URL || 'http://127.0.0.1:8788';
  }
}

/**
 * 重排失败镜头：按集分组，调用公开渲染接口。
 * dryRun=true 只返回将要提交的 payload，不发请求。
 */
export async function retryFailures({ scriptId = null, kind = 'keyframe', limit = 20, dryRun = false, overwrite = true, force = false } = {}) {
  if (!KIND_LABEL[kind]) throw new Error(`不支持的渲染类型：${kind}`);
  const where = ["status='error'", 'kind=?'];
  const params = [kind];
  if (scriptId) { where.push('script_id=?'); params.push(scriptId); }
  where.push('shot_id NOT IN (SELECT x.shot_id FROM shot_renders x WHERE x.kind=? AND x.status=\'done\')');
  params.push(kind);
  where.push('EXISTS (SELECT 1 FROM shots s WHERE s.id=shot_renders.shot_id)');
  const rows = all(`SELECT shot_id, script_id, episode_id, COALESCE(picked,0) AS picked FROM shot_renders
                    WHERE ${where.join(' AND ')} ORDER BY rowid DESC`, ...params);

  const scopeCodes = new Map(); const blocked = [];
  for (const r of rows) {
    const ep = all('SELECT code, review_status FROM script_episodes WHERE id=?', r.episode_id)[0];
    if (!ep) continue;
    const key = `${r.script_id}|${ep.code}`;
    if (!scopeCodes.has(key)) scopeCodes.set(key, { scriptId: r.script_id, code: ep.code, reviewStatus: ep.review_status || 'draft', shotIds: new Set() });
    scopeCodes.get(key).shotIds.add(r.shot_id);
  }

  const allJobs = [...scopeCodes.values()].map((s) => ({
    endpoint: endpointFor(kind), scriptId: s.scriptId, code: s.code, reviewStatus: s.reviewStatus, shotIds: [...s.shotIds],
  }));
  const jobs = []; const seenBlocked = new Set();
  for (const job of allJobs) {
    // 审核闸门：未通过的集不重排（除非 force），避免看板绕过审核
    if (!force && job.reviewStatus !== 'approved') {
      if (!seenBlocked.has(job.code)) {
        blocked.push({ scriptId: job.scriptId, code: job.code, reviewStatus: job.reviewStatus, reason: `剧本未通过审核（${job.reviewStatus}）`, shots: job.shotIds.length });
        seenBlocked.add(job.code);
      }
      continue;
    }
    jobs.push(job);
  }
  const picked = jobs.slice(0, limit);
  if (dryRun || !picked.length) {
    return { ok: true, kind, dryRun: true, planned: picked.length, shots: picked.reduce((n, j) => n + j.shotIds.length, 0), jobs: picked, blocked };
  }

  // 前置闸门：出图后端不通就别提交（否则只是把失败记录再刷一遍）
  if (kind === 'keyframe' && !force) {
    const health = await imageReachable();
    if (!health.reachable) {
      return {
        ok: true, kind, dryRun: false, planned: 0, blocked,
        paused: true,
        reason: `出图后端不可达（${health.detail.url || '未配置地址'}）：${health.detail.error || '连接失败'}；恢复后再重排，或 force:true 强制提交`,
        results: [],
      };
    }
  }

  const base = selfBase();
  const results = [];
  for (const job of picked) {
    try {
      const res = await fetch(base + job.endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scriptId: job.scriptId, code: job.code, shotIds: job.shotIds, overwrite: overwrite === true, ...(force ? { force: true } : {}) }),
      });
      const json = await res.json().catch(() => null);
      results.push({ code: job.code, status: res.status, jobId: json?.jobId || null, total: json?.total ?? job.shotIds.length, error: res.ok ? null : (json?.error || `HTTP ${res.status}`) });
    } catch (error) {
      results.push({ code: job.code, status: 0, error: error.message || String(error) });
    }
  }
  return {
    ok: true, kind, dryRun: false,
    planned: picked.length,
    blocked,
    accepted: results.filter((r) => r.status === 200 || r.status === 202).length,
    results,
  };
}
