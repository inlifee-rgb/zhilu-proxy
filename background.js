/* 智路 · CN 智能分流代理 — background service worker
 * 核心：用 chrome.proxy + PAC 直接接管 Chrome 的代理决策。
 * 与 Clash Verge 的「系统代理」开关完全无关。
 */
importScripts('data-cn.js');

const DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'smart',            // smart | direct | allproxy
  proxyHost: '127.0.0.1',
  proxyPort: 7897,          // 实测本机 Clash Verge mixed-port
  forceDirect: [],
  forceProxy: [],
  dnsCheck: true,
  cnDomainList: true,
  failOpen: true,           // 代理端口不通时自动直连，避免全网断网
  unknownPolicy: 'direct',  // direct | proxy —— 解析不出归属时默认直连，绝不盲目丢掉代理
  clashApiHost: '127.0.0.1',
  clashApiPort: 9097,
  clashSecret: 'set-your-secret'
});

let offline = false;
let applying = false;
let pendingApply = false;
let missCount = 0;
let lastError = '';
let lastLivenessError = '';
let cachedCfg = null;   // 供 webRequest 同步判定路由，避免每条请求都 await 存储

/* ------------------------------------------------------- rule data (P0) --- */
/* 规则库自动更新：构建时 data-cn.js 提供离线基线；运行时从 APNIC 拉最新 CN
 * 段存入 storage，加载时用存储版覆盖全局 CSV——buildPac / classifyHost /
 * traffic 全部自动用新版，无需改判定逻辑。拉取失败静默保留旧规则。
 * 域名库人工维护，始终用内置 CN_DOMAIN_CSV。 */
const APNIC_URL = 'https://ftp.apnic.net/apnic/stats/apnic/delegated-apnic-latest';
let ACTIVE_META = (typeof CN_DATA_META !== 'undefined')
  ? Object.assign({}, CN_DATA_META) : { v4: 0, v6: 0, domains: 0, generated: '—' };
const BUILTIN_META = Object.assign({}, ACTIVE_META);

function todayStamp() { return new Date().toISOString().slice(0, 10); }

/* 解析 APNIC delegated 文本 -> {v4:[cidr],v6:[cidr]}。不折叠 CIDR：
 * PAC 的 _init4 按 /24 分桶逐条匹配，条数多一点不影响正确性，且省去复杂的
 * 运行时地址聚合。size 必须是 2 的幂（ipv4），ipv6 直接是前缀长度。 */
function parseApnic(text) {
  const v4 = [], v6 = [], seen = new Set();
  for (const raw of String(text).split(/\r?\n/)) {
    if (!raw.startsWith('apnic|')) continue;
    const p = raw.trim().split('|');
    if (p.length < 6 || p[1] !== 'CN') continue;
    const kind = p[2], addr = p[3], sizeRaw = p[4];
    const key = kind + ':' + addr + ':' + sizeRaw;
    if (seen.has(key)) continue;
    seen.add(key);
    if (kind === 'ipv4') {
      const n = Number(sizeRaw);
      if (!n || (n & (n - 1))) continue;              // 非 2 的幂：跳过
      v4.push(addr + '/' + (32 - Math.log2(n)));
    } else if (kind === 'ipv6') {
      const pre = Number(sizeRaw);
      if (isFinite(pre) && pre >= 0 && pre <= 128) v6.push(addr + '/' + pre);
    }
  }
  return { v4, v6 };
}

/* 从 storage 读取已保存的规则并覆盖全局 CSV；无存储时用内置基线。 */
async function applyStoredRules() {
  let saved = null;
  try { const s = await chrome.storage.local.get('rules'); saved = s && s.rules; } catch (_) {}
  if (saved && typeof saved.v4 === 'string' && typeof saved.v6 === 'string' &&
      saved.v4.length > 100 && saved.v6.length > 20) {
    CN_V4_CSV = saved.v4;
    CN_V6_CSV = saved.v6;
    G4 = null; V6 = null;                              // 重建索引缓存
    pacStaticCache = { sig: '', text: '' };            // 规则变了，PAC 静态段必须重建
    ACTIVE_META = Object.assign({}, saved.meta || {}, { live: true });
  } else {
    ACTIVE_META = Object.assign({}, BUILTIN_META, { live: false });
  }
}

/* 拉取并落库；返回统一结果。任何异常都不改动现有规则。 */
async function updateRulesFromApnic() {
  const ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), 15000) : null;
  try {
    const resp = await fetch(APNIC_URL, ctl ? { signal: ctl.signal, cache: 'no-store' } : { cache: 'no-store' });
    if (!resp || !resp.ok) throw new Error('HTTP ' + (resp && resp.status));
    const parsed = parseApnic(await resp.text());
    if (parsed.v4.length < 3000 || parsed.v6.length < 300) {
      throw new Error('APNIC 数据不完整 (' + parsed.v4.length + '/' + parsed.v6.length + ')');
    }
    const meta = {
      generated: todayStamp(), source: 'APNIC delegated-apnic-latest (live)',
      v4: parsed.v4.length, v6: parsed.v6.length,
      domains: CN_DOMAIN_CSV.split(',').filter(Boolean).length,
      fetchedAt: Date.now(), live: true
    };
    await chrome.storage.local.set({ rules: { v4: parsed.v4.join(','), v6: parsed.v6.join(','), meta } });
    pacStaticCache = { sig: '', text: '' };
    await applyStoredRules();
    return { ok: true, meta: ACTIVE_META };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* 规则库年龄（天）：基于生效规则的 fetchedAt 或内置 generated。 */
function rulesAgeDays() {
  const t = ACTIVE_META.fetchedAt || (ACTIVE_META.generated ? Date.parse(ACTIVE_META.generated) : 0);
  if (!t) return null;
  return Math.max(0, Math.floor((Date.now() - t) / 86400000));
}

/* ------------------------------------------- IP 归属判定引擎 (v2.0 核心) --- */
/* 判定原则（v2.0 起强制）：先解析目标域名的真实 IP → 看 IP 归属 → 中国直连、
 * 境外才走代理。域名库只做「已知站点」的快速路径，不再是唯一依据；
 * 解析不出结果时按 unknownPolicy 处理（默认直连），绝不因为「库没收录」就丢代理。 */
const PAC_REV = 'ip-first-2.0.0';        // 强制刷新标记：版本变了就重建 PAC

/* 境内公共 DoH（JSON 接口）。阿里/DNSPod 解析结果直连可达，Cloudflare 仅兜底。 */
const DOH_ENDPOINTS = [
  { url: 'https://223.5.5.5/resolve?name=', name: 'AliDNS' },
  { url: 'https://doh.pub/dns-query?name=', name: 'DNSPod' },
  { url: 'https://cloudflare-dns.com/dns-query?name=', name: 'Cloudflare' }
];

/* CNAME 链指向这些域，说明背后是中国 CDN —— IP 看着在境外/GIA 也算国内站点。 */
const CN_CNAME_SUFFIX = [
  '.cn', '.kunlun.com', '.kunlunca.com', '.kunlungr.com', '.cdngslb.com',
  '.aliyuncs.com', '.alicdn.com', '.qcloudcdn.com', '.myqcloud.com',
  '.tencent-cloud.net', '.chinacache.com', '.cdntip.com', '.wscdns.com',
  '.wscloudcdn.com', '.bdydns.com', '.bdstatic.com', '.bcebos.com',
  '.qbox.me', '.qiniucdn.com', '.21cn.net', '.cngslb.com', '.dnspod.net'
];

const HOSTMAP_MAX = 1500;                 // PAC 里最多塞多少条「域名→归属」
const TTL_DIRECT = 12 * 3600e3;           // 国内结论缓存 12h
const TTL_PROXY = 3 * 3600e3;             // 境外结论缓存 3h
const TTL_UNKNOWN = 10 * 60e3;            // 解析失败 10 分钟后再试

let HOSTMAP = Object.create(null);        // host -> { d:1直连/0代理, r:原因, t:时间戳 }
let hostmapReady = false;
let pacRefreshTimer = null;
let hostmapSaveTimer = null;
const inflight = new Map();               // host -> Promise（并发去重）

function hostFingerprint() {
  const keys = Object.keys(HOSTMAP);
  return PAC_REV + '#' + keys.length;
}

function pruneHostmap() {
  const keys = Object.keys(HOSTMAP);
  if (keys.length <= HOSTMAP_MAX) return;
  keys.sort((a, b) => (HOSTMAP[a].t || 0) - (HOSTMAP[b].t || 0));
  for (const k of keys.slice(0, keys.length - HOSTMAP_MAX)) delete HOSTMAP[k];
}

/* PAC 只需要「域名→直连/代理」的布尔结论，用紧凑对象注入。 */
function hostmapForPac() {
  const out = Object.create(null);
  for (const k of Object.keys(HOSTMAP)) out[k] = HOSTMAP[k].d === 1 ? 1 : 0;
  return out;
}

async function loadHostmap() {
  try {
    const s = await chrome.storage.local.get('hostmap');
    if (s && s.hostmap && typeof s.hostmap === 'object') {
      for (const k of Object.keys(s.hostmap)) {
        const e = s.hostmap[k];
        if (e && (e.d === 0 || e.d === 1)) HOSTMAP[k] = { d: e.d, r: String(e.r || ''), t: Number(e.t) || 0 };
      }
    }
  } catch (_) {}
  hostmapReady = true;
}

function saveHostmap() {
  if (hostmapSaveTimer) return;
  hostmapSaveTimer = setTimeout(() => {
    hostmapSaveTimer = null;
    const snap = {};
    for (const k of Object.keys(HOSTMAP)) snap[k] = HOSTMAP[k];
    chrome.storage.local.set({ hostmap: snap }).catch(() => {});
  }, 4000);
}

function rememberHost(host, d, r) {
  const prev = HOSTMAP[host];
  HOSTMAP[host] = { d: d ? 1 : 0, r: String(r || ''), t: Date.now() };
  pruneHostmap();
  saveHostmap();
  // 结论变化才重建 PAC：新域名第一次解析完成就要让 PAC 用上，旧结论不变则不折腾
  if (!prev || prev.d !== HOSTMAP[host].d) schedulePacRefresh();
}

function schedulePacRefresh() {
  if (pacRefreshTimer) return;
  pacRefreshTimer = setTimeout(async () => {
    pacRefreshTimer = null;
    try {
      const cfg = cachedCfg || await getCfg();
      if (!cfg.enabled || cfg.mode !== 'smart') return;
      await apply(cfg);
      refreshRouteBadge();
    } catch (_) {}
  }, 2500);
}

function isIpLiteral(h) { return ip2n(h) >= 0 || String(h).indexOf(':') >= 0; }

/* DoH 解析：一次拿到 A 记录 + CNAME 链。境内接口优先，取第一个有结果的。 */
async function dohResolve(host, type) {
  for (const ep of DOH_ENDPOINTS) {
    const url = ep.url + encodeURIComponent(host) + '&type=' + (type || 'A');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    try {
      const r = await fetch(url, {
        signal: ctl.signal, cache: 'no-store',
        headers: { accept: 'application/dns-json' }
      });
      if (!r || !r.ok) continue;
      const j = await r.json();
      const ans = (j && (j.Answer || j.answer)) || [];
      const ips = [], cnames = [];
      for (const a of ans) {
        const t = Number(a && a.type);
        const data = String((a && a.data) || '');
        if (t === 1) ips.push(data);
        else if (t === 28 && !ips.length) ips.push(data);
        else if (t === 5) cnames.push(data.replace(/\.$/, '').toLowerCase());
      }
      if (ips.length || cnames.length) return { ips, cnames, source: ep.name };
    } catch (_) { /* 换下一个 DoH */ }
    finally { clearTimeout(timer); }
  }
  return { ips: [], cnames: [], source: '' };
}

/* 归属判定：任一 IP 落在中国网段 → 中国；否则看 CNAME 是否指向国内 CDN；
 * 都否且确实有 IP → 境外；一点线索都没有 → unknown（交给 unknownPolicy）。 */
function judgeOwnership(ips, cnames) {
  for (const ip of ips) {
    if (ip.indexOf(':') >= 0 ? in6(ip) : in4(ip)) {
      return { verdict: 'cn', reason: 'IP ' + ip + ' 属中国网段' };
    }
  }
  for (const c of cnames) {
    for (const suf of CN_CNAME_SUFFIX) {
      if (c === suf.slice(1) || c.slice(-suf.length) === suf) {
        return { verdict: 'cn', reason: 'CNAME 指向国内 CDN ' + c };
      }
    }
  }
  if (ips.length) return { verdict: 'overseas', reason: 'IP ' + ips[0] + ' 在境外' };
  return { verdict: 'unknown', reason: '解析不到 IP' };
}

/* 解析 + 判定 + 落缓存；同一个域名并发请求共用一次解析。 */
function resolveOwnership(host) {
  if (inflight.has(host)) return inflight.get(host);
  const p = (async () => {
    let r = await dohResolve(host, 'A');
    // 只有 IPv6 记录的站点（AAAA）也要能判归属
    if (!r.ips.length && !r.cnames.length) {
      const r6 = await dohResolve(host, 'AAAA');
      if (r6.ips.length || r6.cnames.length) r = r6;
    }
    const j = judgeOwnership(r.ips, r.cnames);
    return { host, ips: r.ips, cnames: r.cnames, source: r.source, verdict: j.verdict, reason: j.reason };
  })().finally(() => inflight.delete(host));
  inflight.set(host, p);
  return p;
}

function cacheEntryFresh(e) {
  if (!e) return false;
  const ttl = e.d === 0 ? TTL_PROXY : TTL_DIRECT;
  return Date.now() - (e.t || 0) < ttl;
}

/* 面向判定/说明的统一入口：优先用缓存，必要时真解析一次。
 * 返回 { decision:'direct'|'proxy'|'unknown', via, detail, ips, cname, reason, cached } */
async function explainHost(rawHost, opts) {
  const fresh = !!(opts && opts.fresh);
  const budgetMs = (opts && opts.budgetMs) || 0;
  let host = String(rawHost || '').toLowerCase();
  while (host.charAt(host.length - 1) === '.') host = host.slice(0, -1);
  if (!host) return { decision: 'unknown', via: '无主机名', detail: '', ips: [] };

  const isLiteral = isIpLiteral(host);
  if (isLiteral) {
    const cn = host.indexOf(':') >= 0 ? in6(host) : in4(host);
    return {
      decision: cn ? 'direct' : 'proxy',
      via: cn ? '中国 IP 网段' : '境外 IP',
      detail: host, ips: [host], cached: true
    };
  }

  let e = HOSTMAP[host];
  if (!fresh && cacheEntryFresh(e)) {
    return {
      decision: e.d === 1 ? 'direct' : 'proxy',
      via: '实时 IP 归属判定（缓存）', detail: e.r, ips: [], cached: true
    };
  }

  let job = resolveOwnership(host);
  if (budgetMs > 0) {
    job = await Promise.race([
      job,
      new Promise((res) => setTimeout(() => res(null), budgetMs))
    ]);
    if (!job) {
      // 预算内没解析完：先按现有结论/未知策略回答，后台解析完会自己刷新 PAC
      if (e) return { decision: e.d === 1 ? 'direct' : 'proxy', via: '上次判定结果', detail: e.r, ips: [], cached: true };
      const dflt = (cachedCfg && cachedCfg.unknownPolicy) === 'proxy' ? 'proxy' : 'direct';
      return { decision: dflt, via: '解析中 · 暂按稳妥策略', detail: '正在后台解析 ' + host + ' 的 IP', ips: [], cached: false };
    }
  }
  const r = await job;
  if (r.verdict === 'cn') {
    rememberHost(host, 1, r.reason);
    return { decision: 'direct', via: '实时 IP 归属判定', detail: r.reason, ips: r.ips, cname: r.cnames[0] || '', source: r.source };
  }
  if (r.verdict === 'overseas') {
    rememberHost(host, 0, r.reason);
    return { decision: 'proxy', via: '实时 IP 归属判定', detail: r.reason, ips: r.ips, source: r.source };
  }
  const dflt = (cachedCfg && cachedCfg.unknownPolicy) === 'proxy' ? 'proxy' : 'direct';
  return {
    decision: dflt,
    via: dflt === 'direct' ? '解析不到归属 · 稳妥直连' : '解析不到归属 · 按设置走代理',
    detail: host + ' 未解析出 IP，先不盲目丢进代理', ips: [], source: r.source
  };
}

/* 预热队列：请求一出现就把域名送去做 DoH 解析，未知新站也能在首屏之后拿到正确归属 */
const prewarmQueue = [];
let prewarmActive = 0;
const prewarmSeen = new Map();
function prewarmHost(host) {
  const h = String(host || '').toLowerCase();
  if (!h || h.length > 100 || isIpLiteral(h)) return;
  if (h === 'localhost' || h.slice(-6) === '.local') return;
  if (isLocal(h)) return;
  const now = Date.now();
  const last = prewarmSeen.get(h) || 0;
  if (now - last < 5 * 60e3) return;
  const e = HOSTMAP[h];
  if (cacheEntryFresh(e)) return;
  prewarmSeen.set(h, now);
  if (prewarmSeen.size > 3000) prewarmSeen.clear();
  if (prewarmQueue.length > 200) return;
  prewarmQueue.push(h);
  pumpPrewarm();
}
function pumpPrewarm() {
  while (prewarmActive < 3 && prewarmQueue.length) {
    const h = prewarmQueue.shift();
    prewarmActive++;
    resolveOwnership(h)
      .then((r) => {
        if (r.verdict === 'cn') rememberHost(h, 1, r.reason);
        else if (r.verdict === 'overseas') rememberHost(h, 0, r.reason);
      })
      .catch(() => {})
      .finally(() => { prewarmActive--; pumpPrewarm(); });
  }
}

/* ---------------------------------------------------------------- PAC --- */
/* PAC 判定顺序（v2.0）：
 *   1) 本地/保留地址 → 直连
 *   2) 用户强制直连 / 强制代理
 *   3) 已解析缓存 HOSTMAP（SW 用 DoH 查过真实 IP 的结论）→ 直接用
 *   4) .cn 后缀 + 内置中国域名库（已知站点快速路径）
 *   5) 实时 dnsResolve → 命中中国网段直连；明确解析到境外 IP 才走代理
 *   6) 解析不出来 → 按 UNKNOWN_DIRECT（默认直连），不再"未知即代理"
 */
const PAC_BODY = `
function _ip2n(s){
  var p=String(s||'').split('.');
  if(p.length!==4) return -1;
  for(var i=0;i<4;i++){var x=+p[i];if(!(x>=0&&x<=255))return -1;}
  return ((((+p[0])<<24)|((+p[1])<<16)|((+p[2])<<8)|(+p[3]))>>>0);
}
var _G4=null;
function _init4(){
  if(_G4)return;
  _G4={};
  var a=CN_V4_CSV.split(',');
  for(var i=0;i<a.length;i++){
    var q=a[i].split('/');if(q.length<2)continue;
    var n=_ip2n(q[0]);if(n<0)continue;
    var p=+q[1];if(!(p>=0&&p<=32))continue;
    var m=p===0?0:((0xFFFFFFFF<<(32-p))>>>0);
    n=(n&m)>>>0;
    var b=n>>>24;
    if(!_G4[b])_G4[b]=[];
    _G4[b].push([n,m]);
  }
}
function _in4(ip){
  _init4();
  var n=_ip2n(ip);if(n<0)return false;
  var arr=_G4[n>>>24]||[];
  for(var i=0;i<arr.length;i++)if(((n&arr[i][1])>>>0)===arr[i][0])return true;
  return false;
}
function _v6groups(s){
  s=String(s||'').toLowerCase().split('%')[0];
  if(s.indexOf('::')>=0){
    var halves=s.split('::');if(halves.length>2)return null;
    var l=halves[0]?halves[0].split(':').filter(Boolean):[];
    var r=halves[1]?halves[1].split(':').filter(Boolean):[];
    var miss=8-l.length-r.length;if(miss<1)return null;
    var g=l.concat(new Array(miss).fill('0'),r);
    if(g.length!==8)return null;
    return g.map(function(x){return parseInt(x,16);});
  }
  var a=s.split(':');if(a.length!==8)return null;
  return a.map(function(x){return parseInt(x,16);});
}
var _V6=null;
function _init6(){
  if(_V6)return;
  _V6=[];
  var a=CN_V6_CSV.split(',');
  for(var i=0;i<a.length;i++){
    var q=a[i].split('/');if(q.length<2)continue;
    var g=_v6groups(q[0]),p=+q[1];
    if(g&&p>=0&&p<=128)_V6.push([g,p]);
  }
}
function _in6(ip){
  _init6();
  var g=_v6groups(ip);if(!g)return false;
  for(var i=0;i<_V6.length;i++){
    var e=_V6[i],ok=true;
    for(var k=0;k<e[1];k++){
      var idx=k>>3,bit=7-(k&7);
      if(((e[0][idx]>>bit)&1)!==((g[idx]>>bit)&1)){ok=false;break;}
    }
    if(ok)return true;
  }
  return false;
}
function _ends(h,d){return h===d||h.slice(-(d.length+1))==='.'+d;}
function _local(h){
  if(h==='localhost'||h==='::1'||h.slice(-6)==='.local')return true;
  var n=_ip2n(h);if(n<0)return false;
  var b=n>>>24,c=(n>>>16)&255;
  return b===127||b===10||b===0||
    (b===192&&c===168)||(b===172&&c>=16&&c<=31)||
    (b===169&&c===254);
}
function _cnDomain(h){
  if(h.slice(-3)==='.cn')return true;
  var a=CN_DOMAIN_CSV.split(',');
  for(var i=0;i<a.length;i++)if(a[i]&&_ends(h,a[i]))return true;
  return false;
}
function _has(o,k){return Object.prototype.hasOwnProperty.call(o,k);}
function FindProxyForURL(url,host){
  var h=String(host||'').toLowerCase();
  while(h.charAt(h.length-1)==='.')h=h.slice(0,-1);
  if(!h)return 'DIRECT';
  if(OPT.local&&_local(h))return 'DIRECT';
  var i;
  for(i=0;i<DIRECT_LIST.length;i++)if(DIRECT_LIST[i]&&_ends(h,DIRECT_LIST[i]))return 'DIRECT';
  for(i=0;i<PROXY_LIST.length;i++)if(PROXY_LIST[i]&&_ends(h,PROXY_LIST[i]))return PROXY_ENDPOINT;
  /* ① 已解析缓存：SW 用 DoH 查过真实 IP 并判过归属的域名，直接照结论走 */
  if(HOSTMAP&&_has(HOSTMAP,h))return HOSTMAP[h]?'DIRECT':PROXY_ENDPOINT;
  /* ② 已知中国站点快速路径 */
  if(OPT.domains&&_cnDomain(h))return 'DIRECT';
  /* ③ 实时解析真实 IP 判归属：中国 IP 直连，明确境外 IP 才走代理 */
  if(OPT.dns){
    var literal=(_ip2n(h)>=0||h.indexOf(':')>=0);
    var ip=literal?h:dnsResolve(h);
    if(ip&&ip!=='0.0.0.0'){
      if(ip.indexOf(':')>=0){if(_in6(ip))return 'DIRECT';}
      else if(_in4(ip))return 'DIRECT';
      return PROXY_ENDPOINT;
    }
  }
  /* ④ 解析不出归属 ≠ 境外：绝不把可能是国内的站点丢进代理（旧版最大误判） */
  return UNKNOWN_DIRECT?'DIRECT':PROXY_ENDPOINT;
}
`;

function normList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((x) => String(x || '').trim().toLowerCase().replace(/^\./, '').replace(/^https?:\/\//, '').split('/')[0])
    .filter(Boolean)
    .slice(0, 500);
}

let pacStaticCache = { sig: '', text: '' };
function buildPac(cfg) {
  const port = Number(cfg.proxyPort) > 0 ? Number(cfg.proxyPort) : 7897;
  const host = String(cfg.proxyHost || '127.0.0.1').trim();
  // 静态段（规则库 + 配置 + PAC 模板）只在规则/配置变化时重建；
  // 域名归属缓存每次都要变，单独拼在尾部，避免为了几百条缓存反复序列化 115KB 规则。
  const sig = [
    PAC_REV, host, port,
    CN_V4_CSV.length, CN_V6_CSV.length, CN_DOMAIN_CSV.length,
    !!cfg.dnsCheck, !!cfg.cnDomainList, cfg.unknownPolicy,
    JSON.stringify(normList(cfg.forceDirect)), JSON.stringify(normList(cfg.forceProxy))
  ].join('|');
  if (pacStaticCache.sig !== sig) {
    const lines = [
      '// Zhilu PAC rev ' + PAC_REV + ' - IP-first: CN IP direct, overseas via proxy',
      'var CN_V4_CSV = ' + JSON.stringify(CN_V4_CSV) + ';',
      'var CN_V6_CSV = ' + JSON.stringify(CN_V6_CSV) + ';',
      'var CN_DOMAIN_CSV = ' + JSON.stringify(CN_DOMAIN_CSV) + ';',
      'var UNKNOWN_DIRECT = ' + ((cfg.unknownPolicy === 'proxy') ? 'false' : 'true') + ';',
      'var PROXY_ENDPOINT = ' + JSON.stringify('PROXY ' + host + ':' + port) + ';',
      'var DIRECT_LIST = ' + JSON.stringify(normList(cfg.forceDirect)) + ';',
      'var PROXY_LIST = ' + JSON.stringify(normList(cfg.forceProxy)) + ';',
      'var OPT = ' + JSON.stringify({ local: true, dns: !!cfg.dnsCheck, domains: !!cfg.cnDomainList }) + ';',
      PAC_BODY
    ];
    // Chrome 强制 pacScript.data 为纯 ASCII：中文注释/域名一律转成 \uXXXX 转义。
    const raw = lines.join('\n');
    pacStaticCache = {
      sig,
      text: /[^\x00-\x7F]/.test(raw)
        ? raw.replace(/[^\x00-\x7F]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'))
        : raw
    };
  }
  // HOSTMAP 放在最后：PAC 脚本整体执行完才会调 FindProxyForURL，顺序不影响取值
  return pacStaticCache.text + '\nvar HOSTMAP = ' + JSON.stringify(hostmapForPac()) + ';\n';
}

/* -------------------------------------- 当前页面路由判定（与 PAC 同规则） --- */
/* 出口探测只回答「代理通道是否通」，不能回答「当前页面走哪条路」。
 * 这里用与 PAC 完全相同的规则对当前标签域名做静态判定，并给出命中依据，
 * 让面板能明确显示 baidu.com → 直连、google.com → 走代理。 */
function ip2n(s) {
  const p = String(s || '').split('.');
  if (p.length !== 4) return -1;
  for (const x0 of p) { const x = +x0; if (!(x >= 0 && x <= 255)) return -1; }
  return ((((+p[0]) << 24) | ((+p[1]) << 16) | ((+p[2]) << 8) | (+p[3])) >>> 0);
}
let G4 = null;
function init4() {
  if (G4) return;
  G4 = {};
  for (const q of CN_V4_CSV.split(',')) {
    const parts = q.split('/'); if (parts.length < 2) continue;
    const n = ip2n(parts[0]); if (n < 0) continue;
    const p = +parts[1]; if (!(p >= 0 && p <= 32)) continue;
    const m = p === 0 ? 0 : ((0xFFFFFFFF << (32 - p)) >>> 0);
    const b = ((n & m) >>> 0) >>> 24;
    (G4[b] || (G4[b] = [])).push([(n & m) >>> 0, m]);
  }
}
function in4(ip) {
  init4();
  const n = ip2n(ip); if (n < 0) return false;
  for (const e of (G4[n >>> 24] || [])) if (((n & e[1]) >>> 0) === e[0]) return true;
  return false;
}
function v6groups(s) {
  s = String(s || '').toLowerCase().split('%')[0];
  if (s.indexOf('::') >= 0) {
    const halves = s.split('::'); if (halves.length > 2) return null;
    const l = halves[0] ? halves[0].split(':').filter(Boolean) : [];
    const r = halves[1] ? halves[1].split(':').filter(Boolean) : [];
    const miss = 8 - l.length - r.length; if (miss < 1) return null;
    const g = l.concat(new Array(miss).fill('0'), r);
    return g.length === 8 ? g.map((x) => parseInt(x, 16)) : null;
  }
  const a = s.split(':'); if (a.length !== 8) return null;
  return a.map((x) => parseInt(x, 16));
}
let V6 = null;
function init6() {
  if (V6) return;
  V6 = [];
  for (const q of CN_V6_CSV.split(',')) {
    const parts = q.split('/'); if (parts.length < 2) continue;
    const g = v6groups(parts[0]), p = +parts[1];
    if (g && p >= 0 && p <= 128) V6.push([g, p]);
  }
}
function in6(ip) {
  init6();
  const g = v6groups(ip); if (!g) return false;
  for (const e of V6) {
    let ok = true;
    for (let k = 0; k < e[1]; k++) {
      const idx = k >> 3, bit = 7 - (k & 7);
      if (((e[0][idx] >> bit) & 1) !== ((g[idx] >> bit) & 1)) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}
function ends(h, d) { return h === d || h.slice(-(d.length + 1)) === '.' + d; }
function isLocal(h) {
  if (h === 'localhost' || h === '::1' || h.slice(-6) === '.local') return true;
  const n = ip2n(h); if (n < 0) return false;
  const b = n >>> 24, c = (n >>> 16) & 255;
  return b === 127 || b === 10 || b === 0 || (b === 192 && c === 168) ||
    (b === 172 && c >= 16 && c <= 31) || (b === 169 && c === 254);
}
function isCnDomain(h) {
  if (h.slice(-3) === '.cn') return true;
  for (const d of CN_DOMAIN_CSV.split(',')) if (d && ends(h, d)) return true;
  return false;
}
/* 返回 { decision:'direct'|'proxy', via:'命中依据', detail } */
function classifyHost(rawHost, cfg) {
  let h = String(rawHost || '').toLowerCase();
  while (h.charAt(h.length - 1) === '.') h = h.slice(0, -1);
  if (!h) return { decision: 'direct', via: '无主机名', detail: '' };

  // 模式优先：全局直连 / 全局代理 / 离线降级
  if (!cfg.enabled) return { decision: 'direct', via: '扩展已暂停', detail: '当前未接管 Chrome' };
  if (cfg.mode === 'direct') return { decision: 'direct', via: '全部直连模式', detail: '所有流量都直连' };
  if (offline && cfg.failOpen) return { decision: 'direct', via: '代理离线自动直连', detail: '代理端口未响应，临时直连' };
  if (cfg.mode === 'allproxy') {
    if (isLocal(h)) return { decision: 'direct', via: '本地地址', detail: h };
    return { decision: 'proxy', via: '全部代理模式', detail: '所有流量都走代理' };
  }

  // smart 模式：顺序与 PAC 的 FindProxyForURL 完全一致
  if (isLocal(h)) return { decision: 'direct', via: '本地/保留地址', detail: h };
  for (const d of normList(cfg.forceDirect)) {
    if (d && ends(h, d)) return { decision: 'direct', via: '自定义强制直连', detail: d };
  }
  for (const d of normList(cfg.forceProxy)) {
    if (d && ends(h, d)) return { decision: 'proxy', via: '自定义强制代理', detail: d };
  }
  // 已解析缓存：SW 用 DoH 查过真实 IP 的结论，优先于域名库
  const hm = HOSTMAP[h];
  if (hm && (hm.d === 0 || hm.d === 1)) {
    return {
      decision: hm.d === 1 ? 'direct' : 'proxy',
      via: '实时 IP 归属判定',
      detail: hm.r || h
    };
  }
  if (cfg.cnDomainList && isCnDomain(h)) {
    const isCnTld = h.slice(-3) === '.cn';
    return { decision: 'direct', via: isCnTld ? '.cn 域名' : '中国域名库', detail: h };
  }
  // 字面 IP：用中国 IP 段判定（域名场景 PAC 会 dnsResolve，这里只回答字面量）
  if (cfg.dnsCheck && (ip2n(h) >= 0 || h.indexOf(':') >= 0)) {
    const hit = h.indexOf(':') >= 0 ? in6(h) : in4(h);
    if (hit) return { decision: 'direct', via: '中国 IP 网段', detail: h };
    return { decision: 'proxy', via: '境外 IP', detail: h };
  }
  // 还没解析过的新域名：不再默认代理。默认直连（可在设置里改成代理）
  if (cfg.unknownPolicy === 'proxy') {
    return { decision: 'proxy', via: '未知归属 · 按设置走代理', detail: h + ' 尚未解析出 IP' };
  }
  return { decision: 'direct', via: '未知归属 · 稳妥直连', detail: h + ' 尚未解析出 IP，先不走代理' };
}

/* ------------------------------------------------------------- traffic --- */
/* 流量统计：webRequest 观察模式（MV3 无 blocking，观察不影响转发速度）。
 * 每条请求用与 PAC 同源的 classifyHost 归到 direct / proxy，累计请求数与
 * 传输字节（上传取 requestBody.contentLength，下载取响应 Content-Length）。
 * 只统计 http(s)，并排除扩展自身探测域名，避免自测流量污染统计。 */
const traffic = {
  direct: { bytes: 0, requests: 0 },
  proxy:  { bytes: 0, requests: 0 },
  startedAt: Date.now()
};
const SELF_PROBE_RE = /(^|\.)(cloudflare\.com|ipip\.net)$/i;
function trafficBucket(url) {
  let u;
  try { u = new URL(url); } catch (_) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const h = (u.hostname || '').toLowerCase();
  if (!h || h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || SELF_PROBE_RE.test(h)) return null;
  const d = classifyHost(h, cachedCfg || DEFAULTS);
  return d.decision === 'proxy' ? traffic.proxy : traffic.direct;
}
function num(v) { const n = Number(v); return isFinite(n) && n > 0 ? n : 0; }
function initTrafficObserver() {
  const wr = chrome.webRequest;
  if (!wr || !wr.onBeforeRequest || !wr.onCompleted) return; // 测试桩/旧版无 webRequest：安全降级
  try {
    wr.onBeforeRequest.addListener((d) => {
      const b = trafficBucket(d.url);
      if (!b) return;
      b.requests += 1;
      try { if (d.requestBody && d.requestBody.contentLength != null) b.bytes += num(d.requestBody.contentLength); } catch (_) {}
      // 顺手把这个域名送去做 IP 归属解析：新开的国内站点下一跳就能拿到正确结论
      try { prewarmHost(new URL(d.url).hostname); } catch (_) {}
    }, { urls: ['http://*/*', 'https://*/*'] }, ['requestBody']);

    wr.onCompleted.addListener((d) => {
      const b = trafficBucket(d.url);
      if (!b) return;
      try {
        const hs = d.responseHeaders || [];
        for (const h of hs) {
          if (h && h.name && h.name.toLowerCase() === 'content-length') { b.bytes += num(h.value); break; }
        }
      } catch (_) {}
    }, { urls: ['http://*/*', 'https://*/*'] }, ['responseHeaders']);
  } catch (e) { console.warn('[智路] 流量观察未启用:', e && e.message); }
}
initTrafficObserver();

/* ------------------------------------------------------------- state --- */
async function getCfg() {
  const stored = await chrome.storage.local.get('cfg');
  cachedCfg = Object.assign({}, DEFAULTS, stored.cfg || {});
  // 强制更新逾期：分流降级为全直连（安全模式），用户配置本身不被改写
  if (updateSafeMode()) {
    cachedCfg._baseMode = cachedCfg.mode;
    cachedCfg.mode = 'direct';
    cachedCfg._safeMode = true;
  }
  return cachedCfg;
}

async function setCfg(patch) {
  const stored = await chrome.storage.local.get('cfg');
  const base = Object.assign({}, DEFAULTS, stored.cfg || {});
  await chrome.storage.local.set({ cfg: Object.assign({}, base, patch || {}) });
  offline = false;
  const next = await getCfg();
  await apply(next);
  return next;
}

function badge(text, color) {
  try {
    chrome.action.setBadgeText({ text: text || '' });
    chrome.action.setBadgeBackgroundColor({ color: color || '#2563EB' });
  } catch (e) { /* badge 不影响主功能 */ }
}

/* 工具栏图标：反映「当前活动标签页」实际走哪条路。
 * 直连=绿点 / 走代理=紫点 / 暂停或无法判定=灰点 / 写入失败=红点。
 * 用 setIcon 切换「猫头+小色点」的整套图标（tools/make_icons.py 生成），
 * 不再用 badge 文字——'●' 会渲染成难看的「黑点套绿框」，'CN' 更是误导。 */
const ICON_PATHS = {
  direct:  { 16: 'icons/icon-direct-16.png', 32: 'icons/icon-direct-32.png', 48: 'icons/icon-direct-48.png', 128: 'icons/icon-direct-128.png' },
  proxy:   { 16: 'icons/icon-proxy-16.png', 32: 'icons/icon-proxy-32.png', 48: 'icons/icon-proxy-48.png', 128: 'icons/icon-proxy-128.png' },
  off:     { 16: 'icons/icon-off-16.png', 32: 'icons/icon-off-32.png', 48: 'icons/icon-off-48.png', 128: 'icons/icon-off-128.png' },
  unknown: { 16: 'icons/icon-off-16.png', 32: 'icons/icon-off-32.png', 48: 'icons/icon-off-48.png', 128: 'icons/icon-off-128.png' },
  error:   { 16: 'icons/icon-error-16.png', 32: 'icons/icon-error-32.png', 48: 'icons/icon-error-48.png', 128: 'icons/icon-error-128.png' }
};
let lastIconKind = '';
let lastActualMode = 'unknown';   // 上次成功读到的代理模式：proxy 读取超时时兜底
function badgeDot(kind, force) {
  // 清掉旧的 badge 文字（旧版本可能留下 CN / ●，必须抹掉）
  try { chrome.action.setBadgeText({ text: '' }); } catch (_) {}
  if (!force && kind === lastIconKind) return;
  lastIconKind = kind;
  try { chrome.action.setIcon({ path: ICON_PATHS[kind] || ICON_PATHS.unknown }); }
  catch (e) { /* 图标切换失败不影响代理主功能 */ }
}

/* 取当前活动标签。SW 刚唤醒的那一瞬间 chrome.tabs 往往还没就绪：
 * 直接 query({active,currentWindow}) 可能返回空数组，于是被当成「无法判定」
 * 刷成灰点——而 16px 下灰点几乎看不见，表现就是「状态灯没了」。
 * 这里按窗口维度逐级退让，确保拿到真实标签。 */
async function activeTab() {
  const tries = [
    { active: true, currentWindow: true },
    { active: true, lastFocusedWindow: true },
    { active: true }
  ];
  for (const q of tries) {
    try {
      const tabs = await chrome.tabs.query(q);
      if (tabs && tabs[0]) return tabs[0];
    } catch (_) { /* 继续下一档 */ }
  }
  return null;
}

/* 读当前活动标签的 host，用与 PAC 同源的 classifyHost 判定后刷新角标。
 * 完全防御性：任何一步失败只落灰点，绝不影响代理主功能。 */
async function refreshRouteBadge(opts) {
  const force = !!(opts && opts.force);
  const retry = (opts && opts.retry) || 0;
  // 有新版本时角标优先报更新（红点），用户处理完再回到路由色
  if (updateBadgePending()) { badgeDot('error', force); return; }
  try {
    const cfg = cachedCfg || await getCfg();
    if (!cfg || !cfg.enabled) { badgeDot('off', force); return; }
    const tab = await activeTab();
    const url = (tab && (tab.url || tab.pendingUrl)) || '';
    // 拿不到标签地址（SW 刚醒 / 窗口还没就绪）：这次先不动灯，短延迟重试。
    // 绝不能在「查不到」时刷成灰点——16px 下灰点几乎不可见，观感就是灯丢了。
    if (!url) {
      if (retry < 3) setTimeout(() => refreshRouteBadge({ force, retry: retry + 1 }), 300);
      else badgeDot('unknown', force);
      return;
    }
    let host = '';
    if (/^https?:\/\//i.test(url)) {
      try { host = new URL(url).hostname; } catch (_) { host = ''; }
    }
    // 图标要反映「真实 IP 归属」：缓存命中是毫秒级，未命中时最多等 900ms 回落到静态判定
    let d = host ? classifyHost(host, cfg) : null;
    if (host) {
      try {
        const ex = await explainHost(host, { budgetMs: 900 });
        d = { decision: ex.decision, via: ex.via, detail: ex.detail };
      } catch (_) {}
    }
    badgeDot(d ? d.decision : 'unknown', force);
  } catch (_) {
    badgeDot('unknown', force);
  }
}

/* Chrome/Edge 各版本对 proxy.settings 的参数签名校验差异很大：
 * - 新版严格 schema 拒绝 'scope' 属性（Unexpected property 'scope'）
 * - 部分版本不接受纯 Promise 风格，要求显式 callback（callback does not match required signature）
 * - get/clear 的 details 是必需参数
 * 统一走「显式 details + 显式 callback」的官方签名，并兼容仍返回 Promise 的版本。 */
function proxyCall(method, details) {
  let settled = false;
  let resolveFn;
  let rejectFn;
  const promise = new Promise((resolve, reject) => { resolveFn = resolve; rejectFn = reject; });
  const done = (err, val) => {
    if (settled) return;
    settled = true;
    if (err) rejectFn(err); else resolveFn(val);
  };
  try {
    const ret = chrome.proxy.settings[method](
      details === undefined ? {} : details,
      function (result) {
        const le = (typeof chrome.runtime !== 'undefined' && chrome.runtime.lastError) || null;
        done(le ? new Error(le.message) : null, result);
      }
    );
    // 少数版本即使传了 callback 也会返回 Promise，双保险
    if (ret && typeof ret.then === 'function') ret.then((r) => done(null, r), (e) => done(e));
  } catch (e) {
    done(e);
  }
  return promise;
}
function proxySet(value) { return proxyCall('set', { value: value }); }
function proxyClear() { return proxyCall('clear', {}); }
function proxyGet() { return proxyCall('get', {}); }

/* 配置期望的 Chrome 代理模式（用于冷启动快速比对，避免无谓重写 PAC）。 */
function expectMode(cfg) {
  if (!cfg || !cfg.enabled) return 'system';
  if (cfg.mode === 'direct') return 'direct';
  if (cfg.mode === 'allproxy') return 'fixed_servers';
  return 'pac_script';
}

async function apply(cfg) {
  if (applying) { pendingApply = true; return; }
  applying = true;
  try {
    if (!cfg.enabled) {
      await proxyClear();
    } else if (cfg.mode === 'direct') {
      await proxySet({ mode: 'direct' });
    } else if (offline && cfg.failOpen) {
      await proxySet({ mode: 'direct' });
    } else if (cfg.mode === 'allproxy') {
      const port = Number(cfg.proxyPort) > 0 ? Number(cfg.proxyPort) : 7897;
      await proxySet({
        mode: 'fixed_servers',
        rules: {
          singleProxy: { scheme: 'http', host: String(cfg.proxyHost || '127.0.0.1'), port: port },
          bypassList: ['localhost', '127.0.0.1', '[::1]']
        }
      });
    } else {
      await proxySet({ mode: 'pac_script', pacScript: { data: buildPac(cfg) } });
    }
    // 关键：写入成功必须清空上一次的失败记录，否则面板红条会永远挂着（能用却报错）
    if (lastError) lastError = '';
    // 角标不再写死模式文字，改为反映当前页面实际路由（绿=直连/紫=代理）
    await refreshRouteBadge();
  } catch (err) {
    lastError = String(err && err.message ? err.message : err);
    console.error('[智路] 代理设置失败:', err);
    badgeDot('error');
  } finally {
    applying = false;
    if (pendingApply) {
      pendingApply = false;
      getCfg().then(apply);
    }
  }
}

/* ------------------------------------------------- proxy liveness --- */
async function proxyAlive(cfg) {
  const port = Number(cfg.proxyPort) > 0 ? Number(cfg.proxyPort) : 7897;
  const host = String(cfg.proxyHost || '127.0.0.1');
  let lastErr = '';
  // 连探 2 次：SW 冷启动时网络栈未就绪，单次失败不能算端口死了
  for (let attempt = 0; attempt < 2; attempt++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 2500);
    try {
      // Chrome 始终直连 loopback，所以这里探测的是 Clash 进程本身是否活着
      await fetch('http://' + host + ':' + port + '/', {
        signal: ctl.signal, mode: 'no-cors', cache: 'no-store'
      });
      lastLivenessError = '';
      return true;
    } catch (e) {
      lastErr = String(e && e.message ? e.message : e);
    } finally {
      clearTimeout(timer);
    }
  }
  lastLivenessError = lastErr;
  return false;
}

async function healthTick() {
  const cfg = await getCfg();
  // 强制更新逾期进入安全模式时，cfg 已被 getCfg 改成 direct，这里必须在提前返回前把它真正下发
  if (cfg._safeMode) await apply(cfg);
  if (!cfg.enabled || cfg.mode === 'direct') { missCount = 0; return; }
  const alive = await proxyAlive(cfg);
  if (!alive) {
    missCount++;
    // 连续 3 次（约 3 分钟）失败才降级，避免冷启动误判
    if (missCount >= 3 && !offline) {
      offline = true;
      await apply(cfg);
    }
  } else {
    missCount = 0;
    if (offline) {
      offline = false;
      await apply(cfg);
    }
  }
}

/* ----------------------------------------------------- kernel detection --- */
/* 并行探测常见本地代理内核端口；命中后读各内核的 /version 端点识别名称。
 * 只读探测，不改任何内核设置。端口不通时返回 found:false，供面板提示"先装内核"。 */
const KERNEL_PORTS = [
  { port: 7897, name: 'Clash Verge / Mihomo' },
  { port: 7890, name: 'Clash / Clash for Windows' },
  { port: 7891, name: 'Clash (备用端口)' },
  { port: 7898, name: 'Clash Verge (备用端口)' },
  { port: 9090, name: 'Clash API' },
  { port: 10809, name: 'v2rayN / v2rayA' },
  { port: 10808, name: 'v2rayN (HTTP)' },
  { port: 1080, name: 'SOCKS 代理' },
  { port: 2080, name: 'sing-box' },
  { port: 2081, name: 'sing-box (混合)' },
  { port: 2017, name: 'Surge' },
  { port: 6152, name: 'Clash Verge (旧版)' }
];

async function probePort(host, port, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || 1200);
  try {
    // no-cors：代理端口对 GET / 通常回 400/407，但只要进程在监听就不抛错
    await fetch('http://' + host + ':' + port + '/', {
      signal: ctl.signal, mode: 'no-cors', cache: 'no-store'
    });
    return true;
  } catch (e) {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function probeVersion(host, port) {
  // 各内核的只读版本端点，命中即可确认内核名/版本
  const eps = [
    { path: '/version', parse: (j) => (j && (j.version || j.Mihomo || j.Clash)) || '' },
    { path: '/v1/version', parse: (j) => (j && (j.version || j.tag)) || '' }
  ];
  for (const ep of eps) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 1000);
    try {
      const r = await fetch('http://' + host + ':' + port + ep.path, {
        signal: ctl.signal, cache: 'no-store'
      });
      if (!r.ok) continue;
      const txt = await r.text();
      let v = '';
      try { v = ep.parse(JSON.parse(txt)); } catch (e) { v = txt.slice(0, 60); }
      if (v) return String(v).slice(0, 80);
    } catch (e) { /* continue */ }
    finally { clearTimeout(timer); }
  }
  return '';
}

async function detectKernels(cfg) {
  const host = String(cfg.proxyHost || '127.0.0.1');
  const hits = await Promise.all(KERNEL_PORTS.map(async (k) => ({
    ...k, alive: await probePort(host, k.port, 1200)
  })));
  const alivePorts = hits.filter((h) => h.alive).map((h) => h.port);
  // 优先选与当前配置端口一致的，其次按 KERNEL_PORTS 顺序（Clash 系优先）
  let best = hits.find((h) => h.alive && h.port === Number(cfg.proxyPort));
  if (!best) best = hits.find((h) => h.alive);
  let version = '';
  if (best) version = await probeVersion(host, best.port);
  return {
    ok: true,
    found: !!best,
    port: best ? best.port : null,
    name: best ? best.name : '',
    version: version,
    alivePorts: alivePorts,
    checkedAt: new Date().toISOString()
  };
}

/* -------------------------------------------------- Clash API (read only) */
async function clashStatus(cfg) {
  const base = 'http://' + String(cfg.clashApiHost || '127.0.0.1') + ':' + (Number(cfg.clashApiPort) || 9097);
  const headers = cfg.clashSecret ? { Authorization: 'Bearer ' + cfg.clashSecret } : {};
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 2500);
  try {
    const vr = await fetch(base + '/version', { headers, signal: ctl.signal, cache: 'no-store' });
    if (!vr.ok) throw new Error('version HTTP ' + vr.status);
    const v = await vr.json();
    let mode = '—';
    let node = '—';
    try {
      const cr = await fetch(base + '/configs', { headers, signal: ctl.signal, cache: 'no-store' });
      if (cr.ok) {
        const c = await cr.json();
        mode = c.mode || '—';
      }
    } catch (e) { /* optional */ }
    try {
      const pr = await fetch(base + '/proxies', { headers, signal: ctl.signal, cache: 'no-store' });
      if (pr.ok) {
        const p = await pr.json();
        const groups = Object.keys(p.proxies || {})
          .map((k) => p.proxies[k])
          .filter((x) => x && x.now && (x.type === 'Selector' || x.type === 'Fallback' || x.type === 'URLTest'));
        if (groups.length) node = groups[0].now;
      }
    } catch (e) { /* optional */ }
    return { ok: true, version: v.version || '—', mode: mode, node: node };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------ IP / region --- */
/* 双通道探测：
 *  - 代理出口：请求 Cloudflare 的 cdn-cgi/trace（不限流、无需 key）—— PAC 判为海外 → 走代理
 *    → 返回出口 ip / loc(国家) / colo(机场代码)。原用 ipinfo.io 免费额度对共享出口常 429，已弃用。
 *  - 本机真实：请求国内服务 myip.ipip.net —— PAC 判为国内 → 直连 → 得到本机公网 IP/地区
 * 两个请求都经过 Chrome 网络栈，因此结果就是「用户当前实际的分流效果」，不是理论值。 */
const COUNTRY_ZH = {
  CN: '中国', HK: '中国香港', MO: '中国澳门', TW: '中国台湾', JP: '日本', KR: '韩国',
  SG: '新加坡', US: '美国', CA: '加拿大', GB: '英国', DE: '德国', FR: '法国', NL: '荷兰',
  AU: '澳大利亚', NZ: '新西兰', IN: '印度', RU: '俄罗斯', TH: '泰国', MY: '马来西亚',
  VN: '越南', PH: '菲律宾', ID: '印度尼西亚', BR: '巴西', MX: '墨西哥', IT: '意大利',
  ES: '西班牙', CH: '瑞士', SE: '瑞典', NO: '挪威', FI: '芬兰', IE: '爱尔兰', BE: '比利时',
  AT: '奥地利', PL: '波兰', TR: '土耳其', AE: '阿联酋', IL: '以色列', ZA: '南非'
};
function countryZh(code) {
  if (!code) return '—';
  const c = String(code).toUpperCase();
  return COUNTRY_ZH[c] || c;
}
function orgShort(org) {
  if (!org) return '';
  return String(org).replace(/^AS\d+\s*/i, '').replace(/\s*Co\.,?\s*Ltd\.?/gi, '').slice(0, 44);
}
// Cloudflare 机场代码 → 城市（常见节点，未列出的直接显示代码）
const CF_COLO = {
  NRT: '东京', HND: '东京', KIX: '大阪', ICN: '首尔', SIN: '新加坡', HKG: '中国香港',
  TPE: '中国台湾', LAX: '洛杉矶', SFO: '旧金山', SEA: '西雅图', ORD: '芝加哥', JFK: '纽约',
  LHR: '伦敦', CDG: '巴黎', FRA: '法兰克福', AMS: '阿姆斯特丹', SYD: '悉尼', MEL: '墨尔本'
};
async function fetchText(url, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || 8000);
  try {
    const r = await fetch(url, { signal: ctl.signal, cache: 'no-store', redirect: 'follow' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally { clearTimeout(timer); }
}
async function detectProxyExit() {
  try {
    // Cloudflare trace：纯文本 key=value，无限流、无需 API key
    const txt = await fetchText('https://www.cloudflare.com/cdn-cgi/trace', 9000);
    const kv = {};
    txt.split('\n').forEach((line) => {
      const i = line.indexOf('=');
      if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    });
    const ip = kv.ip || '';
    if (!ip) throw new Error('no ip in cloudflare trace');
    const country = kv.loc || '';
    const colo = kv.colo || '';
    const city = CF_COLO[colo] || colo || '';
    return {
      ok: true, ip: ip,
      country: country,
      countryZh: countryZh(country),
      region: '', city: city,
      org: '', colo: colo,
      place: [countryZh(country), city].filter(Boolean).join(' · ') || '—'
    };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}
async function detectLocalIp() {
  try {
    const txt = await fetchText('https://myip.ipip.net', 9000);
    // 形如：当前 IP：203.0.113.45  来自于：中国 广东 深圳  移动
    const m = txt.match(/(?:当前\s*IP|IP)\s*[：:]\s*([\d.]+)([\s\S]*)/i);
    if (!m) throw new Error('unexpected format: ' + txt.slice(0, 60));
    const place = String(m[2] || '').replace(/来自于[：:]/, '').replace(/\s+/g, ' ').trim();
    return { ok: true, ip: m[1], place: place || '—' };
  } catch (e) {
    return { ok: false, error: String(e && e.message ? e.message : e) };
  }
}
async function ipInfo() {
  const [exit, local] = await Promise.all([detectProxyExit(), detectLocalIp()]);
  let verdict = '';
  let kind = 'ok';
  if (!exit.ok || !local.ok) {
    kind = 'warn';
    verdict = '代理通道探测有一路失败，结果可能不完整';
  } else if (exit.ip === local.ip) {
    kind = 'warn';
    verdict = '代理出口与本机相同 —— 代理通道未生效';
  } else if (exit.country === 'CN') {
    kind = 'warn';
    verdict = '代理出口落在境内 —— 节点可能未生效或为国内节点';
  } else {
    verdict = '代理通道已连通（出口在境外，与本机不同）';
  }
  return { ok: true, exit: exit, local: local, verdict: verdict, kind: kind,
           checkedAt: new Date().toISOString() };
}

/* ------------------------------------------------------- update guard --- */
/* 「强制更新」分两层：
 *   - 数据层（本文件已实现）：规则库 / hostmap / PAC_REV 变了就重建 PAC，秒级生效；
 *   - 代码层（这里）：扩展只能"发现"远端有新版本，真正换磁盘文件由
 *     tools/zhilu-updater.ps1 用 git checkout 最新 tag 完成。判定到版本更新后
 *     由本文件触发 chrome.runtime.reload()，未打包扩展 reload 会重新读磁盘。
 * forced 级别超过 deadlineHours 仍未更新 → 分流降级为全直连（安全模式），
 * 宁可境外站打不开，也不让已知有问题的分流逻辑继续跑。 */
const UPDATE_URL = 'https://raw.githubusercontent.com/inlifee-rgb/zhilu-proxy/master/update.json';
const UPDATE_ALARM = 'zhilu-update';
const RELOAD_MAX_ATTEMPTS = 2;

let updateStatus = null;

function parseVer(v) {
  const m = String(v || '').trim().replace(/^v/i, '').split('.');
  return [Number(m[0]) || 0, Number(m[1]) || 0, Number(m[2]) || 0];
}
function cmpVer(a, b) {
  const x = parseVer(a), y = parseVer(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}
function localVersion() {
  try { return chrome.runtime.getManifest().version; } catch (_) { return '0.0.0'; }
}

async function loadUpdateStatus() {
  try {
    const s = await chrome.storage.local.get('updateStatus');
    if (s && s.updateStatus && s.updateStatus.remote) updateStatus = s.updateStatus;
  } catch (_) {}
}
async function saveUpdateStatus() {
  try { await chrome.storage.local.set({ updateStatus: updateStatus || {} }); } catch (_) {}
}

/* 安全模式：forced 且超过期限仍没更新 → 全直连 */
function updateSafeMode() {
  if (!updateStatus || updateStatus.level !== 'forced') return false;
  if (cmpVer(updateStatus.remote, localVersion()) <= 0) return false;
  const hours = Number(updateStatus.deadlineHours) || 24;
  return Date.now() - (Number(updateStatus.firstSeenAt) || Date.now()) > hours * 3600e3;
}

/* 拉远端版本清单：只认 GitHub raw，其它来源一律不采信 */
async function checkUpdate(opts) {
  const manual = !!(opts && opts.manual);
  const cur = localVersion();
  let remote = null, err = '';
  try {
    const txt = await fetchText(UPDATE_URL + '?t=' + Date.now(), 9000);
    remote = JSON.parse(txt);
    if (!remote || !remote.version) throw new Error('update.json 缺少 version');
  } catch (e) {
    err = String((e && e.message) || e);
    updateStatus = Object.assign({}, updateStatus || { local: cur }, {
      state: 'checkfailed', error: err, checkedAt: Date.now()
    });
    await saveUpdateStatus();
    if (manual) await apply(await getCfg());
    return updateStatus;
  }
  const prev = (updateStatus && updateStatus.remote === String(remote.version)) ? updateStatus : null;
  const newer = cmpVer(remote.version, cur) > 0;
  const level = (remote.minSupported && cmpVer(cur, remote.minSupported) < 0)
    ? 'forced' : String(remote.level || 'optional');
  updateStatus = {
    local: cur,
    remote: String(remote.version),
    level: newer ? level : 'uptodate',
    notes: String(remote.notes || ''),
    forceReason: String(remote.forceReason || ''),
    deadlineHours: Number(remote.deadlineHours) || 24,
    pacRev: String(remote.pacRev || ''),
    firstSeenAt: newer ? (prev && prev.firstSeenAt ? prev.firstSeenAt : Date.now()) : null,
    attempts: prev ? Number(prev.attempts) || 0 : 0,
    state: newer ? (prev ? (prev.state || 'pending') : 'pending') : 'uptodate',
    checkedAt: Date.now(),
    error: ''
  };
  await saveUpdateStatus();
  if (newer && updateSafeMode()) await apply(await getCfg());   // 逾期：立刻切安全模式
  refreshRouteBadge();
  return updateStatus;
}

/* 让扩展自己重载：文件已被 updater 换掉时 reload 会重新读磁盘。
 * 拿不到新代码就退化成"请手动点一次 ↺"，并且最多试 2 次，避免死循环。 */
async function trySelfReload() {
  if (!updateStatus || cmpVer(updateStatus.remote, localVersion()) <= 0) {
    return { ok: false, reason: '当前已是最新版本' };
  }
  if ((Number(updateStatus.attempts) || 0) >= RELOAD_MAX_ATTEMPTS) {
    updateStatus.state = 'manual';
    await saveUpdateStatus();
    return { ok: false, reason: '自动重载未生效，请到 chrome://extensions 点一次刷新按钮' };
  }
  updateStatus.attempts = (Number(updateStatus.attempts) || 0) + 1;
  updateStatus.state = 'reloading';
  await saveUpdateStatus();
  setTimeout(() => { try { chrome.runtime.reload(); } catch (_) {} }, 250);
  return { ok: true, attempt: updateStatus.attempts };
}

/* 工具栏角标：有新版本时压过路由色点，优先提示更新 */
function updateBadgePending() {
  const s = updateStatus;
  if (!s || !s.remote) return false;
  return cmpVer(s.remote, localVersion()) > 0;
}

/* ------------------------------------------------------------ events --- */
chrome.runtime.onInstalled.addListener(async () => {
  await applyStoredRules();
  await loadHostmap();
  await loadUpdateStatus();
  const cfg = await getCfg();
  await chrome.storage.local.set({ cfg: cfg });
  chrome.alarms.create('zhilu-health', { periodInMinutes: 1 });
  chrome.alarms.create('zhilu-rules', { periodInMinutes: 1440 });  // 规则库每日更新
  chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 360 });    // 版本自检每 6 小时
  // healthTick 会做端口探测（代理没开时最多两次 2.5s 超时），不能挡在 apply 前面：
  // 否则装完扩展第一次点图标要干等好几秒。探测结果下一分钟还会再测。
  healthTick().catch(() => {});
  await apply(cfg);
  await chrome.storage.local.set({ pacRev: PAC_REV }).catch(() => {});
});

chrome.runtime.onStartup.addListener(async () => {
  await applyStoredRules();
  await loadHostmap();
  await loadUpdateStatus();
  chrome.alarms.create('zhilu-health', { periodInMinutes: 1 });
  chrome.alarms.create('zhilu-rules', { periodInMinutes: 1440 });
  chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 360 });
  const cfg = await getCfg();
  await apply(cfg);
  await chrome.storage.local.set({ pacRev: PAC_REV }).catch(() => {});
});

/* 切换标签 / 页面导航完成 → 刷新工具栏角标，让它始终反映当前页面路由 */
if (chrome.tabs && chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener(() => { refreshRouteBadge(); });
}
if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo && changeInfo.status === 'complete') refreshRouteBadge();
  });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'zhilu-health') healthTick();
  if (alarm.name === UPDATE_ALARM) {
    (async () => {
      const st = await checkUpdate();
      if (st && st.state === 'pending') await trySelfReload();
      await apply(await getCfg());
    })().catch(() => {});
  }
  if (alarm.name === 'zhilu-rules') {
    (async () => {
      const r = await updateRulesFromApnic();
      if (r.ok) await apply(await getCfg());   // 新规则重建 PAC
    })().catch(() => {});
  }
});

chrome.proxy.settings.onChange.addListener(() => {
  // 外部改动代理时不强行抢回，避免与用户手动操作打架；下次设置变更会重新接管。
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    const cfg = await getCfg();
    switch (msg && msg.type) {
      // 面板一打开就强制重刷工具栏状态灯：SW 可能是在后台被唤醒的，
      // 那一刻拿不到活动标签，灯会停在旧值/灰点。
      case 'refreshBadge':
        await refreshRouteBadge({ force: true });
        sendResponse({ ok: true, kind: lastIconKind });
        break;
      case 'getState': {
        let actual = lastActualMode;
        let levelOfControl = 'unknown';
        let readError = '';
        try {
          // proxy 读取偶尔会卡在 Chrome 代理服务上；面板首屏不能因此被拖住。
          // 800ms 拿不到就先回上次已知值，下次 getState 再修正。
          const s = await Promise.race([
            proxyGet(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('proxy 读取超时')), 800))
          ]);
          actual = (s && s.value ? s.value.mode : 'unknown') || 'unknown';
          levelOfControl = s && s.levelOfControl ? s.levelOfControl : 'unknown';
          if (actual !== 'unknown') lastActualMode = actual;
        } catch (e) {
          readError = String(e && e.message ? e.message : e);
        }
        sendResponse({
          ok: true,
          cfg: cfg,
          offline: offline,
          missCount: missCount,
          actual: actual,
          levelOfControl: levelOfControl,
          lastError: lastError || readError,
          livenessError: lastLivenessError,
          localVersion: localVersion(),
          update: updateStatus || null,
          safeMode: !!cfg._safeMode,
          meta: Object.assign({}, ACTIVE_META, { ageDays: rulesAgeDays() })
        });
        break;
      }
      case 'checkUpdate': {
        const st = await checkUpdate({ manual: true });
        sendResponse({ ok: true, update: st, localVersion: localVersion() });
        break;
      }
      case 'applyUpdate': {
        sendResponse(await trySelfReload());
        break;
      }
      case 'retry': {
        offline = false;
        missCount = 0;
        lastError = '';
        lastLivenessError = '';
        await apply(await getCfg());
        const fresh = await proxyGet().catch(() => null);
        sendResponse({ ok: true, actual: fresh && fresh.value ? fresh.value.mode : 'unknown' });
        break;
      }
      case 'set':
        sendResponse({ ok: true, cfg: await setCfg(msg.patch) });
        break;
      case 'clashStatus':
        sendResponse(await clashStatus(cfg));
        break;
      case 'proxyAlive':
        sendResponse({ ok: await proxyAlive(cfg) });
        break;
      case 'detectKernel':
        sendResponse(await detectKernels(cfg));
        break;
      case 'ipInfo':
        sendResponse(await ipInfo());
        break;
      case 'trafficStats': {
        const uptimeSec = Math.floor((Date.now() - traffic.startedAt) / 1000);
        sendResponse({
          ok: true,
          stats: {
            direct: { bytes: traffic.direct.bytes, requests: traffic.direct.requests },
            proxy:  { bytes: traffic.proxy.bytes,  requests: traffic.proxy.requests },
            uptimeSec: uptimeSec,
            startedAt: traffic.startedAt
          }
        });
        break;
      }
      case 'rulesStatus': {
        sendResponse({ ok: true, meta: Object.assign({}, ACTIVE_META, { ageDays: rulesAgeDays() }) });
        break;
      }
      case 'updateRules': {
        const r = await updateRulesFromApnic();
        if (r.ok) await apply(await getCfg());
        sendResponse(r);
        break;
      }
      case 'currentRoute': {
        let host = '';
        let url = '';
        let title = '';
        try {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          const tab = tabs && tabs[0];
          if (tab) {
            url = tab.url || tab.pendingUrl || '';
            title = tab.title || '';
            if (url && /^https?:\/\//i.test(url)) {
              try { host = new URL(url).hostname; } catch (_) { host = ''; }
            }
          }
        } catch (_) { /* 无 tabs 权限时返回 unavailable */ }
        if (!host) {
          sendResponse({ ok: true, available: false, host: '', url: url, title: title,
            decision: { decision: 'unknown', via: '无法读取当前标签页', detail: '需 tabs 权限或非网页' } });
        } else {
          // 先给静态结论兜底，再用真实解析结果（含 IP）覆盖：
          // 面板必须能回答「这个域名解析到哪个 IP、为什么这么走」。
          const base = classifyHost(host, cfg);
          let decision = base;
          let ips = [];
          let reason = '';
          try {
            const ex = await explainHost(host, { budgetMs: 1800 });
            ips = ex.ips || [];
            reason = ex.reason || '';
            decision = { decision: ex.decision, via: ex.via,
              detail: (ex.detail || '') + (ips.length > 1 ? '（共 ' + ips.length + ' 个 IP）' : '') };
          } catch (_) {}
          sendResponse({ ok: true, available: true, host: host, url: url, title: title,
            decision: decision, ips: ips, reason: reason,
            checkedAt: new Date().toISOString() });
        }
        break;
      }
      // 手动/自动查一个域名的真实归属：返回 IP、CNAME、判定依据
      case 'explainHost': {
        const r = await explainHost(msg.host || '', { fresh: !!msg.fresh });
        sendResponse(Object.assign({ ok: true }, r));
        break;
      }
      case 'hostmapStats': {
        const keys = Object.keys(HOSTMAP);
        let direct = 0, proxy = 0;
        for (const k of keys) (HOSTMAP[k].d === 1 ? direct++ : proxy++);
        sendResponse({ ok: true, total: keys.length, direct: direct, proxy: proxy,
          max: HOSTMAP_MAX, rev: PAC_REV });
        break;
      }
      case 'clearHostmap': {
        HOSTMAP = Object.create(null);
        await chrome.storage.local.set({ hostmap: {} }).catch(() => {});
        await apply(cfg);
        sendResponse({ ok: true });
        break;
      }
      case 'testOverseas': {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 7000);
        const t0 = Date.now();
        try {
          const r = await fetch('https://www.google.com/generate_204', {
            signal: ctl.signal, cache: 'no-store', redirect: 'follow'
          });
          sendResponse({ ok: r.ok || r.status === 204, status: r.status, ms: Date.now() - t0 });
        } catch (e) {
          sendResponse({ ok: false, error: String(e && e.message ? e.message : e), ms: Date.now() - t0 });
        } finally {
          clearTimeout(timer);
        }
        break;
      }
      default:
        sendResponse({ ok: false, error: 'unknown message' });
    }
  })();
  return true; // async sendResponse
});

// SW 冷启动兜底。
// ⚠️ 代理设置是浏览器持久化的：SW 被回收再唤醒后 chrome.proxy.settings 仍然有效，
// 不需要每次冷启动都重写。旧版无条件 apply → buildPac 要拼接 + 逐字符转义约 115KB
// 规则库并写回 proxy，这段同步 CPU 会把 popup 的 getState 挡住，是「点图标半天不出面板」
// 的主因。现在先比对实际模式，一致就直接返回。
chrome.alarms.create('zhilu-health', { periodInMinutes: 1 })
  .then(() => chrome.alarms.create(UPDATE_ALARM, { periodInMinutes: 360 }))
  .then(() => applyStoredRules())
  .then(() => loadHostmap())
  .then(() => loadUpdateStatus())
  // 先把状态灯点亮，再比对代理模式：图标绝不能依赖后面的 proxy 读写是否顺利
  .then(() => { refreshRouteBadge({ force: true }); return getCfg(); })
  .then(async (c) => {
    const expected = expectMode(c);
    const cur = await proxyGet().catch(() => null);
    const actual = cur && cur.value ? cur.value.mode : 'unknown';
    // 强制刷新：判定引擎升级（PAC_REV 变化）后必须重建 PAC，
    // 否则旧 PAC 会一直挂在浏览器里继续按老规则分流。
    const s = await chrome.storage.local.get('pacRev').catch(() => ({}));
    const needForce = !s || s.pacRev !== PAC_REV;
    // 规则更新走 updateRules 显式 apply，所以这里只需比模式即可
    if (!needForce && actual === expected && !lastError) return;   // 灯已在上一步点亮
    await apply(c);
    await chrome.storage.local.set({ pacRev: PAC_REV }).catch(() => {});
  })
  // 版本守卫：启动后自检一次。只有 forced 才自动 reload（避免每次开浏览器白白重载一次），
  // optional/recommended 只亮角标 + 面板提示条，由用户点「立即更新」触发。
  .then(() => checkUpdate())
  .then((st) => {
    if (st && st.state === 'pending' && st.level === 'forced') return trySelfReload();
  })
  .catch((e) => console.error('[智路] 冷启动失败:', e));
