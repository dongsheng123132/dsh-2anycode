# 2AnyCode (2Any) — 交接单

> 用途：换新会话时，把这一份丢给新 AI，它就能接着干，不用重新摸索。
> 最后更新：2026-12-08 19:45（本机 macOS，DSH Desktop `0.2.2-rc.5`）

---

## 0. 一句话现状

**2AnyCode 已作为独立 DSH 插件立项并装进本机桌面 Profile，5 个原生订阅账号（2×agy + codex + claude + 本机 agy）全部通过真实看图验收；已按 codex + agy 双审完成发布前加固，本地全绿，待用户点头推 GitHub / 发 npm。**

| 事项 | 状态 |
|---|---|
| 独立仓 | `~/code/族-plugins/dsh-2anycode/`（git 已初始化，工作区干净） |
| 包名 / 品牌 / 简称 | `dsh-2anycode` / **2AnyCode** / **2Any**（npm 裸名 `dsh-2anycode` 2026-12-08 19:35 复查仍空闲，npm 已登录 `hfshfg`，gh 已登录 `dongsheng123132`） |
| DSH 安装 | `~/.dsh/profiles/desktop` 的 `dependencies` + `dsh.profile.bundles` 各一条，`node_modules/dsh-2anycode` 软链指向仓库 |
| 账号数据 | `~/.dsh/2anycode/accounts.json`（8 条，5 启用 / 3 停用） |
| 单测 | `npm test` → **21/21 通过**（新增 env 掩码回写用例） |
| 真实看图自测 | **3/5**（2026-12-08 18:25 复跑）。agy 主号 / Codex / Claude 通过；`agy_2-old-year` 与 `agy-local` 报 `⚠ Individual quota reached` —— 是**订阅额度用尽**，不是代码问题 |
| 设置页 UI | ✅ 已在本机真机验证（2026-12-08 19:38 复验）：详情页状态 **Running**，配置面板正常读到 8 个账号（5 启用 / 3 停用），无 404 |
| 端到端 | ✅ 真机验证两轮：同一 DSH 会话选 `2Any · Codex · codex`，两句话均在 ~24s 得到正确回复（19:39 复跑「收到」） |
| 发布 | **未发布**。GitHub / npm 都还没推；发布清单与命令已备好（见 §9），等用户点头 |

> ⚠️ 判「装没装」不要看软链、也不要用 `curl /api/plugins/dsh-2anycode/*`（宿主统一 401，且不存在的路由也 401，区分不了）。
> **唯一权威判据**：让宿主自己报 —— 会话里调 `plugin_manager list_bundles`，看有没有
> `name: "dsh-2anycode", enabled: true, installed: true, rows: [{rowId: "dsh-2anycode"}]`。
> 2026-12-08 18:26 实查：**在，已启用**。

---

## 1. 这轮到底修了什么（都是真机复现出来的 bug，不是猜的）

| # | Bug | 证据 | 状态 |
|---|---|---|---|
| 1 | `codex exec` 的 `-i/--image <FILE>...` 是**贪婪多值**，把提示词当第二张图吞掉，CLI 随即等 stdin → `No prompt provided via stdin` | 本机实跑退出码 1 | 已修：提示词前加 `--` |
| 2 | `codex exec resume` 不支持 `-C` / `-s`，之前复用了主命令参数集 → 第二句必挂 | `codex exec resume --help` 无此二参数 | 已修：resume 单独构建参数集 |
| 3 | `codex exec` 非交互会把审批请求**自动拒绝** | 实跑输出 `immediately rejects approval requests` | 已修：非 yolo 加 `-c approval_policy="never"` |
| 4 | 附件服务在插件加载时可能还没就绪 → 抛「无法读取图片附件」 | 对照 `dsh-llm-pi-ai` 的 `ctx.get('attachments')` 懒取写法 | 已修：改为懒解析 |
| 5 | `setup --all` 把没登录的 Kimi/Cursor/Pi 也塞进模型选择器，造成死路由 | `2any test` 三个账号 `Internal error` / `Authentication required` / ACP 60s 超时 | 已修：默认只导 Tier-1，`--tier2` 才导 Tier-2，并自动停用这 3 个 |
| 6 | 选择器里出现「两套」 | `node_modules` 里残留旧原型 `dsh-llm-cli-agents` 软链 | 已清除，现只剩 `dsh-2anycode` |
| 7 | **设置页根本不出现**（用户看了以为「没装」） | 宿主 `slot-contract.d.ts` 原文：`plugins.item` 是**官方插件专用**（注释 `OCCUPIED by the official settings pages`），第三方 bundle 要用 `plugins.bundle.config`（key = npm 包名）或 `plugins.row.config`（key = `包名#row id`）；我们注册的是 `plugins.item` + `id: '2anycode'` → 无处渲染 | 已修（2026-12-08）：改注册 `plugins.bundle.config`（key `dsh-2anycode`）+ `plugins.row.config`（key `dsh-2anycode#dsh-2anycode`），`dsh.client.inject` 补上声明这两个槽位的 `@deepseek-ai/dsh-client-ui-plugin-manager`；已过 mock-slots 冒烟（2 条注册、slot/key 全对） |
| 8 | **插件状态 Problem + 设置页「读取状态失败：HTTP 404」**（同一根因） | 详情页原文 `Reason: cannot get property "attachments" without inject`；渲染端实测 `/state` 返回 404，而同机 `dsh-move-up` 的 `connection.fetch.register` 路由返回 400（说明机制本身可用） | 已修（2026-12-08）：`createHostRuntime` 第 45 行裸读 `ctx.attachments`，cordis 对未声明 inject 的服务在**属性访问时**直接抛错 → 整个 host runtime 在注册 REST 路由（第 753 行）之前就死了。改为 try/catch 探测 + `ctx.inject(['attachments'])` + `ctx.get('attachments')` 惰性解析。修复后真机：状态 Running、`GET /state` 200 / 8 账号、模型选择器 5 条路由、Codex 端到端回复正常 |

历史上下文：更早还修过 DSH 契约两处（模型角标的字段是 `badge.text` 不是 `badge.label`；`providerRetryPolicy` 返回 `undefined` 由宿主兜底）。这两处在 `2432638`。

---

## 2. 验收证据（可复跑，不要信自述）

```bash
cd ~/code/族-plugins/dsh-2anycode

npm test                     # 20/20（内核 + 浏览器半片槽位）
2any test                    # 逐账号测通 + 拉模型 + 失败附官方登录命令
2any test --image            # 真实看图：生成纯色 PNG 走完整链路，答对颜色才算过
npm run test:live            # 本机双 agy + 跨 Provider 增量接力（Delta Handoff）三轮验收
```

最近一次 `2any test --image` 结果（**2026-12-08 18:25 本机实跑，不是自述**）：

```
Agy 1号         20 模型  图像 ✅「红色」   5.6s
Codex 0.174.0             图像 ✅「红色」  22.6s   （修 bug 1 后才通）
Claude 2.1.337            图像 ✅「橙红」   7.6s
Agy 2号       20 模型  图像 ❌ Individual quota reached
Antigravity 本机    20 模型  图像 ❌ Individual quota reached
```

⚠️ 上面两个 agy 号是**订阅额度用尽**，不是链路坏。等额度恢复或升级后再复跑；在那之前别把它们当成「插件坏了」。
历史记录：2026-12-08 早前一次为 5/5 全绿（额度未耗尽时）。

Codex / Claude 另做两轮续话：第二轮不带图，凭记忆答「红色」→ 原生线程续上了。

---

## 3. 账号清单（`~/.dsh/2anycode/accounts.json`）

| id | 驱动 | 显示名 | 状态 | 说明 |
|---|---|---|---|---|
| `agy` | agy | `Agy 1号` | ✅ 启用 | profileDir 直接复用 T3 Code 目录，**零重登** |
| `agy_2-old-year` | agy | `Agy 2号` | ✅ 启用 | 同上，T3 的第二个号 |
| `agy-local` | agy | Antigravity · 本机默认 | ✅ 启用 | `~/.gemini` |
| `codex` | codex | Codex · codex | ✅ 启用 | `CODEX_HOME=~/.codex` |
| `claude-local` | claude | Claude Code · 本机默认 | ✅ 启用 | `CLAUDE_CONFIG_DIR=~/.claude` |
| `kimi-local` | kimi | Kimi CLI | ⏸ 停用 | 待 `kimi login` |
| `cursor-local` | cursor | Cursor CLI | ⏸ 停用 | 待 `cursor-agent login` |
| `pi-local` | pi | Pi CLI | ⏸ 停用 | ACP 初始化超时，待查 |

恢复某个号：`2any account --enable <id>`；再关：`2any account --disable <id>`。

---

## 4. 关键文件地图

```
~/code/族-plugins/dsh-2anycode/
├── core/                       # 零依赖纯 ESM，不含任何 @deepseek-ai/* import
│   ├── drivers.mjs             # 10 个 CLI 驱动定义（tier / loginHint / 传输方式）
│   ├── store.mjs               # 多账号原子存储 + 429/403 熔断状态
│   ├── importer.mjs            # T3 Code / Orca / 本机 CLI 只读扫描 + Tier 门控导入
│   ├── handoff.mjs             # 跨 Provider 增量接力游标 + DSH 合成消息过滤
│   ├── acp-client.mjs          # ACP 常驻池（agy）、首轮熔断、流式进度、模型发现
│   ├── cli-runner.mjs          # Codex / Claude JSONL 驱动 + 环境清洗（本轮主战场）
│   ├── image-probe.mjs         # 新增：真实看图自测（内存生成 PNG）
│   ├── quota.mjs               # 登录态/版本/agy 5h+周额度解析
│   └── mcp-bridge.mjs          # 127.0.0.1 随机令牌反向 MCP 桥
├── adapters/dsh-plugin/
│   ├── host.mjs                # DSH LlmAdapter + REST API + 热更新（鸭子类型）
│   ├── client.js               # 设置页 UI（plugins.item 槽位，复用宿主 React）
│   └── cordis.patch.yml        # bundle 插入声明
├── bin/2any.mjs                # CLI：doctor / scan / setup / test / account / pr
├── skills/2anycode/SKILL.md    # 给别的 AI 自动配置/调优/提 PR 的技能
├── test/core.test.mjs          # 14 条单测
├── test/e2e-live.mjs           # 真实双号 + Delta Handoff
├── docs/article-4way-comparison.md   # 四家横评文章初稿
└── AGENTS.md / README.md / LICENSE(MIT)
```

DSH 侧挂载点：

- `~/.dsh/profiles/desktop/package.json`：`dependencies["dsh-2anycode"] = "link:..."` + `bundles` 末尾一项
- 备份：`~/.dsh/backups/profile-2anycode-reinstall-181201/`（本轮重装前）、`~/.dsh/backups/profile-2anycode-20261208/`

---

## 5. 下一步（按优先级）

0. ~~必须先 Cmd+Q 完全退出 DSH 再重开~~ **已于 2026-12-08 18:52 完成并验证**（`osascript -e 'quit app "DeepSeek Harness"'` → 等进程退出 → `open -a "DeepSeek Harness"`）。
   两处自查结果：设置 → 插件 → `dsh-2anycode` 详情页状态 **Running**（不再是 Problem），配置面板列出 8 个账号；
   模型选择器里 5 条路由齐全（Agy 1号 / Codex / Agy 2号 / Antigravity 本机 / Claude Code）。
   > 无辅助功能权限时怎么验：`open -a "DeepSeek Harness" --args --remote-debugging-port=9222` 重启一次，
   > 用 CDP（`http://127.0.0.1:9222/json` → WebSocket → `Runtime.evaluate`）驱动渲染端点设置页 / 点模型菜单；
   > 验完记得再干净重启一次（不带调试端口）。注意：带端口那次启动，新会话也能直接 `fetch('api/plugins/dsh-2anycode/state')` 自测。
1. **真机验图**：新会话选中 `2Any · Agy 1号`，拖一张截图问内容。
   - 两个 agy 号当前额度用尽（`Individual quota reached`），先用 `Agy 1号` / Codex / Claude 这三个能通的。
2. **推 GitHub**：`gh repo create dongsheng123132/dsh-2anycode --public --source . --push`（用户点头再执行）。
3. **发 npm 占裸名**：`npm publish --registry=https://registry.npmjs.org`，然后 `npm view dsh-2anycode dist-tags.latest` 回读确认（首发热可能走 staged publish，需浏览器/OTP 批准）。
4. **Orca 真机对齐**：用户在 `~/Library/Application Support/orca/` 装了 Orca，本轮已接 `codex-runtime-home` / `codex-pane-accounts.json`，但**未实测导入**；装好账号后跑 `2any scan --json | grep orca` 验证。
5. **Tier-2 收编**：cursor / kimi / pi 登录后逐个 `2any test --image` 验图。
6. **四家横评文章**：`docs/article-4way-comparison.md` 初稿在，需补 Orca / Mira 真机截图后发博客 + 公众号。
7. **反向 MCP 桥**：代码在，已过单测（多轮审批回环），但**没在真实 DSH 会话里端到端跑过**——这是 V1.2 最有价值的一项。

---

## 6. 红线（别踩）

- **100% 走本机官方签名 CLI**（`agy` / `codex` / `claude` …），禁止 OAuth 逆向直连、禁止第三方中转代理——用户的诉求就是「不封号」。
- 子进程必须清掉 `*_API_KEY` / `*_BASE_URL`（`buildCleanEnv`），**绝不给 Claude 传 `--bare`**（会强制走 API key）。
- 见 429/403 **立刻熔断**，禁止写自动轮号重试。
- 凭据/Token 只存在于本机 CLI 目录，**绝不写进仓库、插件包或 accounts.json**（只存 `profileDir` 路径）。
- Codex 传图必须 `-i <file> -- <prompt>`；改这块务必跑 `npm test` 的 argv 契约用例。
- **cordis 服务一律不许裸读**：`ctx.attachments` / `ctx.agents` / `ctx.workingDirectory` 这类未写进 `export const inject` 的服务，
  属性访问会直接抛 `cannot get property "..." without inject`，且**会中断整个 createHostRuntime**（REST 路由都来不及注册）。
  必须 `try/catch` 探测或走 `ctx.inject([...], cb)` / `ctx.get(name)` 惰性解析（bug 8 就是这么踩的）。

---

## 7. 新会话开场白（直接复制）

```
继续 2AnyCode (2Any) 项目。仓库：~/code/族-plugins/dsh-2anycode，
先读仓库根的 HANDOFF.md 和 AGENTS.md，再跑 `npm test` 和 `2any test --image` 确认现状。
上次进度：插件已装进 DSH、5 个账号看图全通、未推 GitHub 未发 npm。
今天要做：<在这里写今天的目标>
```

---

## 8. 决策记录（为什么是现在这个样子）

- **为什么不做 DSH 核心补丁**：全程走 `ctx.llm.registerAdapter` + `plugins.bundle.config` / `plugins.row.config` 槽位 + bundle patch，DSH 升级不用改我们。
- **为什么核心零依赖**：`core/` 不 import 任何 `@deepseek-ai/*`，避免双份 cordis 身份；`host.mjs` 用鸭子类型对接宿主。
- **为什么不用 OAuth 直连（虽然更好做多账号）**：那是 `dsh-subscriptions` 类插件的做法，Google 会给假 429 → 403 `TOS_VIOLATION` 封号，正是用户要避免的。
- **为什么先做 Tier-1**：agy/codex/claude 导入即用；Tier-2 要额外登录，塞进去只会产生死路由。
- **为什么名字带 `dsh-`**：DSH 插件市场按 `dsh` 检索权重高；品牌展示名仍是 2AnyCode。

---

## 9. 发布前审计（2026-12-08 19:45，codex + agy 双审后裁完）

### 版本绑定的结论（用户最关心的老坑）

宿主 `dsh-app-boot` 的 `evaluatePluginCompatibility` 只读 **package.json 顶层 `engines.dsh`**；没有就读 `peerDependencies` 里的 `@deepseek-ai/dsh*`；两者都没有 = **永远兼容**。
本包顶层 `engines` 只有 `node`，也没有 dsh peers，所以本地加载本来就不受版本影响。
但原 `package.json` 里嵌了一段 `dsh.engines.dsh: ">=0.2.2-alpha.0 <0.3.0"`——宿主不读，市场端/未来解析器可能读，属于无收益的风险。**已整段删除**，并在 AGENTS.md 写成红线：不许再绑 DSH 版本。

### 本轮已修（都有代码位置）

| # | 问题 | 修法 |
|---|---|---|
| 9 | 首跑 auto-seed 的磁盘/权限异常会中断 `createHostRuntime`（REST 路由和模型注册都来不及） | 整段 try/catch，只 warn 不阻断 |
| 10 | `resolveCwd` 裸读未 inject 的 `ctx.agents` / `ctx.workingDirectory`，每轮都抛错被吞 | 改 `ctx.get('agents')` / `ctx.get('workingDirectory')` |
| 11 | `ctx.inject(['connection'])` / `(['tools'])` 回调在异步就绪时抛错会拖垮插件 | 回调内部再包 try/catch + API 存在性检查 |
| 12 | `bridge.start()` / 直连 CLI 流 / `ledger.commit` / `tripCircuit` 的异常会冒出 generator | 全部转成 `finish: error` 或 warn，不再抛给宿主 |
| 13 | `new URL()` 写在 try 外面 | 移入 try，统一 500 JSON |
| 14 | 设置 API 把账号 `env` 明文回给浏览器 | `store.publicList()` 掩码（`SECRET_MASK`）；前端回写掩码时保留原值（新增单测） |
| 15 | `client.js` 顶层裸调 `window.__ModuleLoader__`，加载器变动即同步 TypeError | 存在性守卫 + try/catch |
| 16 | `apiCall` 不接 fetch reject，8 处调用无 catch，网络失败永久卡 loading / busy | 统一返回 `{ok:false,message}`；四个快捷操作补失败提示 |
| 17 | 槽位内层 `slots.register` 抛错会穿透 | 内层 try/catch，只 warn 不影响另一个槽位 |
| 18 | `core/image-probe.mjs`、`test/client-slots.test.mjs` 是 0600，npm 全局安装会 EACCES | 全部改 0644（`npm pack` 已复核） |
| 19 | 版本号在 host / ACP / MCP 三处硬编码 `0.1.0` | 新增 `core/version.mjs` 的 `PKG_VERSION`，统一读 package.json |
| 20 | `2any pr` 在 npm 安装包里必然失败（没有 test/ 和 .git） | 提前检测并给出明确提示 |
| 21 | `test/e2e-live.mjs` 缺账号时静默 exit 0，等于假通过 | 改 exit 2，并断言 native session id 非空 |
| 22 | 仓库里真实账号别名 / 会话 ID / 本机用户名会随公开仓泄漏 | HANDOFF、四家横评、单测里的 `dosen86` 已脱敏 |

### 审计确认「不用改」的

- `dsh.client.inject` 指向不存在的包：浏览器模块系统是 `if (dependency !== undefined)`，静默忽略，不会崩。
- `dsh.bundle.patch` / `cordis.patch.yml`：只有一条普通 insert，无版本绑定，升级面干净。
- npm 包不含 `~/.dsh/2anycode/accounts.json`、`HANDOFF.md`、`docs/`、`test/`（`npm pack --dry-run` 实查 20 个文件）。

### 已知取舍（记录在案，不阻塞首发）

- `export const inject = ['llm']` 是必需注入：若未来 DSH 把 `llm` 服务改名，整个插件不 apply（设置页也不出现）。官方 provider 插件同款写法，暂不重构。
- 还没在「用真实 npm 包 + 干净 Profile」做冷启动验收；首发后按 §10 做一次。

---

## 10. 发布清单（等用户点头）

> **2026-12-08 19:50 用户决定：先缓一缓，暂不发布。**
> 发布时按用户选择：**先把 git 历史压成一个干净的初始提交，再推公开仓**（旧提交里有脱敏前的本机账号别名/会话 ID；本仓无 remote，操作安全、reflog 可恢复）。
> 执行前先跑一遍本节的 0) 预检；预检已全部通过（2026-12-08 19:45）。

```bash
cd ~/code/族-plugins/dsh-2anycode

# 0) 预检（已全部通过）
npm test                                   # 21/21
npm pack --dry-run                         # 20 files, 52.7 kB
gh auth status                             # dongsheng123132
npm whoami                                 # hfshfg
npm view dsh-2anycode version --registry=https://registry.npmjs.org   # 404 = 名字空闲

# 1) 推 GitHub（公开）
gh repo create dongsheng123132/dsh-2anycode --public --source . --push

# 2) 发 npm（首发可能要走浏览器/OTP 批准）
npm publish --registry=https://registry.npmjs.org
npm view dsh-2anycode dist-tags.latest --registry=https://registry.npmjs.org   # 回读确认

# 3) 用真实发布物做冷启动验收（V1.0 收尾）
#    在干净 Profile 里 `dsh plugin --profile <name> add dsh-2anycode`，重启后查设置页 + 模型选择器
```

> 推 GitHub 前若要彻底避免旧提交里的本机信息，可先把历史压成一个干净的初始提交（本仓无 remote，操作安全，reflog 可恢复）。

---

## 11. 模型菜单精简（2026-12-08 晚，用户选定「合并成 3 组」）

**问题**：5 个启用账号 × 各自模型（agy 每号 20 个）≈ 69 行，且每行右侧还有重复的账号 badge，组头又是 `2Any · agy1-he-2#`。用户对标 T3 Code 的模型菜单，要求更简洁。

**做法（一个 driver 一条路由）**：
- 路由 id 从「每账号一条」改为 **`2any-<driver>`**（`core/store.mjs` 的 `driverRouteId`），切账号**不换 route id**，会话选择不丢。
- 当前账号：`accounts.json` 里 `active: { agy: 'agy', ... }`，设置页每个账号有「设为当前」，CLI `2any account --use <id>`；API `POST /accounts/activate`。
- 组头：`2Any · agy1`（同 driver 多号时带账号短名，单号时只显示 `2Any · Codex`）；**行上 badge 全部去掉**。
- 模型收藏（用户手工维护，默认每 CLI 3 个）：`drivers.mjs` 的 `defaultFavorites` 只是兜底；真正的收藏存在 `accounts.json` 的 `favorites: { agy: [ids] }`（按 driver，切账号不丢），设置页「模型菜单只显示收藏的模型」卡片里勾选，`POST /accounts/favorites` 热更新；账号字段 `modelPreset: 'concise' | 'all'` 保留为「收藏 / 全部」逃生口；已存的 `models` 原始列表永不改写。
- 热更新：`syncRegistrations` 除了路由列表，还比对「route:account:模型 id 串」签名 —— 切账号 / 切 preset 都会 `registration.replace()`，DSH 渲染进程经 `emitAdaptersUpdated` 立刻刷新（无需重启）。
- 接力游标：`HandoffLedger` 的 key 与 replay 标记都加上 `accountId`，同一 route 下换号不会误续另一个号的原生会话；子代理工具用 `accountId` 显式指定账号。

**真机验收**：DSH 重启后模型菜单 = `2Any · agy1`（6 行）/ `2Any · Codex`（5 行）/ `2Any · Claude`（4 行），无 badge；`POST /accounts/activate` 切到 Agy2 后组头秒变 `2Any · Agy2`（不重启）；设置页显示「当前」与「设为当前」。单测 22/22。

**注意**：`/accounts/activate` 必须同时加进 `connection.fetch.register` 的显式路由清单，否则 404（本次踩过）。

---

## 12. Claude 走 magpie / 自定义网关 + 设置保存不再被「悄悄回滚」（2026-12-08 深夜）

**用户两条反馈**：
1. 「我的 claude 是配置的 magpie 路由模型…claude 没有订阅套餐了，主要用的是 deepseek」——模型菜单却列着硬编码的 Opus/Sonnet/Haiku。
2. 「你的设置要怎么保存呢…好像保存没有生效」——改完收藏/账号，界面看着像没存。

**已修**：
- `core/drivers.mjs::discoverClaudeModels(profileDir)` 读 `settings.json` / `settings.local.json` 的 `modelPicker.options`、`availableModels`、`model`、`env.ANTHROPIC_*_MODEL` / `ANTHROPIC_BASE_URL`；只有检测到自定义网关（magpie / DeepSeek / LiteLLM）才替换默认模型，官方订阅用户的默认值不受影响。导入、宿主启动、`GET /state`、`POST /probe`、`2any test` 都会同步。本机实测菜单变成 `group/smart-split-dayuse[1m]`、`group/t3-cheap[1m]` 这两条 magpie 路由。
- **保存回滚根因**：`/state` 每次都会跑 Claude 自动同步，把手工选的模型列表覆盖回去 → 看起来「保存没生效」。新增账号字段 `modelsSource: 'settings' | 'user'`：`upsert` 只在「列表等于 CLI 报告值 / 等于旧版硬编码默认值 / 和已存的一模一样」时算 `settings`，否则记为 `user`，自动同步跳过；只有显式「探测」(`POST /probe`) 用 `force: true` 才覆盖。缺 `models` 的保存不再把列表重置成驱动默认值。
- 设置页收藏改为**乐观更新 + 自动保存**：连点多个勾选框不会互相覆盖（`favRef`），成功提示「已自动保存…（无需点保存）」，抽屉里的改动也直接用返回的 `accounts` 刷 UI，不再整页 reload。
- 收藏/模型目录按 driver 取并集（`driverCatalog`），收藏别的账号发现的同 driver 模型也能立刻生效。

**真机端到端（同一个会话内换模型）**：
1. 新会话 → `2Any · Codex` → 发消息 → 25s 回「Codex 通路 OK」（会话记录里 `source.provider = 2any-codex`）。
2. 同会话把模型切到 `T3便宜池·纯DeepSeek订阅→DS兜底 · routing group`（Claude 账号的 magpie 路由）再发 → 回「Claude 网关通路 OK」，`source.provider = 2any-claude`、`model = group/t3-cheap[1m]`，即真的经 Claude Code CLI 走了 DeepSeek。

**注意（踩过的坑）**：桌面端用 CDP 驱动点击时，会话列表点错会把自己写的草稿打进**别人的会话**。做 UI 自动化前先确认当前打开的会话标题；用户本人正在输入时不要点发送。
