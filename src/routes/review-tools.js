// 批量审核 HTTP 面（明文层）
import { badRequest } from '../http.js';
import { batchReviewEpisodes, reviewOverviewAll } from '../review-tools.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerReviewToolsRoutes(app) {
  app.get('/api/scripts/:id/review-overview', route('读取审核总览失败', async (ctx) => {
    ctx.json(reviewOverviewAll(ctx.params.id));
  }));

  app.post('/api/scripts/:id/review-episodes', route('批量审核失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    ctx.json(batchReviewEpisodes(ctx.params.id, {
      codes: Array.isArray(body.codes) ? body.codes : [],
      status: body.status || 'approved',
      reviewer: body.reviewer || '',
      note: body.note || '',
      onlyDraft: body.onlyDraft !== false,
      withShots: body.withShots === true,
    }));
  }));
}
