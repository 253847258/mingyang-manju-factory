// 后端健康检查 HTTP 面（明文层）
import { badRequest } from '../http.js';
import { checkBackends } from '../backend-health.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerBackendHealthRoutes(app) {
  app.get('/api/health/backends', route('后端健康检查失败', async (ctx) => {
    ctx.json(await checkBackends({ force: ctx.query?.force === '1' || ctx.query?.force === 'true', timeoutMs: Number(ctx.query?.timeout) || 2500 }));
  }));
}
