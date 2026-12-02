// 本地 TTS 桥（macOS `say` + ffmpeg）：零 Key 的配音兜底。
//
// 契约（与 config.tts.generic 对齐）：
//   POST /tts  {"text":"...","voice":"zh_female_xxx","speed":1}
//   → 200 audio/mpeg（真音频）
//   GET /health → {ok, voices, engine}
//
// 音色映射：voice_id 里含 female/male 决定性别池；用 voice_id 的哈希在池内轮转，
// 保证「同一角色音色稳定、不同角色尽量不撞」。可用 say -v '?' 查看本机音色。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const PORT = Number(process.env.SAY_TTS_PORT || 8796);
const FFMPEG = process.env.FFMPEG || ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg'].find((p) => spawnSync(p, ['-version'], { encoding: 'utf8' }).status === 0) || 'ffmpeg';

// 注意：必须用「本地化全名」，只写 Tingting/Flo 这类短名在部分系统上会生成空音频
const FEMALE = ['Tingting (中文（中国大陆）)', 'Meijia (中文（台湾）)', 'Flo (中文（中国大陆）)', 'Sandy (中文（中国大陆）)', 'Shelley (中文（中国大陆）)', 'Grandma (中文（中国大陆）)', 'Sinji (中文（香港）)'];
const MALE = ['Eddy (中文（中国大陆）)', 'Reed (中文（中国大陆）)', 'Rocko (中文（中国大陆）)', 'Grandpa (中文（中国大陆）)'];

function pickVoice(voiceId) {
  const v = String(voiceId || '').trim();
  // 已是本机 say 音色名：直接用
  if (FEMALE.includes(v) || MALE.includes(v) || /^[A-Za-z][A-Za-z .()\u4e00-\u9fff]*$/.test(v) && /say/i.test(v)) return v;
  // 表演层可能传 zh_male_xxx / zh_female_xxx
  let male;
  if (/^zh_/i.test(v)) male = /male/i.test(v) && !/female/i.test(v);
  else male = /男|叔|爷|爸|少年|青年|浑厚|低沉|磁性|沙哑|老成|沉稳/.test(v) && !/女|妈|姐|婆|娘|妻|少女/.test(v);
  const pool = male ? MALE : FEMALE;
  const h = crypto.createHash('sha1').update(v || 'default').digest()[0];
  return pool[h % pool.length];
}

function sayToMp3({ text, voice, speed }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'saytts-'));
  const aiff = path.join(dir, 'v.aiff');
  const mp3 = path.join(dir, 'v.mp3');
  const rate = Math.max(90, Math.min(320, Math.round(175 * (Number(speed) || 1))));
  const r1 = spawnSync('say', ['-v', voice, '-r', String(rate), '-o', aiff, '--', text], { encoding: 'utf8' });
  if (r1.status !== 0) { fs.rmSync(dir, { recursive: true, force: true }); throw new Error(`say 失败：${String(r1.stderr || '').slice(0, 160)}`); }
  const r2 = spawnSync(FFMPEG, ['-y', '-i', aiff, '-codec:a', 'libmp3lame', '-q:a', '4', mp3], { encoding: 'utf8' });
  if (r2.status !== 0) { fs.rmSync(dir, { recursive: true, force: true }); throw new Error(`ffmpeg 转码失败：${String(r2.stderr || '').slice(0, 160)}`); }
  const audio = fs.readFileSync(mp3);
  fs.rmSync(dir, { recursive: true, force: true });
  return audio;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, engine: 'macos-say', port: PORT, voices: { female: FEMALE, male: MALE } }));
    return;
  }
  if (req.method !== 'POST' || url.pathname !== '/tts') {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'POST /tts' }));
    return;
  }
  let raw = '';
  req.on('data', (c) => { raw += c; if (raw.length > 2_000_000) req.destroy(); });
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
    const text = String(body.text || '').trim().slice(0, 2000);
    if (!text) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'text 不能为空' })); return; }
    const voice = pickVoice(body.voice);
    console.log(`[tts] voice=${JSON.stringify(body.voice || '')} → ${voice} | ${String(text).slice(0, 24)}`);
    try {
      const audio = sayToMp3({ text, voice, speed: body.speed });
      res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': audio.length, 'x-voice': encodeURIComponent(voice) });
      res.end(audio);
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: error.message || String(error) }));
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[say-tts] http://127.0.0.1:${PORT}/tts  female=${FEMALE.join(',')}  male=${MALE.join(',')}`);
});
