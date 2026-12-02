// 发布前检查单（明文层）：成片能不能过平台审核，先在本机验一遍。
//
// 检查项（默认抖音竖屏）：
//   文件存在 / 体积上限 / 时长区间 / 竖屏方向 / 分辨率下限 / 视频编码 h264 / 有音轨 / 帧率
// 数据来源：episode_films.file_path + ffprobe（不读画面内容，纯容器级检查）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { get, all } from './db.js';
import { getOrder } from './production-order.js';
import { orderEpisodes } from './order-console.js';
import { qualityOfFilm } from './placeholder-guard.js';

const ROOT = process.env.FACTORY_ROOT || process.cwd();

export const PLATFORMS = {
  douyin: { label: '抖音', maxMB: 2000, minSec: 3, maxSec: 900, minWidth: 720, minHeight: 1280, vertical: true, fpsMax: 60 },
  shipinhao: { label: '视频号', maxMB: 2000, minSec: 3, maxSec: 1800, minWidth: 720, minHeight: 1280, vertical: true, fpsMax: 60 },
  bilibili: { label: 'B站', maxMB: 8000, minSec: 1, maxSec: 3600, minWidth: 1280, minHeight: 720, vertical: false, fpsMax: 120 },
  generic: { label: '通用竖屏', maxMB: 2000, minSec: 3, maxSec: 600, minWidth: 720, minHeight: 1280, vertical: true, fpsMax: 60 },
};

function ffprobePath() {
  const cands = [process.env.FFPROBE, 'ffprobe', '/opt/homebrew/bin/ffprobe', path.join(ROOT, 'bin', 'ffprobe')];
  for (const c of cands) {
    if (!c) continue;
    const r = spawnSync(c, ['-version'], { encoding: 'utf8' });
    if (r.status === 0) return c;
  }
  return 'ffprobe';
}

const FFPROBE = ffprobePath();

export function probeFile(file) {
  const r = spawnSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration,size,bit_rate:stream=codec_type,codec_name,width,height,r_frame_rate,channels', '-of', 'json', file], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  if (r.status !== 0) return { ok: false, error: String(r.stderr || 'ffprobe 失败').slice(0, 200) };
  try {
    const j = JSON.parse(r.stdout);
    const v = (j.streams || []).find((s) => s.codec_type === 'video') || {};
    const a = (j.streams || []).find((s) => s.codec_type === 'audio') || null;
    const [num, den] = String(v.r_frame_rate || '0/1').split('/').map(Number);
    return {
      ok: true,
      duration: Number(j.format?.duration) || 0,
      bytes: Number(j.format?.size) || 0,
      video: { codec: v.codec_name, width: Number(v.width) || 0, height: Number(v.height) || 0, fps: den ? Math.round((num / den) * 100) / 100 : 0 },
      audio: a ? { codec: a.codec_name, channels: Number(a.channels) || 0 } : null,
    };
  } catch (error) {
    return { ok: false, error: `解析 ffprobe 输出失败：${error.message || error}` };
  }
}

function checkOne(file, platform) {
  const p = PLATFORMS[platform] || PLATFORMS.douyin;
  const abs = path.isAbsolute(file) ? file : path.join(ROOT, String(file).replace(/^\/+/, ''));
  const checks = [];
  const add = (key, label, pass, detail) => checks.push({ key, label, pass, detail });
  if (!fs.existsSync(abs)) {
    add('exists', '文件存在', false, abs);
    return { ok: false, checks };
  }
  add('exists', '文件存在', true, path.basename(abs));
  const info = probeFile(abs);
  if (!info.ok) {
    add('probe', '可解析（ffprobe）', false, info.error);
    return { ok: false, checks, error: info.error };
  }
  const mb = info.bytes / 1048576;
  add('size', `体积 ≤ ${p.maxMB}MB`, mb <= p.maxMB, `${mb.toFixed(1)}MB`);
  add('duration', `时长 ${p.minSec}–${p.maxSec}s`, info.duration >= p.minSec && info.duration <= p.maxSec, `${Math.round(info.duration)}s`);
  const { width, height, codec, fps } = info.video;
  add('res', `分辨率 ≥ ${p.minWidth}×${p.minHeight}`, width >= p.minWidth && height >= p.minHeight, `${width}×${height}`);
  add('orient', p.vertical ? '竖屏（高>宽）' : '横屏（宽>高）', p.vertical ? height > width : width > height, `${width}×${height}`);
  add('codec', '视频编码 h264', codec === 'h264', String(codec || '未知'));
  add('audio', '含音轨', Boolean(info.audio), info.audio ? `${info.audio.codec}/${info.audio.channels}ch` : '无音轨');
  add('fps', `帧率 ≤ ${p.fpsMax}`, fps > 0 && fps <= p.fpsMax, `${fps}fps`);
  return { ok: checks.every((c) => c.pass), file, platform: p.label, duration: info.duration, mb: Math.round(mb * 10) / 10, video: info.video, audio: info.audio, checks };
}

/** 对一个订单里的所有成片做检查。 */
export function checkOrder({ orderId, platform = 'douyin' } = {}) {
  const order = getOrder(orderId);
  if (!order) throw new Error(`订单不存在：${orderId}`);
  const view = orderEpisodes(orderId);
  const items = [];
  for (const e of view.episodes) {
    if (!e.film?.file) { items.push({ code: e.code, ok: false, skipped: true, reason: '未合成', checks: [] }); continue; }
    const one = checkOne(e.film.file, platform);
    const quality = e.film.id ? qualityOfFilm({ filmId: e.film.id }) : { ok: false, reasons: ['未知成片'] };
    const real = { key: 'real', label: '真实产物（非占位）', pass: quality.ok, detail: quality.ok ? '真实后端' : (quality.reasons || []).join('；') };
    const checks = [...(one.checks || []), real];
    items.push({ code: e.code, ...one, checks, ok: one.ok && real.pass });
  }
  const done = items.filter((x) => !x.skipped);
  return {
    ok: true, orderId, platform, platformLabel: (PLATFORMS[platform] || PLATFORMS.douyin).label,
    total: items.length, checked: done.length, passed: done.filter((x) => x.ok).length,
    allPass: items.length > 0 && items.every((x) => x.ok),
    items,
  };
}

/** 直接检查一个成片文件（不绑订单）。 */
export function checkFilm({ filmId, file, platform = 'douyin' } = {}) {
  let f = file;
  if (!f && filmId) {
    const row = get('SELECT file_path FROM episode_films WHERE id=?', filmId);
    if (!row) throw new Error(`成片不存在：${filmId}`);
    f = row.file_path;
  }
  if (!f) throw new Error('需要 file 或 filmId');
  const one = checkOne(f, platform);
  if (!filmId) return { ok: true, platform, ...one };
  const quality = qualityOfFilm({ filmId });
  const real = { key: 'real', label: '真实产物（非占位）', pass: quality.ok, detail: quality.ok ? '真实后端' : (quality.reasons || []).join('；') };
  const checks = [...(one.checks || []), real];
  return { ok: true, platform, ...one, checks, ok: one.ok && real.pass };
}

/** 列出最近的成片（给界面挑）。 */
export function recentFilms({ limit = 20 } = {}) {
  return all('SELECT id, script_id, episode_id, status, file_path, duration, created_at FROM episode_films ORDER BY rowid DESC LIMIT ?', limit)
    .map((r) => ({ id: r.id, scriptId: r.script_id, episodeId: r.episode_id, status: r.status, file: r.file_path, duration: r.duration }));
}
