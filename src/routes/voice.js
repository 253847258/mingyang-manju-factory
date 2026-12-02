// 配音选角 HTTP 面（明文层）
import { badRequest } from '../http.js';
import { VOICE_CATALOG, assignVoices, setActorVoice, voiceReadiness } from '../voice-cast.js';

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

  // 单角色改音色：body = { voiceId }
  app.put('/api/voice/actor/:id', route('修改演员音色失败', async (ctx) => {
    const body = (await ctx.body()) || {};
    if (!body.voiceId) throw badRequest('需要 voiceId 参数');
    ctx.json(setActorVoice(ctx.params?.id, body.voiceId));
  }));

  app.get('/api/voice/readiness', route('读取配音就绪度失败', async (ctx) => {
    const scriptId = ctx.query?.script || null;
    const code = ctx.query?.code || ctx.query?.episode || null;
    if (!scriptId || !code) throw badRequest('需要 script 与 code 参数');
    ctx.json(voiceReadiness({ scriptId, code }));
  }));
}
