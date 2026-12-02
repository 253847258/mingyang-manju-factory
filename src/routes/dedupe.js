// 撞号清理 HTTP 面（明文层，默认只读）
import { badRequest } from '../http.js';
import { scanDuplicates, exportPlan, applyPlan, planMarkdown } from '../dedupe-episodes.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerDedupeRoutes(app) {
  app.get('/api/scripts/:id/duplicates', route('读取撞号方案失败', async (ctx) => {
    ctx.json(scanDuplicates({ scriptId: ctx.params.id }));
  }));

  app.get('/api/scripts/:id/duplicates.md', route('导出撞号方案失败', async (ctx) => {
    const text = planMarkdown({ scriptId: ctx.params.id });
    ctx.res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'content-length': Buffer.byteLength(text) });
    ctx.res.end(text);
  }));

  app.get('/api/scripts/:id/duplicates.json', route('导出撞号 JSON 失败', async (ctx) => {
    ctx.json(exportPlan({ scriptId: ctx.params.id }));
  }));

  // 写操作：必须显式 confirm:"DELETE"；默认只删无资产重复行
  app.post('/api/scripts/:id/duplicates/apply', route('执行撞号清理失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    ctx.json(applyPlan({ scriptId: ctx.params.id, onlyEmpty: body.onlyEmpty !== false, confirm: body.confirm || '' }));
  }));
}
