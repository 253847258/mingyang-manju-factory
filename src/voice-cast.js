// 配音选角与就绪检查（明文层）
//
// 目标：把「谁能说话、用哪个音色、还缺什么」算清楚，让人工/自动配音之前先看到结论。
// 数据：
//   · 音色落在 actors.voice_id（没有就 ALTER 加列，不动混淆层）
//   · 说话人沿用 dub-bridge 的解析（shots.speaker / 台词前缀 / refs.characters）
//   · 后端是否可用读 config.tts（generic 需要 url；openai 需要 key）
import { all, get, run } from './db.js';
import { loadConfig } from './config.js';
import { inferSpeakerName } from './dub-bridge.js';

// 内置音色（火山/豆包 moon 系列常用中文音色；id 可直接填进 tts.generic 的 voice 参数）
export const VOICE_CATALOG = [
  { id: 'zh_female_shuangkuaisisi_moon_bigtts', name: '爽快思思', gender: 'female', tags: ['活泼', '少女', '女主'] },
  { id: 'zh_female_tianmeixiaoyuan_moon_bigtts', name: '甜美小源', gender: 'female', tags: ['甜美', '少女'] },
  { id: 'zh_female_wanwanxiaohe_moon_bigtts', name: '湾湾小何', gender: 'female', tags: ['温柔', '旁白'] },
  { id: 'zh_female_qingxin_moon_bigtts', name: '清新女声', gender: 'female', tags: ['清冷', '御姐'] },
  { id: 'zh_male_yangguangqingnian_moon_bigtts', name: '阳光青年', gender: 'male', tags: ['少年', '男主'] },
  { id: 'zh_male_jingqiangkanye_moon_bigtts', name: '京腔侃爷', gender: 'male', tags: ['痞帅', '反派'] },
  { id: 'zh_male_ahu_conversation_wvae_bigtts', name: '阿虎', gender: 'male', tags: ['低沉', '旁白'] },
  { id: 'zh_male_beijingxiaoye_moon_bigtts', name: '北京小爷', gender: 'male', tags: ['老练', '配角'] },
];

let schemaReady = false;

export function ensureVoiceSchema() {
  if (schemaReady) return { ok: true };
  const cols = new Set(all("SELECT name FROM pragma_table_info('actors')").map((r) => r.name));
  if (!cols.has('voice_id')) run('ALTER TABLE actors ADD COLUMN voice_id TEXT');
  schemaReady = true;
  return { ok: true };
}

function genderOf(actor) {
  const g = String(actor?.gender || '').toLowerCase();
  if (/male|男/.test(g) && !/female|女/.test(g)) return 'male';
  return 'female';
}

/** 按性别 + 角色类型挑一个内置音色（同性别内轮转，保证同剧不撞音）。 */
export function pickVoice(actor, used = new Set()) {
  const pool = VOICE_CATALOG.filter((v) => v.gender === genderOf(actor));
  const list = pool.length ? pool : VOICE_CATALOG;
  const free = list.filter((v) => !used.has(v.id));
  const role = String(actor?.role_type || '');
  const preferred = free.find((v) => v.tags.some((t) => role.includes(t)));
  const chosen = preferred || free[0] || list[0];
  used.add(chosen.id);
  return chosen;
}

/** 批量分配：actorIds 为空 = 全库没有音色的演员。overwrite=true 时全部重排。 */
export function assignVoices({ actorIds = null, overwrite = false } = {}) {
  ensureVoiceSchema();
  const all_ = all('SELECT id, name, gender, role_type, voice_id FROM actors ORDER BY rowid');
  const targets = Array.isArray(actorIds) && actorIds.length
    ? all_.filter((a) => actorIds.includes(a.id))
    : all_.filter((a) => overwrite || !a.voice_id);
  const used = new Set(all_.filter((a) => a.voice_id && !targets.includes(a)).map((a) => a.voice_id));
  const assigned = [];
  for (const actor of targets) {
    const v = pickVoice(actor, used);
    run('UPDATE actors SET voice_id=? WHERE id=?', v.id, actor.id);
    assigned.push({ actorId: actor.id, name: actor.name, voiceId: v.id, voiceName: v.name });
  }
  return { ok: true, assigned, count: assigned.length };
}

/** 单角色改音色：voiceId 必须在内置目录内、actor 必须存在，只动这一行。 */
export function setActorVoice(actorId, voiceId) {
  ensureVoiceSchema();
  const id = String(actorId ?? '').trim();
  if (!id) throw new Error('缺少演员 ID');
  const want = String(voiceId ?? '').trim();
  const voice = VOICE_CATALOG.find((v) => v.id === want);
  if (!voice) throw new Error(`音色不在可选目录内：${want || '(空)'}`);
  const actor = get('SELECT id, name, voice_id FROM actors WHERE id=?', id);
  if (!actor) throw new Error(`演员不存在：${id}`);
  run('UPDATE actors SET voice_id=? WHERE id=?', voice.id, id);
  return {
    ok: true,
    actorId: actor.id,
    name: actor.name,
    voiceId: voice.id,
    voiceName: voice.name,
    previousVoiceId: actor.voice_id || null,
  };
}

function ttsStatus() {
  let tts = {};
  try { tts = (loadConfig() || {}).tts || {}; } catch { tts = {}; }
  const backend = String(tts.backend || 'none');
  const ready = (backend === 'generic' || backend === 'generic-http')
    ? Boolean(tts.generic?.url)
    : backend === 'openai' ? Boolean(tts.openai?.apiKey) : false;
  return { backend, ready, note: ready ? '配音后端已配置' : `配音后端未就绪（backend=${backend}）` };
}

/** 一集的配音就绪度：谁缺音色、多少镜没台词、后端是否可用。 */
export function voiceReadiness({ scriptId, code } = {}) {
  ensureVoiceSchema();
  const ep = get('SELECT * FROM script_episodes WHERE script_id=? AND code=?', scriptId, code);
  if (!ep) throw new Error(`剧集不存在：${scriptId}/${code}`);
  const shots = all('SELECT * FROM shots WHERE episode_id=? ORDER BY idx', ep.id);
  const actors = all('SELECT id, name, voice_id FROM actors');
  const byName = new Map(actors.map((a) => [String(a.name || '').trim(), a]));
  const byId = new Map(actors.map((a) => [a.id, a]));

  const speakers = new Map();
  let dialogueShots = 0;
  const missingVoice = new Map();
  for (const s of shots) {
    if (!String(s.dialogue || '').trim()) continue;
    dialogueShots++;
    const name = inferSpeakerName(s, { byId, byName });
    if (!name) continue;
    const actor = byName.get(name) || byId.get(name) || null;
    const key = actor?.id || name;
    speakers.set(key, (speakers.get(key) || 0) + 1);
    if (!actor || !actor.voice_id) missingVoice.set(key, actor?.name || name);
  }

  const tts = ttsStatus();
  const blockers = [];
  if (!dialogueShots) blockers.push('本集没有台词镜头（无需配音）');
  if (missingVoice.size) blockers.push(`有 ${missingVoice.size} 位说话人未分配音色：${[...missingVoice.values()].join('、')}`);
  if (!tts.ready) blockers.push(tts.note);

  return {
    ok: true,
    scriptId, code, episodeId: ep.id,
    shots: shots.length,
    dialogueShots,
    speakers: [...speakers.entries()].map(([id, n]) => {
      const actor = byId.get(id);
      return { actorId: actor?.id || null, name: actor?.name || String(id), lines: n, voiceId: actor?.voice_id || null };
    }),
    missingVoices: [...missingVoice.values()],
    tts,
    ready: blockers.length === 0,
    blockers,
  };
}
