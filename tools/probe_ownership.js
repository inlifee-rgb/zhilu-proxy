/* 实时校验「域名 → 真实 IP → 归属 → 走直连还是代理」：
 *   node tools/probe_ownership.js www.kuaishou.com www.google.com ...
 * 直接用扩展自己的判定代码跑真实 DoH 解析，输出可核对的 IP 与结论。 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const root = path.resolve(__dirname, '..');
const noop = () => {};
const mem = {};
const chromeStub = {
  storage: {
    local: {
      get: async (k) => {
        if (k == null) return Object.assign({}, mem);
        const out = {};
        (Array.isArray(k) ? k : [k]).forEach((x) => { if (x in mem) out[x] = mem[x]; });
        return out;
      },
      set: async (o) => { Object.assign(mem, o); }
    }
  },
  proxy: { settings: {
    clear: async (d, cb) => { if (cb) cb(); },
    set: async (d, cb) => { if (cb) cb(); },
    get: async (d, cb) => { const r = { value: { mode: 'pac_script' } }; if (cb) cb(r); return r; },
    onChange: { addListener: noop }
  } },
  alarms: { create: async () => {}, onAlarm: { addListener: noop } },
  action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setIcon: noop },
  tabs: { query: async () => [], onActivated: { addListener: noop }, onUpdated: { addListener: noop } },
  runtime: { onInstalled: { addListener: noop }, onStartup: { addListener: noop }, onMessage: { addListener: noop } }
};

const ctx = { console, setTimeout, clearTimeout, AbortController, URL, Date, fetch, chrome: chromeStub };
vm.createContext(ctx);
ctx.importScripts = (f) => vm.runInContext(fs.readFileSync(path.join(root, f), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'data-cn.js'), 'utf8'), ctx);
vm.runInContext(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), ctx);

const hosts = process.argv.slice(2);
if (!hosts.length) {
  console.log('用法: node tools/probe_ownership.js <域名> [域名...]');
  process.exit(1);
}

(async () => {
  await vm.runInContext('getCfg()', ctx);
  for (const h of hosts) {
    const r = await vm.runInContext('explainHost(' + JSON.stringify(h) + ', {fresh:true})', ctx);
    const tag = r.decision === 'direct' ? '直连' : '代理';
    console.log(
      String(h).padEnd(28),
      tag.padEnd(4),
      (r.ips || []).slice(0, 3).join(',') || '—',
      '|', r.detail || ''
    );
  }
})();
