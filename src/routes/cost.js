// 成本台账 HTTP 面（明文层）：对账 + 汇总 + 明细。
// 业务：出图/视频/成片完成后把花费落进 cost_ledger；这里是唯一的对外查询口。
import { badRequest } from '../http.js';
import { all } from '../db.js';
import { syncCosts, costSummary } from '../cost-sync.js';
import { quoteOrder, persistQuote, orderCodes } from '../order-quote.js';
import { get } from '../db.js';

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
    // 新增过滤：同名 query 透传给 costSummary（scriptId 按剧本、from/to 按入账时间）
    const scriptId = ctx.query?.scriptId || ctx.query?.script_id || null;
    const from = ctx.query?.from || null;
    const to = ctx.query?.to || null;
    ctx.json(costSummary({ projectId, episodeId, scriptId, from, to }));
  }));

  // 报价：不绑定订单也能算（给客户先出个价）
  app.get('/api/orders/quote', route('订单报价失败', async (ctx) => {
    const scriptId = ctx.query?.script || ctx.query?.project || null;
    const codes = String(ctx.query?.codes || ctx.query?.episodes || '').split(',').map((x) => x.trim()).filter(Boolean);
    const markup = Number(ctx.query?.markup) || 0;
    ctx.json(quoteOrder({ scriptId, codes, markup, includeVideo: ctx.query?.video !== '0' }));
  }));

  // 报价并写回订单（quote_total / quote_json / cost_spent）
  app.post('/api/orders/:id/quote', route('订单报价失败', async (ctx) => {
    const order = get('SELECT * FROM production_orders WHERE id=?', ctx.params.id);
    if (!order) throw badRequest(`订单不存在：${ctx.params.id}`);
    const body = (await ctx.body()) || {};
    const codes = Array.isArray(body.codes) && body.codes.length ? body.codes : orderCodes(order.id);
    const quote = quoteOrder({
      scriptId: body.scriptId || order.project_id,
      codes,
      unit: body.unit || {},
      markup: Number(body.markup) || 0,
      includeVideo: body.includeVideo !== false,
    });
    const saved = body.persist === false ? null : persistQuote(order.id, quote);
    ctx.json({ ok: true, quote, saved: saved ? { id: saved.id, quoteTotal: saved.quote_total, costSpent: saved.cost_spent } : null });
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
