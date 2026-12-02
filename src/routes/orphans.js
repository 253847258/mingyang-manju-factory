// 孤儿渲染维护面（明文层，默认只读）
import { badRequest } from '../http.js';
import { scanOrphans, applyOrphanSweep } from '../orphan-sweep.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerOrphanRoutes(app) {
  app.get('/api/maintenance/orphans', route('盘点孤儿渲染失败', async (ctx) => {
    ctx.json(scanOrphans({ limit: Number(ctx.query?.limit) || 20 }));
  }));

  app.post('/api/maintenance/orphans/apply', route('清理孤儿渲染失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    ctx.json(applyOrphanSweep({ confirm: body.confirm || '', deleteFiles: body.deleteFiles !== false }));
  }));
}
