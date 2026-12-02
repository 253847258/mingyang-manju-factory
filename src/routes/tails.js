// 尾帧 HTTP 面（明文层）
import { badRequest } from '../http.js';
import { linkTailFrames, tailReadiness } from '../tail-frames.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerTailRoutes(app) {
  app.get('/api/tails/readiness', route('读取尾帧就绪度失败', async (ctx) => {
    const scriptId = ctx.query?.script || null;
    if (!scriptId) throw badRequest('需要 script 参数');
    ctx.json(tailReadiness({ scriptId, code: ctx.query?.code || null }));
  }));

  app.post('/api/tails/link', route('补尾帧失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    const scriptId = body.scriptId || body.script || null;
    if (!scriptId) throw badRequest('需要 scriptId');
    ctx.json(linkTailFrames({
      scriptId,
      code: body.code || null,
      codes: body.codes ?? null, // 多集：数组（或逗号串）一次补；为空沿用 code/全剧本
      overwrite: body.overwrite === true,
      sameSceneOnly: body.sameSceneOnly === true,
    }));
  }));
}
