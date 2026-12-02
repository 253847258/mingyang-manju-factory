// 账号与会话自测：自举/登录/令牌校验/角色权限/项目隔离/停用/改密
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RANDOM = Math.random().toString(36).slice(2, 8);
const DB = process.env.FACTORY_DB || path.join(os.tmpdir(), `test-auth-${RANDOM}.db`);
process.env.FACTORY_DB = DB;
process.env.FACTORY_AUTH_SECRET = 'test-secret-' + RANDOM;
for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(DB + s); } catch { /* ignore */ } }

const { migrate } = await import('../src/db.js');
const { createUser, login, identityOf, can, authEnabled, listUsers, disableUser, setPassword,
  loginThrottleState, resetLoginThrottle, LOGIN_FAIL_LIMIT, LOGIN_FAIL_WINDOW_MS } = await import('../src/auth.js');

migrate();
let pass = 0; let fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}  ${x}`); } };
const ctxWith = (token) => ({ headers: { authorization: token ? `Bearer ${token}` : '' } });

console.log(`=== 账号自测 · DB=${DB} ===`);
ok('空库时账号体系未启用', authEnabled() === false);
ok('未启用时 identityOf 返回匿名管理员', identityOf(ctxWith('')).role === 'admin');

const admin = createUser({ name: '林胜', password: 'admin123', role: 'admin' });
ok('创建管理员', admin.role === 'admin' && admin.name === '林胜', JSON.stringify(admin));
ok('建号后体系启用', authEnabled() === true);
ok('重复账号报错', (() => { try { createUser({ name: '林胜', password: 'x'.repeat(6), role: 'admin' }); return false; } catch { return true; } })());
ok('弱密码报错', (() => { try { createUser({ name: '弱', password: '123', role: 'client' }); return false; } catch { return true; } })());

const client = createUser({ name: '客户A', password: 'client123', role: 'client', projects: ['SC-0001'] });
ok('创建客户账号并绑定项目', client.projects[0] === 'SC-0001');

const bad = (() => { try { login({ name: '客户A', password: 'wrong' }); return false; } catch { return true; } })();
ok('错误密码拒绝登录', bad);

const l = login({ name: '客户A', password: 'client123' });
ok('登录返回令牌与角色', Boolean(l.token) && l.user.role === 'client', JSON.stringify(l.user));
const id = identityOf(ctxWith(l.token));
ok('令牌可解析出身份', id && id.name === '客户A' && id.role === 'client');
ok('篡改令牌被拒绝', identityOf(ctxWith(l.token.slice(0, -2) + 'xx')) === null);

ok('客户可读自己项目', can(id, { write: false, project: 'SC-0001' }) === true);
ok('客户读别的项目被拒', can(id, { write: false, project: 'SC-9999' }) === false);
ok('客户不能写', can(id, { write: true, project: 'SC-0001' }) === false);

const op = createUser({ name: '运营B', password: 'oper123', role: 'operator', projects: [] });
const opId = identityOf(ctxWith(login({ name: '运营B', password: 'oper123' }).token));
ok('运营可写任意项目', can(opId, { write: true, project: 'SC-0002' }) === true);
ok('管理员全通', can(identityOf(ctxWith(l.token)) && { role: 'admin' }, { write: true, project: 'X' }) === true);

setPassword({ id: client.id, password: 'newpass123' });
ok('改密后旧密码失效', (() => { try { login({ name: '客户A', password: 'client123' }); return false; } catch { return true; } })());
ok('改密后新密码可登录', Boolean(login({ name: '客户A', password: 'newpass123' }).token));

disableUser({ id: op.id });
ok('停用后不能登录', (() => { try { login({ name: '运营B', password: 'oper123' }); return false; } catch { return true; } })());
ok('账号列表含 3 个账号且 projects 为数组', listUsers().length === 3 && Array.isArray(listUsers()[1].projects));

// 请求级闸门（FACTORY_AUTH_REQUIRED=1）
process.env.FACTORY_AUTH_REQUIRED = '1';
const { guardRequest } = await import('../src/auth-gate.js');
const adminTok = login({ name: '林胜', password: 'admin123' }).token;
const clientTok = login({ name: '客户A', password: 'newpass123' }).token;
ok('闸门：无令牌 → 401', guardRequest('/api/scripts', 'GET', {})?.status === 401);
ok('闸门：health 免登录放行', guardRequest('/api/health', 'GET', {}) === null);
ok('闸门：登录接口免登录放行', guardRequest('/api/auth/login', 'POST', {}) === null);
ok('闸门：管理员带令牌放行', guardRequest('/api/scripts', 'GET', { authorization: `Bearer ${adminTok}` }) === null);
ok('闸门：客户写操作 → 403', guardRequest('/api/tails/link', 'POST', { authorization: `Bearer ${clientTok}` })?.status === 403);
ok('闸门：客户读放行', guardRequest('/api/scripts', 'GET', { authorization: `Bearer ${clientTok}` }) === null);

// ── 登录失败限流：同账号（无账号时同 IP）每分钟最多 8 次，超限 429 ──
const catchErr = (fn) => { try { fn(); return null; } catch (e) { return e; } };
const T0 = Date.now();
resetLoginThrottle();
createUser({ name: '限流账号', password: 'limit123', role: 'client' });
ok('限流阈值 8 次 / 60 秒', LOGIN_FAIL_LIMIT === 8 && LOGIN_FAIL_WINDOW_MS === 60000);

let eighth = null;
for (let i = 1; i <= LOGIN_FAIL_LIMIT; i++) eighth = catchErr(() => login({ name: '限流账号', password: 'wrong', now: T0 + i }));
ok('前 8 次失败仍按原样报账号密码错误（阈值内不误伤）', Boolean(eighth) && eighth.status === undefined && eighth.message === '账号或密码不正确', String(eighth && eighth.message));
ok('第 8 次失败后进入封禁态', loginThrottleState({ name: '限流账号' }, T0 + 10).blocked === true
  && loginThrottleState({ name: '限流账号' }, T0 + 10).failures === 8);

const blocked = catchErr(() => login({ name: '限流账号', password: 'limit123', now: T0 + 20 }));
ok('第 9 次即使密码正确也拒绝', Boolean(blocked) && blocked.status === 429, blocked && String(blocked.message));
ok('超限文案固定为「尝试过于频繁，请稍后再试」', Boolean(blocked) && blocked.message === '尝试过于频繁，请稍后再试' && blocked.code === 'TOO_MANY_LOGIN_ATTEMPTS');
ok('429 带 retryAfterMs（0 < x ≤ 60s）', Boolean(blocked) && blocked.retryAfterMs > 0 && blocked.retryAfterMs <= LOGIN_FAIL_WINDOW_MS, blocked && String(blocked.retryAfterMs));

const tryLogin = (args) => { try { return login(args); } catch { return null; } };
const afterWindow = tryLogin({ name: '限流账号', password: 'limit123', now: T0 + LOGIN_FAIL_WINDOW_MS + 10 });
ok('窗口过去后自动解封，可正常登录', Boolean(afterWindow && afterWindow.token && afterWindow.user.name === '限流账号'));

// 成功登录清零：7 次失败 + 成功 1 次后，计数归零且重新拥有 8 次额度
resetLoginThrottle();
for (let i = 1; i <= 7; i++) catchErr(() => login({ name: '限流账号', password: 'wrong' }));
ok('清零前计数为 7', loginThrottleState({ name: '限流账号' }).failures === 7);
ok('第 8 次尝试用正确密码登录成功', Boolean(login({ name: '限流账号', password: 'limit123' }).token));
ok('成功登录后计数清零', loginThrottleState({ name: '限流账号' }).failures === 0 && loginThrottleState({ name: '限流账号' }).blocked === false);
let rearmed = null;
for (let i = 1; i <= LOGIN_FAIL_LIMIT; i++) rearmed = catchErr(() => login({ name: '限流账号', password: 'wrong' }));
ok('清零后重新拥有完整 8 次额度（第 8 次仍非 429）', Boolean(rearmed) && rearmed.status === undefined, rearmed && String(rearmed.status));

// 无账号名时按 IP 限流，且不同 IP 互不影响
resetLoginThrottle();
for (let i = 1; i <= 8; i++) catchErr(() => login({ name: '', password: 'x', ip: '10.0.0.9', now: T0 + i }));
const ipBlocked = catchErr(() => login({ name: '', password: 'x', ip: '10.0.0.9', now: T0 + 9 }));
ok('无名时按 IP 限流：第 9 次 → 429', Boolean(ipBlocked) && ipBlocked.status === 429);
const ipOther = catchErr(() => login({ name: '', password: 'x', ip: '10.0.0.10', now: T0 + 9 }));
ok('另一个 IP 不受牵连', Boolean(ipOther) && ipOther.status === undefined && ipOther.message === '账号或密码不正确');

// 账号优先于 IP：同一账号换 IP 仍共用同一计数桶
resetLoginThrottle();
for (let i = 1; i <= 8; i++) catchErr(() => login({ name: '限流账号', password: 'wrong', ip: `10.1.0.${i}`, now: T0 + i }));
const nameOverIp = catchErr(() => login({ name: '限流账号', password: 'limit123', ip: '10.2.0.1', now: T0 + 9 }));
ok('先取账号再取 IP：换 IP 不能绕过账号限流', Boolean(nameOverIp) && nameOverIp.status === 429);
// 路由层：不改路由，验证 /api/auth/login 真把限流错误以 429 抛出（进程内假 app，不起服务）
const { registerAuthRoutes } = await import('../src/routes/auth.js');
const routes = new Map();
registerAuthRoutes({ get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) });
const loginRoute = routes.get('POST /api/auth/login');
const fakeCtx = (body) => ({ body: async () => body, json: () => {}, headers: {}, params: {}, query: {} });
const callRoute = async (body) => { try { await loginRoute(fakeCtx(body)); return null; } catch (e) { return e; } };
createUser({ name: '路由限流', password: 'route123', role: 'client' });
for (let i = 1; i <= 8; i++) catchErr(() => login({ name: '路由限流', password: 'wrong' }));
const routeBlocked = await callRoute({ name: '路由限流', password: 'route123' });
ok('路由：第 9 次登录返回 429', Boolean(routeBlocked) && routeBlocked.status === 429, routeBlocked && String(routeBlocked.message));
ok('路由：429 文案与错误码原样透出（未被包成 400）', Boolean(routeBlocked) && routeBlocked.message === '尝试过于频繁，请稍后再试' && routeBlocked.code === 'TOO_MANY_LOGIN_ATTEMPTS');
resetLoginThrottle();
const routeNormal = await callRoute({ name: '路由限流', password: 'wrong' });
ok('路由：阈值内失败仍走原 400 包装', Boolean(routeNormal) && routeNormal.status === 400 && routeNormal.message === '登录失败：账号或密码不正确', routeNormal && String(routeNormal.message));
resetLoginThrottle();

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
