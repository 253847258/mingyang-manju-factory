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
const { createUser, login, identityOf, can, authEnabled, listUsers, disableUser, setPassword } = await import('../src/auth.js');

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

console.log(`\n=== 结果：${pass} 通过 / ${fail} 失败 ===`);
process.exit(fail ? 1 : 0);
