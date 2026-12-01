// 后端健康检查（明文层）：出图 / 视频 / 配音 三个后端到底通不通。
//
// 判定口径：
//   · placeholder / local / mock / none → 视为「本地后端」，永远可达（不需要网络）
//   · generic（自建桥 / 兼容接口）→ 探测 host 根路径：任何 HTTP 响应（含 4xx/401）都算「服务活着」；5xx 也算活着（服务在，业务错）
//   · openai 兼容 → 探测 baseUrl 根路径，同上；没有 key 则记「未配置」
// 结果缓存 30s，避免看板每次刷新都打后端。
import { loadConfig } from './config.js';

const mono = () => performance.now();

const CACHE_MS = 30_000;
let cache = { at: 0, value: null };

function backendOf(section = {}) {
  const kind = String(section.backend || section.provider || 'none');
  const local = ['placeholder', 'local', 'mock', 'none', ''].includes(kind);
  return { kind, local };
}

function probeBase(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

async function probe(name, { kind, local }, url, timeoutMs) {
  const checkedAt = new Date().toISOString();
  if (local) return { name, backend: kind, local: true, configured: true, reachable: true, latencyMs: 0, url: url || null, checkedAt };
  if (!url) return { name, backend: kind, local: false, configured: false, reachable: false, latencyMs: null, url: null, checkedAt, error: '没有配置接口地址' };
  const base = probeBase(url);
  const started = mono();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(base, { method: 'GET', signal: ac.signal, redirect: 'manual' });
    return { name, backend: kind, local: false, configured: true, reachable: true, latencyMs: Math.round(mono() - started), url: base, status: res.status, checkedAt };
  } catch (error) {
    return { name, backend: kind, local: false, configured: true, reachable: false, latencyMs: Math.round(mono() - started), url: base, checkedAt, error: error?.cause?.code || error?.message || String(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** 一次探测三类后端。force=true 忽略缓存。 */
export async function checkBackends({ timeoutMs = 2500, force = false } = {}) {
  if (!force && cache.value && mono() - cache.at < CACHE_MS) return { ...cache.value, cached: true };
  let cfg = {};
  try { cfg = loadConfig() || {}; } catch { cfg = {}; }
  const image = backendOf(cfg.image || {});
  const video = backendOf(cfg.video || {});
  const tts = backendOf(cfg.tts || {});
  const imageUrl = cfg.image?.generic?.url || cfg.image?.openai?.baseUrl || null;
  const videoUrl = cfg.video?.generic?.url || cfg.video?.openai?.baseUrl || null;
  const ttsUrl = cfg.tts?.generic?.url || cfg.tts?.openai?.baseUrl || null;

  const [i, v, t] = await Promise.all([
    probe('image', image, imageUrl, timeoutMs),
    probe('video', video, videoUrl, timeoutMs),
    probe('tts', tts, ttsUrl, timeoutMs),
  ]);
  const value = { ok: true, checkedAt: new Date().toISOString(), image: i, video: v, tts: t };
  cache = { at: mono(), value };
  return { ...value, cached: false };
}

/** 供重排做前置闸门：出图不通就别提交（除非 force）。 */
export async function imageReachable() {
  const health = await checkBackends();
  return { reachable: health.image.reachable, detail: health.image };
}

export function resetHealthCache() { cache = { at: 0, value: null }; }
