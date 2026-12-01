// 排产运维 HTTP 面（明文层）
import { badRequest } from '../http.js';
import { failureDigest, retryFailures } from '../render-ops.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerRenderOpsRoutes(app) {
  app.get('/api/render-ops/digest', route('读取失败归因失败', async (ctx) => {
    ctx.json(failureDigest({
      scriptId: ctx.query?.script || null,
      kind: ctx.query?.kind || null,
      limit: Number(ctx.query?.limit) || 10,
    }));
  }));

  app.post('/api/render-ops/retry', route('重排失败镜头失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    const result = await retryFailures({
      scriptId: body.scriptId || null,
      kind: body.kind || 'keyframe',
      limit: Number(body.limit) || 20,
      dryRun: body.dryRun === true,
      overwrite: body.overwrite !== false,
      force: body.force === true,
    });
    ctx.json(result);
  }));
}
