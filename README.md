# 2AnyCode (`dsh-2anycode`)

![2AnyCode — 你的订阅，就是 DSH 的模型](docs/og-1200x630.png)

> **一句话**：在 DSH 里直接用你已经付费的 **Codex / Claude / Antigravity / Kimi / Cursor / 任意 ACP** 订阅 —— 不用 API Key。

**它不是什么**：不是 T3 Code 的替代品，也不是「在 DSH 里跑 T3 Code」。T3 Code / Orca 只出现两次：导入时**只读**扫一遍你已登录的配置（省一次重新登录），以及模型菜单的简洁风格参考。没有一行 T3 Code 的代码。

**它是什么**：一段把**本机官方签名 CLI** 注册成 DSH 模型分组的插件。装上后底部模型菜单多出 `2Any · Codex`、`2Any · Claude`、`2Any · agy1`，选中发消息，这一轮就交给对应 CLI 进程去跑，结果流回同一个对话框。同一驱动可挂多个订阅账号（热切换不重建菜单），同一条会话可跨模型接力（Delta Handoff），全程 **100% 走官方 CLI：零 OAuth 代理、零 API Key、遇 429/403 立即熔断不自动轮号**。

---

## 核心特性

1. **100% 官方原生 CLI，死守保号红线**
   - 绝不窃取或直连私有 OAuth HTTP API，全部流量由本机官方签名 CLI（`agy acp` / `codex exec` / `claude -p` / ACP）发出。
   - 自动剥离 `*_API_KEY` / `*_BASE_URL` / `DSH_*` 环境变量，绝不给 Claude 传 `--bare`。
   - **首轮 429/403 熔断器**：遇到 `429` 立即 `session/cancel` 并冷却，遇到 `403` 立即停用待诊断，**绝不自动轮号撞风控**。
2. **多账号实例池 + 热更新不重启**
   - Antigravity 走 `--gemini-dir <profileDir> --app-data-dir antigravity-acp`；Codex 走 `CODEX_HOME`；Claude 走 `CLAUDE_CONFIG_DIR`；同一驱动可同时挂任意个独立订阅账号。
   - 在 DSH「设置 → 插件 → **2AnyCode (2Any)**」里增删改账号，通过 `registration.replace()` **秒级热刷新模型选择器，无需重启 DSH**。
3. **跨 Provider 增量接力（Delta Handoff）**
   - 打破“一个会话锁死一个 Provider”的限制！
   - 同一条 DSH 会话里：`Agy 1号` 聊几轮 → 切 `Codex` 写代码 → 再切回 `Agy 1号` 验收：**自动恢复 `Agy 1号` 原生线程，只把缺席期间的增量消息补发给它**，不丢上下文也不浪费全量重放。
4. **一键导入（T3 Code / Orca / 本机 CLI）**
   - 只读扫描 `~/.t3/userdata/settings.json`、`~/.t3/userdata/providers/antigravity/`、Orca 与本机各 CLI 目录，3 秒迁入已有账号（直接复用 T3 Code 已经登录好的两个 Antigravity 隔离目录，零重新登录）。
5. **双模式权限与可选反向 MCP 审批桥**
   - 每个账号支持 3 档权限：`工作区安全写` / `全自动放行 (YOLO)` / `只读规划 (Plan)`。
   - `agy` 支持开启 **反向 MCP 桥**（`127.0.0.1` 随机 192-bit 令牌），把写文件/命令执行与审批交回 DSH 原生卡片。

---

## 安装与验证

```bash
# 跑自动化单测（含 Codex argv 契约、Tier 门控、图像链路回归）
npm test

# 逐账号测通并拉取真实模型列表（失败的会附官方登录命令）
2any test

# 真实看图自测：生成纯色 PNG 走完整链路，模型答对颜色才算过
2any test --image

# 跑本机真实双号 + 跨家增量接力验收
npm run test:live
```

本地挂载到 DSH Desktop Profile 后，重启一次 DSH 即可在：
- **底部模型选择器**：看到 `2Any · <你的账号名>` 分组及全部发现的模型；
- **设置 → 插件 → 2AnyCode (2Any)**：可视化增删账号、一键导入 T3/Orca/本机 CLI、探测模型与解除熔断。

## 目录结构

```
dsh-2anycode/
├── core/                      # 零依赖纯 ESM 内核
│   ├── drivers.mjs            # 10 大官方 CLI 驱动定义与探测
│   ├── store.mjs              # 多账号原子存储 + 429/403 熔断状态
│   ├── importer.mjs           # T3 Code / Orca / 本机 CLI 只读扫描与导入
│   ├── handoff.mjs            # 跨 Provider 增量接力游标引擎 + DSH 合成消息过滤
│   ├── acp-client.mjs         # ACP 常驻进程池 + 首轮熔断 + 流式进度 + 模型发现
│   ├── cli-runner.mjs         # Codex / Claude JSONL 驱动 + 环境清洗
│   └── mcp-bridge.mjs         # 127.0.0.1 随机令牌反向 MCP 桥
├── adapters/dsh-plugin/
│   ├── host.mjs               # DSH 宿主适配器 + REST API + 热更新
│   ├── client.js              # DSH 设置页 Web UI（零外部依赖，复用宿主 React）
│   └── cordis.patch.yml       # DSH Bundle 挂载补丁
└── test/
    ├── core.test.mjs          # 单元测试
    └── e2e-live.mjs           # 真实双账号 + 跨家接力端到端测试
```

---

## 在 DSH 里安装

```bash
# 方式一：从 npm（推荐）
dsh plugin --profile desktop add dsh-2anycode

# 方式二：从 GitHub 直接挂本地 link
git clone https://github.com/dongsheng123132/dsh-2anycode.git
dsh plugin --profile desktop add link:/path/to/dsh-2anycode
```

装上后重启一次 DSH，在「设置 → 插件 → 2AnyCode (2Any)」里导入账号；模型菜单出现 `2Any · <CLI>` 分组即为生效。

- 账号配置与接力游标都在 `~/.dsh/2anycode/`（`accounts.json`），插件包与仓库里没有任何凭据。
- Claude 账号会自动读取该 profile 的 `settings.json`，magpie / DeepSeek / LiteLLM 等自定义网关的模型直接出现在菜单里；官方订阅配置不受影响。
- 收藏模型在设置页手工勾选，改动即时保存并热刷新菜单。

## 发布状态

- **npm**：已发布 **0.1.0** —— `dsh plugin --profile <name> add dsh-2anycode`
- **GitHub 公开仓**：已发布（https://github.com/dongsheng123132/dsh-2anycode）
- 干净 Profile 冷启动验收已通过：从 npm 安装后 `PKG_VERSION=0.1.0`、宿主注册 `2any-agy` 路由、模型列表返回 3 个收藏模型。
- 完整协作约定与已知限制见 `AGENTS.md` 与 `HANDOFF.md`。
