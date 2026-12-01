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

const { migrate, run } = await import('../src/db.js');
const { assignVoices, voiceReadiness, VOICE_CATALOG, ensureVoiceSchema } = await import('../src/voice-cast.js');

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

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
