# 智路 · 智能分流代理（Chrome 扩展）

> 中国域名 / IP 直连，海外流量全部走代理。代理决策写在 Chrome 自己的 PAC 里，**不依赖任何系统代理开关**——即使 Clash / 代理客户端的「系统代理」是关闭的，装了本扩展的这个 Chrome 依然按规则分流。

![manifest v3](https://img.shields.io/badge/Manifest-V3-2563EB?style=flat-square)
![license](https://img.shields.io/badge/license-MIT-16A34A?style=flat-square)
![rules](https://img.shields.io/badge/rules-5500%20IPv4%20%2B%202019%20IPv6-7C3AED?style=flat-square)

<p align="center"><img src="cat-lounge.svg" width="120" height="100" alt="智路猫"></p>

## 37 秒看懂智路

<video src="zhilu-demo.mp4" width="100%" controls poster="cat-lounge.svg" style="max-width:900px;border-radius:12px"></video>

<p align="center"><sub>演示：智能分流 / 出口验证 / 工具栏状态点 / 智路猫动效 · 无配音，中文字幕 + 轻音乐</sub></p>

## 适用场景

如果你在国内用 Chrome，又开了本地代理客户端（Clash / Mihomo / v2rayN / sing-box 等），这个扩展解决一个很具体的问题：**让国内网站直连、国外网站走代理，且不用开代理客户端的「系统代理」开关**。

典型情况：

- **不想全局翻**：只希望 Chrome 智能分流——百度、淘宝、政府网站直连不走代理，Google、GitHub、海外服务走代理。
- **系统代理开关不便开**：公司/公用电脑没权限改系统代理，或者你不想让微信、游戏等其他软件也走代理——本扩展只管这一个 Chrome。
- **代理客户端端口乱**：装了 Clash 但 mixed-port 不是默认的 7890，扩展打开面板自动扫描端口并填入，不用手动找。
- **怕配错断网 / 怕配了没生效**：代理挂了自动临时直连（fail-open）；面板并排显示「代理出口 IP」和「本机真实 IP」，一眼看出到底有没有走代理。

一句话：**装上、允许代理权限、确认显示「PAC 智能分流」，之后开不关系统代理都由它自己分流。**

## 它能做什么

- **智能分流**：中国域名、中国 IP 段直连；其余全部走你指定的 HTTP 代理（默认 `127.0.0.1:7897`）。
- **与实际系统代理解耦**：用 `chrome.proxy` API 注入 PAC，由 Chrome 自己决策，不用开 Clash 的「系统代理」或 TUN。
- **网络出口实时探测**：面板并排显示「代理出口 IP / 地区」和「本机真实公网 IP / 地区」，并自动判定代理是否真的生效。探测请求本身经过 PAC（`cloudflare.com/cdn-cgi/trace` 走代理、`myip.ipip.net` 走直连），所以显示的是**实际分流效果**，不是理论值。
- **本地代理内核检测**：打开面板即扫描 12 个常见代理端口，识别 Clash Verge / Mihomo / v2rayN / sing-box 等内核并自动填入端口；没装内核时明确提示并给出官网安装入口，避免「配了代理却没内核」的假象。
- **fail-open**：代理端口不通时自动临时直连，不会断网；恢复后自动切回。
- **自定义规则**：域名级强制直连 / 强制代理，支持后缀匹配。
- **规则库自动更新**：每天自动从 APNIC 拉取最新中国 IP 段并重建 PAC，避免内置基线过期误判；拉取失败静默保留旧规则，始终有离线基线兜底。面板「规则覆盖」处显示更新于几天前（超 30 天标黄），诊断详情里可手动「更新规则库」；当前页面命中依据（如「中国域名库 / 中国 IP 网段 / 实时 IP 归属判定」）也在健康卡里直接显示。
- **浅色磨砂玻璃 UI + 五种交互动效**：半透明模糊卡片叠在缓缓流动的蓝紫青极光光晕上（玻璃需要底层动态色彩才透得出层次），浅色主题。
  - **液态玻璃选中**：分流模式切换时，半透明胶囊用五段关键帧模拟水滴——起步压缩、途中沿运动方向拉伸并垂直收窄（体积守恒）、过冲后回弹定格，边缘带细高光。
  - **聚光卡片**：健康卡 / 内核卡 / 出口卡跟随光标显示径向光斑、局部提亮边框，并做不超过 4° 的 3D 倾斜，移出平滑复原。
  - **边缘流光**：健康卡边框有一道柔和渐变光束持续绕行。
  - **点击展开放大**：健康卡「详情」按钮把卡片原位放大为诊断视图（实际模式 / 控制权 / 端口 / 内核 / 覆盖率），关闭原路收回。
  - **玻璃停靠栏**：底部浮动 dock，悬停时当前图标放大、相邻联动、上方显示名称；点击滚动定位。
  - **当前页面路由（合并进健康卡）**：健康卡里的「中国域名 / IP 直连 ↔ 海外域名 / IP 走代理」示意条会随当前标签实时点亮——当前页面走哪条路，那一侧就亮起（带脉冲小灯）并显示域名（如 `当前 baidu.com`），另一侧灰掉；logo 猫头右上角同步一个极小状态灯：**直连=绿、走代理=紫、无法判定=灰/琥珀**。用与 PAC 完全相同的规则判定（如 `baidu.com → 直连 · 中国域名库`、`google.com → 走代理 · 实时 IP 归属判定（IP 142.250.72.142 在境外）`），切换分流模式后自动重判。需 `tabs` 权限读取当前标签地址。
  - **工具栏图标随路由变色**：浏览器工具栏里的扩展图标本身就是「猫头 + 右下角状态点」——**直连=绿点 / 走代理=紫点 / 暂停=灰点 / 写入失败=红点**，切换标签或页面导航后实时更新。色点带深色描边 + 白圈，16px 下也清晰可辨（早期用 badge 文字 `CN` / `●` 会显示成难看的黑点套绿框，已弃用）。
  - **流量统计**：独立的流量卡按「直连 / 代理」分路显示本次会话累计的请求数与传输字节（上传取请求体长度、下载取响应 `Content-Length`），用 `webRequest` 观察模式按 PAC 同源规则归类，排除扩展自身探测流量；本地累计，不上传。位于「网络出口」卡之后。
  - **智路猫**：在健康卡 / 内核卡 / 出口卡 / 流量卡之间**随机斜跳巡游**（蓄力 → 抛物线上抛 → 斜向落地），趴在卡片上边线，慢摇尾巴、眨眼、呼吸；会避开底部 dock 遮挡区，滚动或卡片显隐时自动重算位置。状态互斥、不打架，尊重系统「减少动态效果」设置。

> **出口探测 ≠ 当前页面路由**：「网络出口」卡里的代理出口 IP 来自一次海外探测请求（Cloudflare），它只能说明**代理通道通不通**，不代表你正在看的页面走了代理。当前页面走哪条路，一律看健康卡里点亮的那半边示意条 + logo 灯。

## 分流判据（v2.0：IP 归属优先，PAC 优先级从上到下）

1. 本地 / 内网地址 → `DIRECT`
2. 自定义「强制直连」域名 → `DIRECT`
3. 自定义「强制代理」域名 → `PROXY`
4. **已解析结论**（后台用 DoH 查过真实 IP 并判过归属的域名）→ 按结论走
5. `.cn` 后缀 + 122 个内置中国域名后缀 → `DIRECT`（已知站点快速路径）
6. `dnsResolve()` 拿到 IP：命中中国网段 → `DIRECT`；**明确解析到境外 IP** → `PROXY`
7. 解析不出归属 → 按「解析不出时默认直连」（默认直连，可改为代理）

**为什么第 7 条改成直连**：域名库永远是不完整的。新开的国内站点没被收录时，旧版会直接丢进代理——表现就是「明明是国内网站，却又慢又卡」。v2.0 的原则是「没有证据证明它在境外，就不进代理」。

IP 归属不靠猜，靠三层证据：

| 证据 | 来源 | 说明 |
|---|---|---|
| IP 归属 | APNIC `delegated-apnic-latest`（5,500 条 IPv4 + 2,019 条 IPv6 CIDR） | 任一 A 记录落在中国网段即判国内 |
| CNAME 链 | DoH 返回的 CNAME 记录 | IP 在境外但 CNAME 指向 `*.kunlun.com` / `*.aliyuncs.com` / `*.qcloudcdn.com` 等国内 CDN，仍判国内直连 |
| 实时解析 | 阿里 DNS `223.5.5.5` / DNSPod `doh.pub` / Cloudflare 兜底 | 域名库没收录也能现场查真实 IP，结论缓存在本地（国内 12h / 境外 3h），并回填进 PAC |

后台会在请求出现时（`webRequest` 观察）就把域名送去解析，所以新站点通常第二跳就按正确归属分流；面板「当前页面」那一行会直接写出解析到的 IP 和判定依据。

规则数据来自 APNIC `delegated-apnic-latest`：**5,500 条 IPv4 CIDR + 2,019 条 IPv6 CIDR + 122 个域名后缀**，压缩后 `data-cn.js` 约 115KB。

## 安装

1. 克隆本仓库到本地
2. 打开 `chrome://extensions`，开启右上角「开发者模式」
3. 点「加载已解压的扩展程序」，选择仓库根目录（含 `manifest.json` 的那一层）
4. 安装弹窗会要求「**更改代理设置**」权限 → 点**允许**（不给这个权限无法接管代理）
5. 点工具栏图标，确认「Chrome 实际模式」显示 **PAC 智能分流**

> 首次加载若出口探测报权限错误，移除扩展后重新「加载已解压的扩展程序」一次即可。

## 配置

默认端口 `7897`（常见 Clash Verge mixed-port 之一，非通用默认 7890）。若你的代理端口不同，在面板「代理入口」直接改 host + port。

面板功能：

| 区域 | 说明 |
|---|---|
| 健康卡 | 单一状态裁决：正常 / 提醒 / 需处理 / 已暂停；含总开关、边缘流光与趴边智路猫；右侧「详情」展开诊断视图 |
| 代理内核 | 自动识别本机内核与端口；未安装时给出官网安装入口，可重扫 |
| 网络出口 | 代理出口 vs 本机真实 IP、地区；可刷新；聚光跟随 |
| 分流模式 | 智能分流 / 全部直连 / 全部代理；液态玻璃胶囊滑动 |
| 流量统计 | 本次会话直连 / 代理分路的请求数与传输字节，本地累计 |
| 底部 dock | 状态 / 内核 / 流量 / 出口 / 连通 / 设置，悬停放大联动、点击定位 |
| 代理入口 | host + port，实时探测端口存活 |
| 自定义规则 | 域名级强制直连 / 强制代理 |
| 高级选项 | IP 归属判定、解析不出时默认直连、内置域名库、代理离线自动直连 |

## 工作原理

```
网页请求 → Chrome 网络栈 → 本扩展注入的 PAC（FindProxyForURL）
                              ├─ 域名已在缓存里？ → 按解析结论走（中国 IP 直连 / 境外 IP 代理）
                              ├─ .cn / 内置中国域名库 → DIRECT
                              ├─ dnsResolve 命中中国网段 → DIRECT
                              ├─ dnsResolve 明确解析到境外 IP → PROXY 127.0.0.1:<port>
                              └─ 解析不出归属 → DIRECT（默认，可改成代理）

后台 Service Worker（并行）：
  webRequest 看到新域名 → DoH 查 A/AAAA + CNAME → 按 APNIC 中国网段判归属
    → 写本地缓存 → 回填进 PAC（防抖 2.5s 重建）→ 后续请求直接按结论分流
```

探测「代理出口」时，请求 `https://www.cloudflare.com/cdn-cgi/trace` 被 PAC 判为海外 → 走代理 → 得到出口 IP / 国家 / 机场代码（不限流、无需 key）；
探测「本机真实」时，请求 `https://myip.ipip.net` 被 PAC 判为国内 → 直连 → 得到本机公网 IP。

## 强制更新机制

分两层，各管一段，别混在一起看：

**① PAC 热更新（秒级，不用换文件）**

`background.js` 里有 `PAC_REV` 常量（当前 `ip-first-2.0.0`）。扩展每次启动/更新都会把它和 `chrome.storage.local.pacRev` 对比：

- 不一致 → 无条件重建 PAC 并写回 `proxy.settings`，旧 PAC 不会继续在浏览器里按老规则分流；
- 一致 → 只比对代理模式，避免每次冷启动都重算 115KB 规则（这是「点图标半天不出面板」的老毛病）。

**② 版本守卫（换了代码才需要）**

Chrome 对「加载已解压的扩展程序」**既不会自动更新，也不会自动重载**，所以职责拆成两半：

| 角色 | 谁做 | 做什么 |
| --- | --- | --- |
| 发现新版 | `background.js` | 每 6 小时拉一次 [`update.json`](update.json)，比 `manifest.version` |
| 提示 | 工具栏图标 + 面板顶部横幅 | 有新版本 → 工具栏红点 + 黄条；`forced` → 红条并显示剩余小时数 |
| 换文件 | `tools/zhilu-updater.ps1` | `git fetch --tags` → 取最新 tag → 本地改动备份到 `refs/zhilu-backup/<时间>` → 换到该 tag → 校验 manifest 与 tag 一致，不一致自动回滚 |
| 让新代码生效 | `background.js` | 换完调 `chrome.runtime.reload()`，最多试 2 次；还不生效就退化成「请到 chrome://extensions 点一次 ↺」 |
| 兜底 | `background.js` | `forced` 且超过 `deadlineHours` 仍没更新 → 安全模式：分流降级为**全部直连**（不改写你的配置，恢复更新即自动退出） |

`update.json` 字段：

```json
{ "version": "2.1.0", "releasedAt": "2026-12-27T10:20:00Z", "channel": "stable",
  "level": "optional", "minSupported": "2.0.0", "pacRev": "ip-first-2.0.0",
  "notes": "...", "forceReason": "", "deadlineHours": 24 }
```

`level` 取值：`optional`（黄条，可忽略）/ `recommended`（黄条，催一下）/ `forced`（红条 + 逾期降级）。

发版与更新命令（都在项目根目录跑）：

```powershell
# 发版：写 update.json + 提交 + 打 tag + 推送（推送自动走 127.0.0.1:7897 代理）
powershell -ExecutionPolicy Bypass -File tools\release.ps1 -SetVersion 2.1.1 -Level optional -Notes "..."

# 换文件：拉最新 tag 并换掉本地代码（-Track master 则跟 master 最新提交）
powershell -ExecutionPolicy Bypass -File tools\zhilu-updater.ps1

# 可选：装每 15 分钟自动检查的计划任务（不装就只能手动点 ↺ 或命令行跑上面那条）
powershell -ExecutionPolicy Bypass -File tools\install-updater-task.ps1
```

更新器退出码：`0` 已最新 / `10` 已更新 / `3` 校验失败已回滚 / `1` 出错（日志在 `logs/updater.log`）。

## 隐私

- 不上传任何浏览数据；规则数据在本地生成。
- 出口探测只请求两个公开的 IP 信息接口（`www.cloudflare.com/cdn-cgi/trace` / `myip.ipip.net`），用于显示当前出口；可随时关闭面板不发请求。
- Clash API 相关的 secret 只存在扩展本地存储，不写入代码、不上传。

## 边界（说清楚，免得误会）

- 只接管**装了本扩展的这个 Chrome**；其他浏览器、客户端软件、系统流量不受影响。要全系统分流请用系统代理或 TUN。
- 归属判定用的是 DoH（阿里 / DNSPod / Cloudflare），不再依赖系统 DNS，因此本机 DNS 被污染不会动摇判定；但**站点自己把源站放在境外**（如套了 Cloudflare 或海外云）时，IP 证据只能判成境外，此时用「强制直连」把它加进去最稳。
- 出口探测用 Cloudflare trace，不限流、无需 API key；早期版本用的 ipinfo.io 因共享出口常被限流（HTTP 429）已弃用。

## 更新日志

**v2.1.0 · 版本守卫（强制更新）**

- 新增版本守卫：每 6 小时拉 `update.json` 比版本，有新版本时工具栏打红点、面板顶部出提示条。
- 面板提示条可「立即更新」→ 扩展自己 `chrome.runtime.reload()`，最多试 2 次，不生效自动退化成手动点刷新。
- 新增 `level: forced` 强制更新：逾期未更新进入安全模式（全直连），不会悄悄按老规则继续错判。
- 新增 `tools/release.ps1`（写 update.json + 打 tag + 推送）、`tools/zhilu-updater.ps1`（git 换文件 + 校验 + 回滚）、`tools/install-updater-task.ps1`（可选计划任务）。




**v2.0.0 · IP 归属优先**

- 修复核心误判：域名不在中国库 → 旧版一律走代理。现在**先解析真实 IP 判归属**，中国 IP 直连，只有明确境外 IP 才走代理。
- 解析不出归属时默认直连（新增开关，可改回代理），新开的国内站点不再被误丢进代理导致卡顿。
- 新增 DoH 实时解析（阿里 223.5.5.5 / DNSPod / Cloudflare 兜底），A + AAAA + CNAME 链一起看。
- 新增 CNAME 判据：境外 IP 但 CNAME 指向国内 CDN（kunlun / aliyuncs / qcloudcdn 等）仍判国内直连。
- 新增域名归属缓存（`hostmap`，上限 1500 条，国内 12h / 境外 3h），结论回填 PAC，下一跳即生效。
- 面板「当前页面」直接显示解析到的 IP 与判定依据；工具栏猫头灯同步用真实解析结果。
- 新增 `PAC_REV` 强制刷新机制，升级后不必手动删扩展重装。
- 性能：PAC 静态段（115KB 规则）只构建一次并复用，域名缓存单独拼接，避免每次重建都全量序列化。

**v1.9.2** — 面板秒开、状态灯恢复、图标圆点不裁切。

## 开发 / 回归测试

```bash
node tools/test_pac.js                     # PAC 判定 + IP 归属 + API 签名 + 出口探测 + 内核识别 全量回归
node tools/probe_ownership.js www.kuaishou.com www.google.com   # 拿真实 DoH 结果核对某个域名怎么分流
node tools/test_update.js                   # 版本守卫：update.json 级别判定 / 逾期安全模式 / 自 reload 次数上限
node tools/test_roam.js                    # 智路猫跨卡片斜跳：蓄力/上抛/落点贴边/轮换/不回弹/避让 dock
node tools/test_effects.js                 # 五种动效：液态胶囊/聚光标尺/详情展开/dock 联动
python tools/build_cn_data.py tools/apnic-cn-lines.txt   # 由 APNIC 原始数据重新生成 data-cn.js
python tools/make_icons.py                 # 由 MIAO 品牌 SVG 生成基础图标 + 四套状态图标(绿/紫/灰/红点) + favicon（纯标准库）
```

测试桩严格模拟 Chrome bindings：拒绝 `scope` 属性、要求 details + callback、校验 PAC 纯 ASCII、验证代理写入成功后清空历史错误，并覆盖出口双通道探测与本地内核识别。

图标与吉祥物「智路猫」基于 MIAO 品牌素材（深蓝描边 + 蓝耳 + wink 眼 + 粉腮红）制作：`cat-lounge.svg` 是趴在卡片边线的姿态（前爪搭边、尾巴慢摇 2.4s、眨眼 4.4s、呼吸 3.6s）。`popup.js` 的 `Mascot` 模块用 rAF 抛物线 + 随机侧弯实现跨卡片斜跳巡游（`tools/test_roam.js` 纯 Node 桩验证落点贴边线与站点轮换）。`tools/make_icons.py` 纯 Python 标准库把品牌 SVG（含 `<path>` 与 `<ellipse>`）光栅化成各尺寸 PNG（无需 Pillow / cairosvg；早期版本漏了 `<ellipse>` 导致 logo 睁眼消失，已修）。旧版跑跳动画 `cat-run.svg` 已弃用但保留在仓库供参考。

## 数据更新

从 [APNIC](https://ftp.apnic.net/apnic/stats/apnic/delegated-apnic-latest) 下载 `delegated-apnic-latest`，取 `apnic|CN|` 行存为 `tools/apnic-cn-lines.txt`，运行 `python tools/build_cn_data.py tools/apnic-cn-lines.txt` 重新生成 `data-cn.js`。中国域名后缀在 `tools/cn-domains.txt` 维护。

`data-cn.js` 只是**离线基线**。扩展运行时还会每天（service worker 的 `zhilu-rules` alarm）直接从 APNIC 拉最新数据存入 `chrome.storage.local`，加载时用存储版覆盖内置基线（`background.js` 的 `parseApnic` / `applyStoredRules` / `updateRulesFromApnic`）。拉取失败或数据不完整（v4<3000 / v6<300）一律不覆盖旧规则。域名库是人工维护的，始终用内置版本。要立即更新可打开面板 → 诊断详情 → 「更新规则库（APNIC）」。

## License

MIT — 见 [LICENSE](LICENSE)。