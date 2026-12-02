// 账号与会话（明文层，零依赖）
//
// 目标：给「客户/运营/管理员」三类账号一个可验证的凭据，为后续接口鉴权与项目隔离打底。
// 兼容：库里没有账号时称为「未启用」，现有开放式用法不受影响；一旦建了账号，就可开启强制校验。
//
// 密码：scrypt + 随机盐；令牌：HMAC-SHA256 签名的 JSON（无需会话表），默认 7 天过期。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { all, get, run } from './db.js';

const ROOT = process.env.FACTORY_ROOT || process.cwd();
const SECRET_FILE = path.join(ROOT, 'config', '.auth-secret');
const ROLES = ['admin', 'operator', 'client'];
let schemaReady = false;

export function ensureAuthSchema() {
  if (schemaReady) return;
  run(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, role TEXT NOT NULL,
    password_hash TEXT NOT NULL, projects TEXT, created_at TEXT, disabled INTEGER DEFAULT 0)`);
  schemaReady = true;
}

function secret() {
  if (process.env.FACTORY_AUTH_SECRET) return process.env.FACTORY_AUTH_SECRET;
  try {
    if (fs.existsSync(SECRET_FILE)) return fs.readFileSync(SECRET_FILE, 'utf8').trim();
    const s = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true });
    fs.writeFileSync(SECRET_FILE, s, { mode: 0o600 });
    return s;
  } catch {
    return 'insecure-dev-secret';
  }
}

const b64 = (buf) => Buffer.from(buf).toString('base64url');

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [kind, salt, hash] = String(stored || '').split(':');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const calc = crypto.scryptSync(String(password), salt, 32).toString('hex');
  try { return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(calc, 'hex')); } catch { return false; }
}

function sign(payload) {
  const body = b64(JSON.stringify(payload));
  const mac = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function unsign(token) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return null;
  const expect = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  if (expect.length !== mac.length || !crypto.timingSafeEqual(Buffer.from(expect), Buffer.from(mac))) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch { return null; }
}

export function authEnabled() {
  ensureAuthSchema();
  return (get('SELECT COUNT(*) AS n FROM users WHERE disabled=0')?.n || 0) > 0;
}

export function createUser({ name, password, role = 'client', projects = [] } = {}) {
  ensureAuthSchema();
  const clean = String(name || '').trim();
  if (!clean) throw new Error('账号名不能为空');
  if (!password || String(password).length < 6) throw new Error('密码至少 6 位');
  if (!ROLES.includes(role)) throw new Error(`角色只能是 ${ROLES.join('/')}`);
  if (get('SELECT id FROM users WHERE name=?', clean)) throw new Error(`账号已存在：${clean}`);
  const id = `U-${crypto.randomUUID().slice(0, 8)}`;
  run('INSERT INTO users(id,name,role,password_hash,projects,created_at) VALUES(?,?,?,?,?,?)',
    id, clean, role, hashPassword(password), JSON.stringify(projects || []), new Date().toISOString());
  return { ok: true, id, name: clean, role, projects: projects || [] };
}

export function setPassword({ id, password } = {}) {
  ensureAuthSchema();
  if (!get('SELECT id FROM users WHERE id=?', id)) throw new Error('账号不存在');
  if (!password || String(password).length < 6) throw new Error('密码至少 6 位');
  run('UPDATE users SET password_hash=? WHERE id=?', hashPassword(password), id);
  return { ok: true, id };
}

// ── 登录失败限流（内存，不建表）────────────────────────────────────────────
// 同一 key 每分钟最多 8 次失败：key 优先取账号名，没有名再取 IP。
// 第 9 次起直接 429，连正确密码也拒（防爆破/防撞库）；成功登录清零。
export const LOGIN_FAIL_LIMIT = 8;
export const LOGIN_FAIL_WINDOW_MS = 60_000;
const LOGIN_THROTTLE_MAX_KEYS = 2000;
const loginFails = new Map(); // key -> 失败时间戳数组（升序）

function throttleKey({ name, ip } = {}) {
  const cleanName = String(name ?? '').trim();
  if (cleanName) return `name:${cleanName}`;
  const cleanIp = String(ip ?? '').trim();
  return cleanIp ? `ip:${cleanIp}` : 'anonymous';
}

function liveFailures(key, now) {
  const times = (loginFails.get(key) || []).filter((t) => now - t < LOGIN_FAIL_WINDOW_MS);
  if (times.length) loginFails.set(key, times); else loginFails.delete(key);
  return times;
}

function pruneThrottle(now) {
  for (const key of [...loginFails.keys()]) liveFailures(key, now);
}

/** 仅供测试：清空限流计数，避免用例之间互相污染。 */
export function resetLoginThrottle() {
  loginFails.clear();
}

/** 当前限流状态（只读，便于观测/测试）。 */
export function loginThrottleState({ name, ip } = {}, now = Date.now()) {
  const key = throttleKey({ name, ip });
  const times = liveFailures(key, now);
  return {
    key,
    failures: times.length,
    limit: LOGIN_FAIL_LIMIT,
    blocked: times.length >= LOGIN_FAIL_LIMIT,
    retryAfterMs: times.length >= LOGIN_FAIL_LIMIT ? Math.max(0, LOGIN_FAIL_WINDOW_MS - (now - times[0])) : 0,
  };
}

function tooManyAttempts(retryAfterMs) {
  const err = new Error('尝试过于频繁，请稍后再试');
  err.status = 429;
  err.code = 'TOO_MANY_LOGIN_ATTEMPTS';
  err.retryAfterMs = Math.max(0, Math.round(retryAfterMs));
  return err;
}

export function login({ name, password, ttlDays = 7, ip, now = Date.now() } = {}) {
  ensureAuthSchema();
  const key = throttleKey({ name, ip });
  const failures = liveFailures(key, now);
  if (failures.length >= LOGIN_FAIL_LIMIT) {
    // 已超限：不再校验密码（正确密码也拒），也不延长窗口
    throw tooManyAttempts(LOGIN_FAIL_WINDOW_MS - (now - failures[0]));
  }
  const u = get('SELECT * FROM users WHERE name=? AND disabled=0', String(name || '').trim());
  if (!u || !verifyPassword(password, u.password_hash)) {
    failures.push(now);
    loginFails.set(key, failures);
    if (loginFails.size > LOGIN_THROTTLE_MAX_KEYS) pruneThrottle(now);
    throw new Error('账号或密码不正确');
  }
  loginFails.delete(key); // 成功登录清零
  const payload = {
    uid: u.id, name: u.name, role: u.role,
    projects: JSON.parse(u.projects || '[]'),
    exp: Date.now() + ttlDays * 86400_000,
  };
  return { ok: true, token: sign(payload), user: { id: u.id, name: u.name, role: u.role, projects: payload.projects } };
}

/** 从请求头/查询取身份；无账号体系时返回匿名管理员（兼容现状）。 */
export function identityOf(ctx) {
  ensureAuthSchema();
  if (!authEnabled()) return { anonymous: true, role: 'admin', projects: [], name: '未启用账号' };
  const header = ctx?.headers?.authorization || ctx?.req?.headers?.authorization || '';
  const token = String(header).replace(/^Bearer\s+/i, '') || ctx?.query?.token || '';
  const payload = unsign(token);
  if (!payload) return null;
  return { id: payload.uid, name: payload.name, role: payload.role, projects: payload.projects || [], exp: payload.exp };
}

/** 权限判定：admin 全通；operator 可写；client 只能读自己项目。 */
export function can(identity, { write = false, project = null } = {}) {
  if (!identity) return false;
  if (identity.role === 'admin') return true;
  if (identity.role === 'client') {
    if (write) return false;
    return project ? (identity.projects || []).includes(project) : true;
  }
  return true; // operator
}

export function listUsers() {
  ensureAuthSchema();
  return all('SELECT id, name, role, projects, created_at, disabled FROM users ORDER BY rowid')
    .map((u) => ({ ...u, projects: JSON.parse(u.projects || '[]') }));
}

export function disableUser({ id } = {}) {
  ensureAuthSchema();
  if (!get('SELECT id FROM users WHERE id=?', id)) throw new Error('账号不存在');
  run('UPDATE users SET disabled=1 WHERE id=?', id);
  return { ok: true, id };
}
