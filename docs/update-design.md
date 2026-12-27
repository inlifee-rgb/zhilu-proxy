# 智路 · 强制更新设计（v1 提案）

> 现状：智路是 `chrome://extensions` 里「加载已解压的扩展程序」装的本机目录（`E:\DORIMI ERP\chrome-ext-cn-smart-proxy`）。
> Chrome 对未打包扩展**不会自动更新、也不自动重载**——这决定了"强制更新"必须由三层配合完成，而不是给个 `update_url` 就完事。

## 1. 目标与验收

| 目标 | 验收标准 |
|---|---|
| 分流逻辑修正能当天覆盖到浏览器 | 发布后 ≤15 分钟，正在用的扩展自动按新逻辑分流，用户零点击 |
| 代码级故障能被强制掐掉 | 发现严重缺陷时可发布 `forced` 版本：旧版面板被锁、自动降级安全模式，不能再带着坏逻辑跑 |
| 更新不丢配置 | 更新后 `chrome.storage.local`（模式/规则/hostmap）全部保留，扩展 ID 不变 |
| 更新不搞坏环境 | 失败自动回滚到上一版；任何一步失败都不能让浏览器没代理或面板打不开 |

## 2. 三层结构

| 层 | 内容 | 生效方式 | 需要重载扩展 |
|---|---|---|---|
| **L1 数据层** | PAC 规则库（APNIC）、`hostmap` 缓存、CNAME 名单、DoH 端点、策略参数、`PAC_REV` | 后台拉取 → 重建 PAC → `proxy.settings.set` | ❌ 不需要（秒级生效） |
| **L2 代码层** | `background.js` / `popup.*` / `manifest.json` 等 | 机器侧更新器替换目录文件 → 扩展 `chrome.runtime.reload()` | ✅ 需要 |
| **L3 兜底** | 更新失败 / 强制更新未完成 | 降级「全部直连」（安全模式）+ 面板明确提示 + 一键回滚 | — |

**核心判断**：80% 的分流判定问题（规则过期、CNAME 名单缺项、DoH 端点不可用、判定顺序微调）都能靠 L1 解决，不需要发版。只有真改 JS 逻辑才走 L2。所以 L1 要在 v2.1 就做全，L2 做"能自动换文件"。

## 3. 版本与契约

### 3.1 版本号
`manifest.json` 的 `version` 是唯一权威版本，语义化：`MAJOR.MINOR.PATCH`。
`background.js` 的 `PAC_REV` 是 L1 的指纹（PAC 结构变更时 bump），与版本号独立。

### 3.2 `update.json`（放仓库根，扩展和更新器都读它）

```json
{
  "version": "2.1.0",
  "releasedAt": "2026-12-28T10:00:00+08:00",
  "channel": "stable",
  "level": "recommended",          // optional | recommended | forced
  "minSupported": "2.0.0",         // 低于此版本一律按 forced 处理
  "pacRev": "ip-first-2.1.0",
  "zipUrl": "https://github.com/inlifee-rgb/zhilu-proxy/archive/refs/tags/v2.1.0.zip",
  "sha256": "<zip 的 sha256>",
  "notes": "一句话说明这次改了什么",
  "forceReason": "",               // level=forced 时必填，显示在面板横幅上
  "deadlineHours": 24              // forced 时：超过该时长未更新 → 自动进安全模式
}
```

### 3.3 级别与面板行为

| level | 角标 | 面板 | 分流行为 |
|---|---|---|---|
| `optional` | 无 | 诊断详情里一行文字 | 不变 |
| `recommended` | 小圆点 | 顶部黄条「发现 v2.1.0 · 更新」，可折叠一次 | 不变 |
| `forced` | 红点 | 顶部红条常驻，只保留「立即更新 / 手动更新说明」；设置项只读 | 到期（`deadlineHours`）仍未更新 → 自动切「全部直连」安全模式，面板写明原因 |

`minSupported` 用于"老版本不再被支持"的场景，效果等同 `forced`。

## 4. 更新链路（时序）

```
计划任务（每 15 分钟，登录时也跑一次）
  └─ tools/zhilu-updater.ps1
       ├─ 1. GET raw.githubusercontent.com/.../update.json（走 127.0.0.1:7897）
       ├─ 2. 比版本：远端 > 本地 manifest.version ？否则退出
       ├─ 3. 下载 zip → 校验 sha256 → 解压到 %TEMP%\zhilu-<ver>
       ├─ 4. 必要文件自检（manifest/background/popup/data-cn/tools/test_pac.js）
       ├─ 5. 备份现目录 → dist\backup\<旧版本>-<时间戳>（只留最近 3 份）
       ├─ 6. 原子替换：robocopy /MIR（保留 .git 与 dist\backup）
       ├─ 7. 起一个 60 秒的一次性本地端点 127.0.0.1:51789 → 扩展轮询到这里就自 reload
       └─ 8. 记录 update.log（版本、耗时、结果、回滚点）

扩展侧（background.js）
  ├─ 启动 + 每 6h：读 update.json → 写 storage.updateStatus → 刷新角标/面板横幅
  ├─ forced 超时未更新：mode 降级 direct（安全模式），面板红条说明
  ├─ 每 30s 轮询 http://127.0.0.1:51789/pending（仅当 storage 里有 pendingUpdate 标记）
  │     └─ 命中 → chrome.runtime.reload()   ← 关键：未打包扩展的 reload 会重新读磁盘
  └─ reload 后首次启动：PAC_REV / 版本号对比 → 强制重建 PAC（已有机制）
```

**为什么用「本地端点 + 自 reload」**：Chrome 不允许脚本点 `chrome://extensions` 的 ↺。可行的替代只有三条：

| 方案 | 代价 | 结论 |
|---|---|---|
| 扩展轮询本地端点后 `chrome.runtime.reload()` | 需要更新器起 60s 的一次性 HTTP 端点 | ✅ 采用（自研可控，无第三方依赖） |
| 装「Extensions Reloader」这类辅助扩展（`http://reload.extensions`） | 多一个常驻扩展，且它自己也可能要更新 | 备选 |
| CDP（`--remote-debugging-port` + `Extensions.loadUnpacked`） | 要改 Chrome 启动参数，降低安全性 | 不采用 |

兜底：端点没通（更新器没跑/端口被占）→ 面板显示「已更新到 v2.1.0，请点一次 ↺」，用户点一下即可，不阻塞。

## 5. 失败与回滚

| 场景 | 处理 |
|---|---|
| update.json 拉不到 / 网络不通 | 静默跳过，下次再试；不影响现有分流 |
| sha256 不匹配 | 丢弃这一版，写日志并保留旧版；连续 3 次失败 → 面板提示「更新包校验失败」 |
| 替换中途失败（文件占用） | 先从备份还原，再退出；`update.log` 记 `ROLLBACK` |
| 替换后扩展起不来（新代码崩） | 扩展不再发心跳 → 更新器 10 分钟未收到心跳则自动回滚到上一版（心跳走同一条本地端点 `/hb`） |
| 回滚也失败 | 保留 `dist\backup\` 里的完整目录，手动 `tools/zhilu-rollback.ps1` 一键还原 |

## 6. 安全与权限

- **只从本仓库更新**：更新器把 `update.json` 的来源域名和 `zipUrl` 域名都钉死为 `github.com` / `raw.githubusercontent.com`，其它一律拒绝。
- **完整性**：`sha256` 必填，缺省视为校验失败（不允许"无哈希更新"）。
- **签名（可选，v2.2）**：用本机私钥对 `update.json` 做 detached 签名，扩展侧内置公钥验签；未签名一律按 `optional` 处理。
- **不碰代理/网络配置**：更新器只动扩展目录与自己的日志，不改系统代理、不改 Clash 配置。

## 7. 实施清单（按优先级）

| # | 内容 | 文件 | 预估 |
|---|---|---|---|
| 1 | `update.json` + 发版脚本（自动写版本/哈希/时间戳并打 tag） | `update.json`、`tools/release.ps1` | 0.5h |
| 2 | 扩展侧版本守卫：检查、角标、面板横幅、forced 锁 + 安全模式降级 | `background.js`、`popup.*` | 1.5h |
| 3 | 自 reload 通道：本地端点 `/pending` + `/hb` + 扩展轮询 | `tools/zhilu-updater.ps1`、`background.js` | 1h |
| 4 | 更新器：下载/校验/备份/原子替换/日志/回滚 | `tools/zhilu-updater.ps1`、`tools/zhilu-rollback.ps1` | 1.5h |
| 5 | 计划任务注册（每 15 分钟 + 登录） | `tools/install-updater-task.ps1` | 0.3h |
| 6 | L1 热更新：`engine.json`（CNAME 名单 / DoH 端点 / 策略参数）+ 远端拉取 | `background.js` | 1h |
| 7 | 测试：`tools/test_update.js`（版本比较、level 行为、校验失败、回滚） | 新增 | 1h |

## 8. 边界（明确不做）

- 不做 Chrome Web Store 上架/自动更新：Windows 稳定版不允许非商店 CRX 自更新，走商店要审核且会把内网工具公开。
- 不改 Chrome 启动参数、不装企业策略。
- 不做"静默换代码后不提示"：每次 L2 更新都会在面板留痕（版本 + 时间 + notes）。

## 9. 先验证的一件事（5 分钟）

`chrome.runtime.reload()` 对"文件已被替换的未打包扩展"是否真的重读磁盘：

1. 加载智路，开面板；
2. 手动改 `popup.html` 里某处文案（不动 manifest）；
3. 在扩展 console 执行 `chrome.runtime.reload()`；
4. 重新打开面板，看文案是否为新值。

若为"是"→ 方案按本文落地；若为"否"（必须点 ↺）→ L2 自动更新退化为「自动换文件 + 面板提示点 ↺」，其余设计不变。
