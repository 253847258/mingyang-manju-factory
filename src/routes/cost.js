// 成本台账 HTTP 面（明文层）：对账 + 汇总 + 明细。
// 业务：出图/视频/成片完成后把花费落进 cost_ledger；这里是唯一的对外查询口。
import { badRequest } from '../http.js';
import { all } from '../db.js';
import { syncCosts, costSummary } from '../cost-sync.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerCostRoutes(app) {
  app.post('/api/cost/sync', route('成本对账失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    ctx.json(syncCosts({ dryRun: body.dryRun === true }));
  }));

  app.get('/api/cost/summary', route('读取成本汇总失败', async (ctx) => {
    const projectId = ctx.query?.project || ctx.query?.script || null;
    const episodeId = ctx.query?.episode || null;
    ctx.json(costSummary({ projectId, episodeId }));
  }));

  app.get('/api/cost/ledger', route('读取成本明细失败', async (ctx) => {
    const limit = Math.min(500, Math.max(1, Number(ctx.query?.limit) || 100));
    const where = [];
    const params = [];
    if (ctx.query?.project) { where.push('project_id = ?'); params.push(ctx.query.project); }
    if (ctx.query?.episode) { where.push('episode_id = ?'); params.push(ctx.query.episode); }
    if (ctx.query?.stage) { where.push('stage = ?'); params.push(ctx.query.stage); }
    const rows = all(
      `SELECT id, project_id, episode_id, stage, amount, currency, meta, created_at
       FROM cost_ledger ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY rowid DESC LIMIT ${limit}`, ...params,
    );
    ctx.json({ ok: true, count: rows.length, rows });
  }));
}
