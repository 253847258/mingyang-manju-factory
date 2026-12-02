// 应用外壳：导航、上下文注入、模块装载
import { api, TOKEN_KEY } from './lib/api.js';
import { el, toast, confirmDialog, modal, injectStyle, fmtNum } from './lib/ui.js';
import { computeWheel } from './lib/compute-wheel.js';

const MODULES = [
  { id: 'actors', title: '明星演员矩阵', icon: '🎭', file: './views/actors.js', desc: '宫格矩阵画布 · 明星档案 · 文生图/参考生图' },
  { id: 'adapt', title: '小说改编', icon: '📥', file: './views/adapt.js', desc: '上传小说 → 剧本 / 角色 / 场景 / 道具 / 提示词 / 资产清单' },
  { id: 'novel', title: '小说工坊', icon: '📖', file: './views/novel.js', desc: '高级创作模式：大纲 → 完整章节（100 题材 / 200 角色 / 1000 万字）' },
  { id: 'script', title: '剧本工厂', icon: '🎬', file: './views/script.js', desc: '小说 → 漫剧/电影剧本 → 分镜提示词' },
  { id: 'render', title: '制作台', icon: '🎞', file: './views/render.js', desc: '分镜 → 关键帧 → 视频 → 整集成片' },
  { id: 'editor', title: '后期精修', icon: '✂️', file: './views/editor.js', desc: '多轨轻剪 · 审片打点 · 版本溯源' },
  { id: 'assets', title: '资产库', icon: '🗂️', file: './views/assets.js', desc: '实体资产 · 版本快照 · 血缘追踪 · 成本与订单' },
  { id: 'production', title: '生产看板', icon: '📊', file: './views/production.js', desc: '多项目/多集进度 · 阻塞 · 预算 · 订单摘要' },
  { id: 'studio', title: '制片 Agent', icon: '🎬', file: './views/studio.js', desc: '一句话需求 → 全自动制片流水线（付费阶段人工闸门）' },
  { id: 'settings', title: '设置', icon: '⚙️', file: './views/settings.js', desc: 'LLM / 出图后端 / 数据备份' },
];

const state = {
  current: null,
  view: null,           // { mount, unmount }
  meta: null,
  health: null,
  offline: false,       // /api/health 探测是否失败
  loaded: {},           // moduleId -> module
};

// ---------------- 全局错误兜底 + 离线提示 ----------------
const ERROR_BAR_ID = 'global-error-bar';
const OFFLINE_CHIP_ID = 'offline-chip';
const seenErrorKeys = new Map();   // 去重：同类错误只累加次数
let errorBar = null;
let errorBarMsg = null;
let errorBarCount = null;
let healthInFlight = false;

function shortErrorText(value, max = 240) {
  let text = '';
  if (value instanceof Error) text = value.message || value.name || 'Error';
  else if (typeof value === 'string') text = value;
  else if (value && typeof value === 'object') {
    text = value.message || value.reason || value.error || '';
    if (!text) { try { text = JSON.stringify(value); } catch { text = String(value); } }
  }
  text = String(text || '未知错误').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function dismissGlobalErrors() {
  if (errorBar) errorBar.style.display = 'none';
  document.body.classList.remove('gebar-open');
  seenErrorKeys.clear();   // 关闭后同类错误再次出现应重新提示
}

function ensureErrorBar() {
  if (errorBar && document.body.contains(errorBar)) return errorBar;
  injectStyle('global-error-ui', `
    #${ERROR_BAR_ID}{position:fixed;top:0;left:0;right:0;z-index:9999;display:flex;align-items:center;gap:10px;height:40px;padding:0 14px;background:linear-gradient(180deg,rgba(127,29,29,.97),rgba(96,22,28,.97));border-bottom:1px solid rgba(255,95,109,.55);box-shadow:0 8px 24px rgba(0,0,0,.45);color:#ffe4e6;font-size:12.5px;}
    #${ERROR_BAR_ID} .ge-icon{flex:none;font-size:14px;}
    #${ERROR_BAR_ID} .ge-msg{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;}
    #${ERROR_BAR_ID} .ge-count{flex:none;padding:1px 8px;border-radius:999px;background:rgba(255,255,255,.16);font-variant-numeric:tabular-nums;font-size:11px;display:none;}
    #${ERROR_BAR_ID} .ge-close{flex:none;width:24px;height:24px;display:grid;place-items:center;border:1px solid rgba(255,255,255,.22);border-radius:6px;background:rgba(255,255,255,.08);color:#ffe4e6;cursor:pointer;line-height:1;padding:0;}
    #${ERROR_BAR_ID} .ge-close:hover{background:rgba(255,255,255,.18);}
    body.gebar-open{padding-top:40px;}
    body.gebar-open #app{height:calc(100vh - 40px);}
  `);
  errorBarMsg = el('span', { class: 'ge-msg', id: 'global-error-message' });
  errorBarCount = el('span', { class: 'ge-count', id: 'global-error-count' });
  errorBar = el('div', { id: ERROR_BAR_ID, role: 'alert', 'aria-live': 'assertive' }, [
    el('span', { class: 'ge-icon', 'aria-hidden': 'true' }, ['⚠️']),
    errorBarMsg,
    errorBarCount,
    el('button', {
      id: 'global-error-close',
      class: 'ge-close',
      type: 'button',
      title: '关闭错误提示',
      'aria-label': '关闭错误提示',
      onclick: dismissGlobalErrors,
    }, ['✕']),
  ]);
  document.body.append(errorBar);
  return errorBar;
}

function reportGlobalError(value, kind = 'error', where = '') {
  const summary = shortErrorText(value);
  const key = `${kind}|${summary}|${where}`;
  const prev = seenErrorKeys.get(key);
  if (prev) {
    prev.count += 1;
    prev.at = Date.now();
  } else {
    if (seenErrorKeys.size >= 100) seenErrorKeys.delete(seenErrorKeys.keys().next().value);  // 防止无限增长
    seenErrorKeys.set(key, { count: 1, at: Date.now() });
  }
  ensureErrorBar();
  const count = seenErrorKeys.get(key)?.count || 1;
  const total = [...seenErrorKeys.values()].reduce((a, x) => a + x.count, 0);
  errorBarMsg.textContent = summary;
  errorBarMsg.title = where ? `${summary}\n位置：${where}` : summary;
  if (count > 1) {
    errorBarCount.textContent = `×${count}`;
    errorBarCount.title = `同类错误已出现 ${count} 次（已去重合并）`;
    errorBarCount.style.display = 'inline-block';
  } else if (total > 1) {
    errorBarCount.textContent = `${seenErrorKeys.size} 类 / ${total} 次`;
    errorBarCount.title = `已捕获 ${seenErrorKeys.size} 类错误、共 ${total} 次（重复错误已合并）`;
    errorBarCount.style.display = 'inline-block';
  } else {
    errorBarCount.textContent = '';
    errorBarCount.style.display = 'none';
  }
  errorBar.style.display = 'flex';
  document.body.classList.add('gebar-open');
}

function safeReportGlobalError(value, kind, where) {
  try { reportGlobalError(value, kind, where); }
  catch (e) { try { console.error('[app] 全局错误条渲染失败', e); } catch { /* ignore */ } }
}

// 顶层异常：只上报，不拦截默认控制台输出
window.onerror = function (message, source, lineno, colno, error) {
  const where = source ? `${String(source).split('/').pop()}:${lineno ?? '?'}:${colno ?? '?'}` : '';
  safeReportGlobalError(error || message, 'error', where);
  return false;
};

// 未处理的 Promise 拒绝
window.addEventListener('unhandledrejection', (event) => {
  safeReportGlobalError(event?.reason || '未处理的 Promise 拒绝', 'rejection');
});

// 顶栏「后端离线」chip：health 探测失败时显示，恢复后移除
function renderOfflineChip(err) {
  const box = document.getElementById('status-chips');
  if (!box) return;
  let chip = document.getElementById(OFFLINE_CHIP_ID);
  if (!state.offline) {
    if (chip) chip.remove();
    return;
  }
  if (!chip) {
    chip = el('span', {
      id: OFFLINE_CHIP_ID,
      class: 'chip err clickable',
      onclick: () => refreshStatus(),
    }, ['🔌 后端离线']);
    box.prepend(chip);
  }
  chip.title = `健康检查失败：${shortErrorText(err)}\n点击立即重试`;
}

function ctxFor(id) {
  return {
    api,
    meta: state.meta,
    toast,
    confirm: confirmDialog,
    modal,
    go: (target) => navigate(target),
    watchJob: api.watchJob,
    health: () => state.health,
    compute: computeWheel,
  };
}

async function loadModule(mod) {
  if (state.loaded[mod.id]) return state.loaded[mod.id];
  try {
    // 先探测文件是否存在（避免 SPA 回退把 index.html 当模块返回，产生 MIME 报错）
    const head = await fetch(mod.file, { method: 'HEAD' }).catch(() => null);
    const ct = head?.headers?.get('content-type') || '';
    if (head && !head.ok) { console.warn(`[app] 模块 ${mod.id} 文件不存在（HTTP ${head.status}）`); return null; }
    if (ct && !/javascript/i.test(ct)) { console.warn(`[app] 模块 ${mod.id} 文件尚未生成（content-type=${ct}）`); return null; }
    const m = await import(mod.file);
    state.loaded[mod.id] = m;
    return m;
  } catch (err) {
    console.warn(`[app] 模块 ${mod.id} 加载失败：`, err);
    return null;
  }
}

function notReady(mod, err) {
  return el('div', { class: 'mod-loading' }, [
    el('div', { style: { fontSize: '34px' } }, [mod.icon]),
    el('div', { style: { fontWeight: 600, color: 'var(--text)' } }, [`${mod.title} 模块尚未就绪`]),
    el('div', { class: 'small', text: `前端文件 ${mod.file} 加载失败或后端路由未安装。` }),
    el('div', { class: 'small muted', text: String(err?.message || err || '') }),
    el('button', { class: 'btn', onclick: () => location.reload() }, ['重新加载页面']),
  ]);
}

async function navigate(id, opts = {}) {
  const mod = MODULES.find((m) => m.id === id) || MODULES[0];
  if (state.current === mod.id && !opts.force) return;
  if (state.view?.unmount) { try { state.view.unmount(); } catch (e) { console.warn(e); } }
  state.view = null;
  state.current = mod.id;
  location.hash = `#/${mod.id}`;
  document.querySelectorAll('.nav button').forEach((b) => b.classList.toggle('active', b.dataset.id === mod.id));
  const rootEl = document.getElementById('view-root');
  rootEl.innerHTML = '';
  const loading = el('div', { class: 'mod-loading' }, [el('div', { class: 'spinner' }), el('div', { text: `正在装载 ${mod.title}…` })]);
  rootEl.append(loading);

  const m = await loadModule(mod);
  if (!m || typeof m.mount !== 'function') { rootEl.innerHTML = ''; rootEl.append(notReady(mod, m ? '未导出 mount()' : '模块文件缺失')); return; }
  rootEl.innerHTML = '';
  try {
    await m.mount(rootEl, ctxFor(mod.id));
    state.view = m;
  } catch (err) {
    console.error(err);
    rootEl.innerHTML = '';
    rootEl.append(notReady(mod, err));
  }
}

async function refreshStatus() {
  if (healthInFlight) return;   // 避免定时器与手动重试并发
  healthInFlight = true;
  try {
    const h = await api.get('/api/health');
    state.health = h;
    state.offline = false;
    const box = document.getElementById('status-chips');
    box.innerHTML = '';
    const llmOk = h.llm?.ready;
    const imgOk = h.image?.ready;
    box.append(
      el('span', {
        class: `chip clickable ${llmOk ? 'ok' : 'warn'}`,
        title: '点击进入设置页配置 LLM',
        onclick: () => navigate('settings'),
      }, [`🤖 `, el('b', { text: h.llm?.provider === 'mock' ? '离线模板' : (h.llm?.model || 'LLM') }), llmOk ? ' ✓' : ' 未配置']),
      el('span', {
        class: `chip clickable ${imgOk ? 'ok' : 'warn'}`,
        title: h.image?.note || '',
        onclick: () => navigate('settings'),
      }, [`🖼 `, el('b', { text: h.image?.backend || '出图' }), imgOk ? ' ✓' : ' 未就绪']),
      el('span', { class: 'chip', title: '演员 / 定妆图 / 小说 / 章节 / 剧本 / 镜头' },
        [`📊 `, el('b', { text: `${fmtNum(h.counts?.actors)} 演员` }), ` / ${fmtNum(h.counts?.images)} 图 / ${fmtNum(h.counts?.chapters)} 章 / ${fmtNum(h.counts?.shots)} 镜`]),
      el('span', { class: 'chip', title: '数据目录' }, [el('b', { text: 'v' + h.version })]),
    );
    renderOfflineChip();   // 后端恢复后清掉残留的离线 chip
    // 队列暂停横幅（预算/额度自动暂停或人工暂停）：全局可见，一眼能看到「为什么不动了」并一键恢复
    try {
      const ps = await (await fetch('/api/queue/state')).json();
      if (ps?.paused) {
        box.append(el('span', {
          class: 'chip err clickable',
          title: `${ps.reason || '队列已暂停'}\n排队中 ${Object.values(ps.stats || {}).reduce((a, x) => a + (x.pending || 0), 0)} 个任务（未丢失）\n点击恢复队列`,
          onclick: async () => {
            try {
              const r = await (await fetch('/api/queue/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
              if (r?.ok) { location.reload(); } else { alert('恢复失败：' + (r?.error || '未知')); }
            } catch (e) { alert('恢复失败：' + e.message); }
          },
        }, [`⏸ 队列已暂停 `, el('b', { text: ps.auto === false ? '人工' : '预算/额度' }), ' · 点击恢复']));
      }
    } catch { /* 暂停状态读不到不影响主流程 */ }
  } catch (err) {
    state.offline = true;
    const box = document.getElementById('status-chips');
    if (box) box.innerHTML = '';
    renderOfflineChip(err);
  } finally {
    healthInFlight = false;
  }
}

async function ensureLogin() {
  let st = null;
  try { st = await (await fetch('/api/auth/status')).json(); } catch { return true; }
  if (!st?.enabled) return true;
  const token = (() => { try { return localStorage.getItem(TOKEN_KEY); } catch { return null; } })();
  if (token) {
    try {
      const me = await (await fetch('/api/auth/status', { headers: { authorization: `Bearer ${token}` } })).json();
      if (me?.user) { state.user = me.user; return true; }
    } catch { /* ignore */ }
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
  }
  showLogin();
  return false;
}

function showLogin() {
  const app = document.getElementById('app');
  app.innerHTML = '';
  const name = el('input', { class: 'inp', placeholder: '账号', autocomplete: 'username' });
  const pass = el('input', { class: 'inp', type: 'password', placeholder: '密码', autocomplete: 'current-password' });
  const err = el('div', { style: { color: '#f87171', fontSize: '12px', minHeight: '16px' } });
  const btn = el('button', { class: 'chip', style: { padding: '8px 18px', cursor: 'pointer' } }, ['登录']);
  const submit = async () => {
    err.textContent = '';
    btn.disabled = true; btn.textContent = '登录中…';
    try {
      const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: name.value.trim(), password: pass.value }) });
      const j = await r.json();
      if (!r.ok || !j.token) throw new Error(j.error || '登录失败');
      localStorage.setItem(TOKEN_KEY, j.token);
      location.reload();
    } catch (e) { err.textContent = e.message || String(e); btn.disabled = false; btn.textContent = '登录'; }
  };
  btn.addEventListener('click', submit);
  pass.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
  app.append(el('div', { style: { minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--bg,#0f1016)' } }, [
    el('div', { style: { width: '320px', display: 'flex', flexDirection: 'column', gap: '10px', padding: '26px', borderRadius: '14px', background: 'var(--panel,#171822)', border: '1px solid var(--line,#2a2a36)' } }, [
      el('div', { style: { fontSize: '17px', fontWeight: '700' }, text: '🎬 铭扬漫剧自动化工厂' }),
      el('div', { style: { fontSize: '12px', opacity: 0.7 }, text: '请使用账号登录（管理员可分配项目范围）' }),
      name, pass, err, btn,
    ]),
  ]));
  setTimeout(() => name.focus(), 50);
}

async function bootstrap() {
  injectStyle('app-base', '');
  if (!(await ensureLogin())) return;
  window.addEventListener('app-auth-required', () => { try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ } location.reload(); });
  const app = document.getElementById('app');
  app.innerHTML = '';
  const topbar = el('div', { class: 'topbar' }, [
    el('div', { class: 'brand' }, [
      el('span', { class: 'logo' }, ['🎬']),
      el('div', {}, [el('div', { text: '铭扬漫剧自动化工厂' }), el('small', { text: '明星定妆 → 小说 → 剧本分镜 一体化生产' })]),
    ]),
    el('div', { class: 'nav' }, MODULES.map((m) => el('button', { dataset: { id: m.id }, title: m.desc, onclick: () => navigate(m.id) }, [
      el('span', { text: m.icon }), el('span', { text: m.title }),
    ]))),
    el('div', { class: 'spacer' }),
    el('div', { class: 'status-chips', id: 'status-chips' }, [el('span', { class: 'chip' }, ['连接中…'])]),
  ]);
  const viewRoot = el('div', { class: 'view-root', id: 'view-root' });
  app.append(topbar, viewRoot);

  try { state.meta = await api.get('/api/meta'); }
  catch (e) { console.warn('meta 加载失败', e); }

  refreshStatus();
  setInterval(refreshStatus, 20000);

  if (/^#[^/]/.test(location.hash || '')) location.hash = '#/' + location.hash.slice(1);   // 路由别名：#studio → #/studio
  const hash = (location.hash || '').replace('#/', '');
  await navigate(MODULES.some((m) => m.id === hash) ? hash : 'actors');
}

window.addEventListener('hashchange', () => {
  if (/^#[^/]/.test(location.hash || '')) { location.hash = '#/' + location.hash.slice(1); return; }   // 路由别名：#studio → #/studio
  const id = (location.hash || '').replace('#/', '');
  if (id && id !== state.current) navigate(id);
});

bootstrap();
export { navigate, state, MODULES };
