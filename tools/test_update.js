/* 版本守卫回归：update.json 拉取 / 级别判定 / 逾期安全模式 / 自 reload 次数上限
 * 跑法：node tools/test_update.js
 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LOCAL_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8')).version;

function makeChrome(opts = {}) {
  const calls = { icon: [], badgeText: [], reload: 0, proxySet: [], alarms: [] };
  const store = Object.assign({}, opts.store || {});
  const settings = { mode: 'pac_script' };
  const listeners = {};
  const api = {
    storage: {
      local: {
        get: (keys) => {
          if (typeof keys === 'string') {
            const o = {}; o[keys] = store[keys]; return Promise.resolve(o);
          }
          if (Array.isArray(keys)) {
            const o = {}; keys.forEach((k) => { o[k] = store[k]; }); return Promise.resolve(o);
          }
          return Promise.resolve(Object.assign({}, store));
        },
        set: (obj) => { Object.assign(store, obj); return Promise.resolve(); }
      }
    },
    proxy: {
      settings: {
        get: () => Promise.resolve({ value: Object.assign({}, settings), levelOfControl: 'controlled_by_this_extension' }),
        set: (d) => { calls.proxySet.push(d && d.value); if (d && d.value) settings.mode = d.value.mode; return Promise.resolve(); },
        clear: () => Promise.resolve(),
        onChange: { addListener() {} }
      }
    },
    action: {
      setIcon: (o) => calls.icon.push(o && o.path),
      setBadgeText: (o) => calls.badgeText.push((o && o.text) || ''),
      setBadgeBackgroundColor: () => {}
    },
    tabs: {
      query: () => Promise.resolve([{ url: 'https://www.baidu.com/' }]),
      onActivated: { addListener() {} },
      onUpdated: { addListener() {} }
    },
    alarms: {
      create: (n) => { calls.alarms.push(n); return Promise.resolve(); },
      clear: () => Promise.resolve(),
      onAlarm: { addListener: (fn) => { listeners.alarm = fn; } }
    },
    webRequest: { onCompleted: { addListener() {} }, onBeforeRequest: { addListener() {} } },
    runtime: {
      id: 'test-extension',
      getManifest: () => ({ version: opts.version || LOCAL_VERSION }),
      getURL: (p) => 'chrome-extension://test-extension/' + p,
      reload: () => { calls.reload++; },
      onInstalled: { addListener: (fn) => { listeners.installed = fn; } },
      onStartup: { addListener: (fn) => { listeners.startup = fn; } },
      onMessage: { addListener: (fn) => { listeners.message = fn; } }
    }
  };
  return { api, calls, store, listeners, settings };
}

function loadBackground(opts) {
  const m = makeChrome(opts);
  const ctx = {
    chrome: m.api,
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setInterval, clearInterval,
    Promise, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController,
    Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error, parseInt, parseFloat, isNaN,
    fetch: opts.fetch || (() => Promise.reject(new Error('offline in test')))
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  ctx.importScripts = (...files) => {
    files.forEach((f) => vm.runInContext(fs.readFileSync(path.join(ROOT, f), 'utf8'), ctx, { filename: f }));
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8'), ctx, { filename: 'background.js' });
  return { ctx, ...m };
}

function fetchJson(obj) {
  return () => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(JSON.stringify(obj)) });
}

function ask(b, msg) {
  return new Promise((resolve) => {
    const ok = b.listeners.message({ type: msg }, {}, (r) => resolve(r));
    if (ok === false) resolve(null);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (detail ? '  → ' + detail : '')); }
}

const REMOTE = (over = {}) => Object.assign({
  version: '9.9.9', releasedAt: '2030-01-01T00:00:00Z', channel: 'stable',
  level: 'optional', minSupported: '0.0.1', pacRev: 'x', notes: 'n', forceReason: '', deadlineHours: 24
}, over);

async function main() {
  console.log('\n[场景 A] 远端有更新 → pending + 面板可用的状态字段');
  {
    const b = loadBackground({ fetch: fetchJson(REMOTE()) });
    await sleep(200);
    const r = await ask(b, 'getState');
    check('getState 带 localVersion', r.localVersion === LOCAL_VERSION, r.localVersion);
    check('update.state=pending', r.update && r.update.state === 'pending', JSON.stringify(r.update));
    check('未逾期 → 不开安全模式', r.safeMode === false);
    check('cfg.mode 保持用户设定', r.cfg.mode !== 'direct' || r.cfg._safeMode !== true);
  }

  console.log('\n[场景 B] forced + minSupported 高于本地 → level 升级为 forced');
  {
    const b = loadBackground({ fetch: fetchJson(REMOTE({ level: 'optional', minSupported: '99.0.0', forceReason: '旧版判定错误' })) });
    await sleep(200);
    const r = await ask(b, 'getState');
    check('level=forced', r.update.level === 'forced', r.update && r.update.level);
    check('forceReason 透传', r.update.forceReason === '旧版判定错误');
  }

  console.log('\n[场景 C] forced 逾期 → 安全模式（全直连），不改写用户存储');
  {
    const b = loadBackground({ fetch: fetchJson(REMOTE({ minSupported: '99.0.0', deadlineHours: 1 })) });
    await sleep(200);
    // 把首次发现时间往前挪 3 小时，模拟逾期
    b.store.updateStatus.firstSeenAt = Date.now() - 3 * 3600e3;
    const r = await ask(b, 'getState');
    check('safeMode=true', r.safeMode === true);
    check('生效模式变成 direct', r.cfg.mode === 'direct', r.cfg.mode);
    check('用户存储里的 mode 没被改写', !(b.store.cfg && b.store.cfg.mode === 'direct'), JSON.stringify(b.store.cfg && b.store.cfg.mode));
    // 逾期降级由每分钟的 healthTick（zhilu-health alarm）真正下发
    b.listeners.alarm({ name: 'zhilu-health' });
    await sleep(300);
    check('写了 direct 代理', b.settings.mode === 'direct', b.settings.mode);
  }

  console.log('\n[场景 D] 拉取失败 → checkfailed，不影响分流');
  {
    const b = loadBackground({ fetch: () => Promise.reject(new Error('net down')) });
    await sleep(200);
    const r = await ask(b, 'getState');
    check('state=checkfailed', r.update && r.update.state === 'checkfailed', r.update && r.update.state);
    check('没进安全模式', r.safeMode === false);
    check('代理仍是 pac_script', b.settings.mode === 'pac_script', b.settings.mode);
  }

  console.log('\n[场景 E] applyUpdate → reload 最多 2 次，之后转人工');
  {
    const b = loadBackground({ fetch: fetchJson(REMOTE()) });
    await sleep(200);
    const r1 = await ask(b, 'applyUpdate');
    await sleep(350);
    check('第 1 次返回 ok', r1 && r1.ok === true, JSON.stringify(r1));
    check('调用了 reload 一次', b.calls.reload === 1, String(b.calls.reload));
    const r2 = await ask(b, 'applyUpdate');
    await sleep(350);
    check('第 2 次仍 ok', r2 && r2.ok === true);
    const r3 = await ask(b, 'applyUpdate');
    check('第 3 次转手动', r3 && r3.ok === false && /chrome:\/\/extensions/.test(r3.reason || ''), JSON.stringify(r3));
    check('reload 没有无限刷', b.calls.reload === 2, String(b.calls.reload));
  }

  console.log('\n[场景 F] 已是最新 → 不提示');
  {
    const b = loadBackground({ fetch: fetchJson(REMOTE({ version: LOCAL_VERSION, minSupported: '0.0.1' })) });
    await sleep(200);
    const r = await ask(b, 'getState');
    check('state=uptodate', r.update && r.update.state === 'uptodate', r.update && r.update.state);
    check('safeMode=false', r.safeMode === false);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
