// 配音选角 HTTP 面（明文层）
import { badRequest } from '../http.js';
import { VOICE_CATALOG, assignVoices, voiceReadiness } from '../voice-cast.js';

const route = (label, handler) => async (ctx) => {
  try { await handler(ctx); } catch (error) {
    if (error?.status) throw error;
    throw badRequest(`${label}：${error.message || error}`);
  }
};

export function registerVoiceRoutes(app) {
  app.get('/api/voice/catalog', route('读取音色表失败', async (ctx) => {
    ctx.json({ ok: true, voices: VOICE_CATALOG });
  }));

  app.post('/api/voice/assign', route('分配音色失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    ctx.json(assignVoices({ actorIds: Array.isArray(body.actorIds) ? body.actorIds : null, overwrite: body.overwrite === true }));
  }));

  app.get('/api/voice/readiness', route('读取配音就绪度失败', async (ctx) => {
    const scriptId = ctx.query?.script || null;
    const code = ctx.query?.code || ctx.query?.episode || null;
    if (!scriptId || !code) throw badRequest('需要 script 与 code 参数');
    ctx.json(voiceReadiness({ scriptId, code }));
  }));
}
