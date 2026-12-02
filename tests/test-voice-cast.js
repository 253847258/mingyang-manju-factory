// 配音选角与就绪度自测
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-voice-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
// 用一个带 generic TTS 的临时配置，验证「后端就绪」分支
const CFG = path.join(os.tmpdir(), `test-voice-cfg-${RANDOM}.json`);
fs.writeFileSync(CFG, JSON.stringify({ tts: { backend: 'generic', generic: { url: 'http://127.0.0.1:9/tts' } }, billing: {} }));
process.env.FACTORY_CONFIG = CFG;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate, run, get, all } = await import('../src/db.js');
const { assignVoices, setActorVoice, voiceReadiness, VOICE_CATALOG, ensureVoiceSchema } = await import('../src/voice-cast.js');
const { registerVoiceRoutes } = await import('../src/routes/voice.js');

migrate();
let pass = 0; let fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}  ${extra}`); } };

console.log(`=== 配音选角自测 · DB=${DB} ===`);
ensureVoiceSchema();
const now = new Date().toISOString();
run("INSERT INTO actors(id, name, gender, role_type, created_at, updated_at) VALUES('C-V1','林知夏','female','女主',?,?)", now, now);
run("INSERT INTO actors(id, name, gender, role_type, created_at, updated_at) VALUES('C-V2','沈砚','male','男主',?,?)", now, now);
run("INSERT INTO actors(id, name, gender, role_type, created_at, updated_at) VALUES('C-V3','旁白','female','旁白',?,?)", now, now);
run("INSERT INTO scripts(id, novel_id, title, format, created_at, updated_at) VALUES('SC-V1','N-V','配音测试','manju',?,?)", now, now);
run("INSERT INTO script_episodes(id, script_id, season, episode, code, title, status, created_at, updated_at) VALUES('EP-V1','SC-V1',1,1,'S01E001','第一集','storyboard',?,?)", now, now);
run("INSERT INTO shots(id, script_id, episode_id, idx, duration, dialogue, status, created_at) VALUES('SH-V1','SC-V1','EP-V1',1,3,'林知夏：你终于来了。','draft',?)", now);
run("INSERT INTO shots(id, script_id, episode_id, idx, duration, dialogue, status, created_at) VALUES('SH-V2','SC-V1','EP-V1',2,3,'沈砚：路上耽搁了。','draft',?)", now);
run("INSERT INTO shots(id, script_id, episode_id, idx, duration, dialogue, status, created_at) VALUES('SH-V3','SC-V1','EP-V1',3,3,'','draft',?)", now);

const before = voiceReadiness({ scriptId: 'SC-V1', code: 'S01E001' });
ok('就绪检查：3 镜中有 2 镜台词', before.shots === 3 && before.dialogueShots === 2, JSON.stringify(before.dialogueShots));
ok('未分配时列出 2 位缺音色说话人', before.missingVoices.length === 2, JSON.stringify(before.missingVoices));
ok('未就绪（有 blockers）', before.ready === false && before.blockers.length >= 1, JSON.stringify(before.blockers));
ok('TTS 后端识别为 generic 且就绪', before.tts.backend === 'generic' && before.tts.ready === true, JSON.stringify(before.tts));

const assigned = assignVoices();
ok('批量分配 3 位演员', assigned.count === 3, JSON.stringify(assigned.assigned));
const ids = assigned.assigned.map((a) => a.voiceId);
ok('音色来自内置目录', ids.every((id) => VOICE_CATALOG.some((v) => v.id === id)), JSON.stringify(ids));
ok('同剧不撞音（三位互不相同）', new Set(ids).size === 3, JSON.stringify(ids));

const after = voiceReadiness({ scriptId: 'SC-V1', code: 'S01E001' });
ok('分配后说话人都带音色', after.speakers.length === 2 && after.speakers.every((s) => s.voiceId), JSON.stringify(after.speakers));
ok('分配后无缺音色', after.missingVoices.length === 0);
ok('后端已配置 → 整集就绪', after.ready === true, JSON.stringify(after.blockers));

const again = assignVoices();
ok('重复分配幂等（默认只补空缺）', again.count === 0, JSON.stringify(again));

// —— 单角色改音色（setActorVoice + PUT /api/voice/actor/:id）——
const beforeAll = all('SELECT id, voice_id FROM actors ORDER BY id');
const original = new Map(beforeAll.map((a) => [a.id, a.voice_id]));
const NEW_VOICE = 'zh_female_qingxin_moon_bigtts';
const oldVoice = original.get('C-V1');

const changed = setActorVoice('C-V1', NEW_VOICE);
ok('单角色改音色：返回新音色并带出原值', changed.ok === true && changed.voiceId === NEW_VOICE && changed.previousVoiceId === oldVoice, JSON.stringify(changed));
ok('单角色改音色：落库生效', get('SELECT voice_id FROM actors WHERE id=?', 'C-V1').voice_id === NEW_VOICE);
const others = all("SELECT id, voice_id FROM actors WHERE id<>'C-V1' ORDER BY id");
ok('单角色改音色：其他演员不受影响', others.every((a) => a.voice_id === original.get(a.id)), JSON.stringify(others));

const afterChange = voiceReadiness({ scriptId: 'SC-V1', code: 'S01E001' });
ok('就绪度回显新音色', afterChange.speakers.find((s) => s.actorId === 'C-V1')?.voiceId === NEW_VOICE, JSON.stringify(afterChange.speakers));

let badVoice = null;
try { setActorVoice('C-V1', 'not-a-real-voice'); } catch (e) { badVoice = e; }
ok('非法音色被拒绝（中文错误）', Boolean(badVoice) && /音色不在可选目录内/.test(badVoice.message), badVoice?.message);
ok('非法音色不改库', get('SELECT voice_id FROM actors WHERE id=?', 'C-V1').voice_id === NEW_VOICE);

let noActor = null;
try { setActorVoice('C-NOPE', NEW_VOICE); } catch (e) { noActor = e; }
ok('演员不存在时报错', Boolean(noActor) && /演员不存在/.test(noActor.message), noActor?.message);

// —— HTTP 面：只注册路由（不起服务），直接调 handler 验证接线与 400 转换 ——
const routes = new Map();
const stubApp = {
  get: (p, h) => routes.set(`GET ${p}`, h),
  post: (p, h) => routes.set(`POST ${p}`, h),
  put: (p, h) => routes.set(`PUT ${p}`, h),
};
registerVoiceRoutes(stubApp);
const putHandler = routes.get('PUT /api/voice/actor/:id');
ok('注册 PUT /api/voice/actor/:id', typeof putHandler === 'function', [...routes.keys()].join(', '));

const callRoute = async (id, body) => {
  let payload = null;
  const ctx = { params: { id }, body: async () => body, json: (v) => { payload = v; }, query: {} };
  try { await putHandler(ctx); return { ok: true, payload }; }
  catch (e) { return { ok: false, status: e.status || null, message: e.message }; }
};

const ROUTE_VOICE = 'zh_male_jingqiangkanye_moon_bigtts';
const routeOk = await callRoute('C-V2', { voiceId: ROUTE_VOICE });
ok('PUT 路由：合法音色改成功', routeOk.ok === true && routeOk.payload?.voiceId === ROUTE_VOICE && get('SELECT voice_id FROM actors WHERE id=?', 'C-V2').voice_id === ROUTE_VOICE, JSON.stringify(routeOk));

const routeBad = await callRoute('C-V2', { voiceId: 'bad-voice' });
ok('PUT 路由：非法音色 → 400 中文错误', routeBad.ok === false && routeBad.status === 400 && /修改演员音色失败/.test(routeBad.message) && /音色不在可选目录内/.test(routeBad.message), JSON.stringify(routeBad));

const routeMissing = await callRoute('C-NOPE', { voiceId: ROUTE_VOICE });
ok('PUT 路由：演员不存在 → 400 中文错误', routeMissing.ok === false && routeMissing.status === 400 && /演员不存在/.test(routeMissing.message), JSON.stringify(routeMissing));

const routeNoBody = await callRoute('C-V2', {});
ok('PUT 路由：缺 voiceId → 400', routeNoBody.ok === false && routeNoBody.status === 400 && /voiceId/.test(routeNoBody.message), JSON.stringify(routeNoBody));

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
