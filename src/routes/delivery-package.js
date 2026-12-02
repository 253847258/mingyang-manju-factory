// 交付包 HTTP 面（明文层）
import { badRequest } from '../http.js';
import { planDelivery, buildDelivery } from '../delivery-package.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerDeliveryPackageRoutes(app) {
  app.get('/api/orders/:id/delivery/preview', route('读取交付预览失败', async (ctx) => {
    ctx.json(planDelivery({ orderId: ctx.params.id }));
  }));

  app.post('/api/orders/:id/delivery/build', route('生成交付包失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    ctx.json(buildDelivery({ orderId: ctx.params.id, markup: Number(body.markup) || 0 }));
  }));
}
