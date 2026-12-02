// 成本台账同步（明文层）：把已完成的渲染/成片换算成钱，写进 cost_ledger。
//
// 为什么需要它：出图/视频任务完成后，混淆层的任务队列不会记账 —— cost_ledger 长期是 0 行，
// 「这一集花了多少钱」「订单怎么报价」就没有数据基础。这里做幂等对账：
//   · 数据源：shot_renders（status=done）+ episode_films（status=done）
//   · 单价：config.billing（image.perCall / video.perSecond / video.perCall），按 backend 区分
//   · 幂等：meta.renderId / meta.filmId 已入账的跳过，可重复调用
//   · 占位产物（backend 含 placeholder）也记一行，金额 0 并标 placeholder=true，
//     这样「跑了多少镜头」和「花了多少钱」两件事都能看见
import { all } from './db.js';
import { loadConfig } from './config.js';
import { ensureCostSchema, recordCost } from './cost-ledger.js';

function billingOf() {
  let cfg = {};
  try { cfg = loadConfig() || {}; } catch { cfg = {}; }
  const b = cfg.billing || {};
  // 0 / 缺失都按「未配置」处理：离线配置里 billing 可能整段为空，不能因此把成本记成 0
  const pick = (v, fallback) => (Number(v) > 0 ? Number(v) : fallback);
  return {
    currency: b.currency || 'CNY',
    imagePerCall: pick(b.image?.perCall, 0.08),
    videoPerSecond: pick(b.video?.perSecond, 0.25),
    videoPerCall: pick(b.video?.perCall, 0.5),
    ttsPerKChars: Number(b.ttsPerKChars) || 0,
  };
}

function isPlaceholder(backend) {
  // 占位 / 本地合成都不产生模型费用：placeholder 是假产物，ffmpeg 是本地剪辑（只烧 CPU）
  return /placeholder|local|mock|ffmpeg/i.test(String(backend || ''));
}

function existingKeys() {
  const rows = all("SELECT meta FROM cost_ledger WHERE meta IS NOT NULL");
  const renderIds = new Set();
  const filmIds = new Set();
  for (const row of rows) {
    try {
      const meta = JSON.parse(row.meta);
      if (meta?.renderId) renderIds.add(String(meta.renderId));
      if (meta?.filmId) filmIds.add(String(meta.filmId));
    } catch { /* 非 JSON 的历史行忽略 */ }
  }
  return { renderIds, filmIds };
}

function videoAmount(seconds, price) {
  const s = Number(seconds) || 0;
  if (!s) return price.videoPerCall;
  return Math.round((s * price.videoPerSecond + Number.EPSILON) * 1e6) / 1e6;
}

/** 对账一次；返回本次新增/跳过的条数与金额。 */
export function syncCosts({ dryRun = false } = {}) {
  ensureCostSchema();
  const price = billingOf();
  const { renderIds, filmIds } = existingKeys();

  const renders = all(`SELECT r.id, r.script_id, r.episode_id, r.shot_id, r.kind, r.duration, r.backend, r.model, r.status
                       FROM shot_renders r WHERE r.status='done'`);
  let renderAdded = 0; let renderSkipped = 0; let renderAmount = 0;
  for (const r of renders) {
    if (renderIds.has(String(r.id))) { renderSkipped++; continue; }
    const placeholder = isPlaceholder(r.backend);
    const isVideo = String(r.kind || '').toLowerCase() === 'video';
    const amount = placeholder ? 0 : (isVideo ? videoAmount(r.duration, price) : price.imagePerCall);
    if (!dryRun) {
      recordCost({
        projectId: r.script_id || 'UNKNOWN',
        episodeId: r.episode_id || null,
        stage: isVideo ? 'video' : (r.kind || 'keyframe'),
        amount,
        currency: price.currency,
        meta: { renderId: r.id, shotId: r.shot_id, backend: r.backend || '', model: r.model || '', placeholder },
      });
    }
    renderAdded++; renderAmount += amount;
  }

  const films = all(`SELECT id, script_id, episode_id, code, duration, backend, status FROM episode_films WHERE status='done'`);
  let filmAdded = 0; let filmSkipped = 0; let filmAmount = 0;
  for (const f of films) {
    if (filmIds.has(String(f.id))) { filmSkipped++; continue; }
    const placeholder = isPlaceholder(f.backend);
    const amount = placeholder ? 0 : videoAmount(f.duration, price);
    if (!dryRun) {
      recordCost({
        projectId: f.script_id || 'UNKNOWN',
        episodeId: f.episode_id || null,
        stage: 'film',
        amount,
        currency: price.currency,
        meta: { filmId: f.id, code: f.code, backend: f.backend || '', placeholder },
      });
    }
    filmAdded++; filmAmount += amount;
  }

  return {
    ok: true,
    dryRun,
    renders: { scanned: renders.length, added: renderAdded, skipped: renderSkipped, amount: Math.round(renderAmount * 1e6) / 1e6 },
    films: { scanned: films.length, added: filmAdded, skipped: filmSkipped, amount: Math.round(filmAmount * 1e6) / 1e6 },
    totalAdded: Math.round((renderAmount + filmAmount) * 1e6) / 1e6,
    currency: price.currency,
  };
}

// 剧本/时间列在不同版本的库里叫法不同：本项目 cost_ledger 是 project_id / created_at
//（recordCost 把 script_id 写进 project_id），外部老库可能是 script_id / at。按实际列取。
function costColumns() {
  let names = new Set();
  try { names = new Set(all('PRAGMA table_info(cost_ledger)').map((c) => c.name)); } catch { /* 探不到就按本项目口径 */ }
  return {
    script: names.has('script_id') ? 'script_id' : 'project_id',
    at: names.has('at') ? 'at' : 'created_at',
  };
}

// 纯日期补成当天边界：from 取 00:00:00.000，to 取 23:59:59.999（否则 to=2026-01-01 会漏掉当天）。
function normalizeTimeBound(value, { endOfDay = false } = {}) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
  const iso = dateOnly ? `${text}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z` : text;
  if (Number.isNaN(Date.parse(iso))) throw new Error(`时间过滤格式不正确：${text}`);
  return iso;
}

/**
 * 成本汇总：按阶段 + 按集 + 合计。
 * scope：projectId(script_id) / episodeId 为旧口径；scriptId / from / to 为新增可选过滤。
 * 不传新过滤时 SQL 与返回结构与旧版完全一致。
 */
export function costSummary({ projectId = null, episodeId = null, scriptId = null, from = null, to = null } = {}) {
  ensureCostSchema();
  const where = [];
  const params = [];
  if (projectId) { where.push('project_id = ?'); params.push(projectId); }
  if (episodeId) { where.push('episode_id = ?'); params.push(episodeId); }
  const normalizedScriptId = scriptId === null || scriptId === undefined ? null : (String(scriptId).trim() || null);
  const fromAt = normalizeTimeBound(from);
  const toAt = normalizeTimeBound(to, { endOfDay: true });
  if (normalizedScriptId || fromAt || toAt) {
    const cols = costColumns();
    if (normalizedScriptId) { where.push(`${cols.script} = ?`); params.push(normalizedScriptId); }
    if (fromAt) { where.push(`${cols.at} >= ?`); params.push(fromAt); }
    if (toAt) { where.push(`${cols.at} <= ?`); params.push(toAt); }
  }
  const sql = `SELECT stage, currency, COUNT(*) AS rows, SUM(amount) AS amount
               FROM cost_ledger ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               GROUP BY stage, currency ORDER BY amount DESC`;
  const byStage = all(sql, ...params).map((r) => ({
    stage: r.stage, currency: r.currency, rows: Number(r.rows) || 0,
    amount: Math.round((Number(r.amount) || 0) * 1e6) / 1e6,
  }));
  const byEpisode = all(
    `SELECT episode_id, currency, COUNT(*) AS rows, SUM(amount) AS amount
     FROM cost_ledger ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     GROUP BY episode_id, currency ORDER BY amount DESC LIMIT 50`, ...params,
  ).map((r) => ({
    episodeId: r.episode_id || null, currency: r.currency, rows: Number(r.rows) || 0,
    amount: Math.round((Number(r.amount) || 0) * 1e6) / 1e6,
  }));
  const total = byStage.filter((x) => x.currency === (byStage[0]?.currency || 'CNY'))
    .reduce((n, x) => n + x.amount, 0);
  // 旧口径保持 {projectId, episodeId}；新过滤只在传入时出现，避免无参数输出变化。
  const scope = { projectId, episodeId };
  if (normalizedScriptId) scope.scriptId = normalizedScriptId;
  if (fromAt) scope.from = fromAt;
  if (toAt) scope.to = toAt;
  return {
    ok: true,
    scope,
    total: Math.round(total * 1e6) / 1e6,
    currency: byStage[0]?.currency || 'CNY',
    byStage,
    byEpisode,
  };
}
