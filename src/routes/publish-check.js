// 发布前检查 HTTP 面（明文层）
import { badRequest } from '../http.js';
import { checkOrder, checkFilm, recentFilms, PLATFORMS } from '../publish-check.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerPublishCheckRoutes(app) {
  app.get('/api/publish/platforms', route('读取平台规则失败', async (ctx) => {
    ctx.json({ ok: true, platforms: Object.entries(PLATFORMS).map(([id, p]) => ({ id, ...p })) });
  }));

  app.get('/api/publish/films', route('读取成片列表失败', async (ctx) => {
    ctx.json({ ok: true, films: recentFilms({ limit: Number(ctx.query?.limit) || 20 }) });
  }));

  app.get('/api/publish/check-order', route('检查订单成片失败', async (ctx) => {
    ctx.json(checkOrder({ orderId: ctx.query?.order, platform: ctx.query?.platform || 'douyin' }));
  }));

  app.get('/api/publish/check', route('检查成片失败', async (ctx) => {
    ctx.json(checkFilm({ filmId: ctx.query?.film || null, file: ctx.query?.file || null, platform: ctx.query?.platform || 'douyin' }));
  }));
}
