// 订单控制台 HTTP 面（明文层）
import { badRequest } from '../http.js';
import { orderEpisodes, syncOrderProgress } from '../order-console.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerOrderConsoleRoutes(app) {
  app.get('/api/orders/:id/episodes', route('读取订单集进度失败', async (ctx) => {
    ctx.json(orderEpisodes(ctx.params.id));
  }));

  app.post('/api/orders/:id/sync-progress', route('同步订单进度失败', async (ctx) => {
    ctx.json(syncOrderProgress(ctx.params.id));
  }));
}
