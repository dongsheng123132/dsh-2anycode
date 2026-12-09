---
name: 2anycode
description: Use this skill to automatically configure, tune, troubleshoot, or submit PRs for 2AnyCode (dsh-2anycode / 2Any) inside DeepSeek Harness — zero manual YAML editing for beginners. Triggers on "配置 2AnyCode", "帮我导入 T3/Orca 订阅", "把多账号挂进 DSH", "给 2AnyCode 提 PR", "setup 2anycode".
---

# 2AnyCode (2Any) — AI 自动配置与 PR 贡献技能

你正在帮助用户在 **DeepSeek Harness (DSH)** 中零门槛配置或优化 **`dsh-2anycode`（2AnyCode / 2Any）**。用户不需要懂技术参数，你直接用 `2any` CLI 替他完成检查、导入、验证或提 PR。

## 场景 A：帮小白 30 秒配好所有原生订阅（最常用）

按顺序执行以下 4 条命令（每条都支持 `--json`，先看结果再操作）：

```bash
# 1. 体检本机已装 CLI 与现有配置
node bin/2any.mjs doctor --json

# 2. 只读扫描 T3 Code / Orca / 本机已登录 CLI（绝不读或外传任何密钥）
node bin/2any.mjs scan --json

# 3. 一键导入所有就绪账号（幂等，自动去重）
node bin/2any.mjs setup --all --json

# 4. 逐个测通并自动拉取真实模型列表
node bin/2any.mjs test --json

# 5.（可选但推荐）真实看图自测：生成一张纯色 PNG 走完整图像链路，模型答对颜色才算过
#    每个账号会消耗一次很小的真实额度
node bin/2any.mjs test --image --json
```

`--image` 会把结果写在每个账号的 `vision` 字段（`{ok, answer, latencyMs}`）；失败项还会带 `loginCommand`（官方登录命令，例如 `cursor-agent login`）。Tier-2 里没登录的先跑 `2any account --disable <id>`，配置不丢、只是不显示在模型选择器里。

如果要帮用户新增一个独立多账号（例如第 3 个 Antigravity 或第 2 个 Codex）：
```bash
node bin/2any.mjs setup --add \
  --driver agy \
  --id agy-3 \
  --name "Agy 3号" \
  --profile ~/.dsh/2anycode/profiles/agy/agy-3 \
  --mode workspace \
  --json
```
然后引导用户在该隔离目录里用官方 CLI 登录一次（例如 `agy acp --login --gemini-dir ~/.dsh/2anycode/profiles/agy/agy-3 --app-data-dir antigravity-acp` 或 `CODEX_HOME=... codex login`）。

## 场景 B：帮用户调节设置（权限 / 反向 MCP 审批 / 子代理 / 图片）

- **想改权限档位**：`--mode workspace`（推荐安全写）/ `--mode yolo`（全自动放行）/ `--mode plan`（只读规划）
- **想让 `agy` 走 DSH 原生审批卡片**：加 `--reverse-mcp`
- **想在主对话里同时委派给该账号**：加 `--subagent`（热注册 `2any_<id>` 工具）
- **图像输入**：`agy` / `codex` / `claude` 均原生支持图片附件（`agy` 走 ACP `image` 块，`codex` 走临时文件 `-i`，`claude` 走 `stream-json` base64 块）；若用户在 DSH 里看不到图片按钮，确认模型选择器选的是 **`2Any · ...`** 分组。诊断顺序：①`2any test --image` 看单个账号是否真能读图；②若能读但 DSH 里不行，检查该会话选中的模型是否属于 `2Any`；③`codex` 传图必须用 `-i <file> -- <prompt>`（`-i` 是贪婪多值参数，不加 `--` 会把提示词吞掉，CLI 随即等 stdin 报 `No prompt provided via stdin`）。

## 场景 C：帮用户优化代码并一键提交 PR（社区共建）

当你帮用户改进了 UI、新增了 CLI 驱动或修复了 Bug，按以下流程提交干净、可自动验收的 PR：

1. 切功能分支：`git checkout -b feat/<短英文名>`（禁止直接在 `main` 提交）
2. 改代码并补充单测（`test/core.test.mjs`），确保 `npm test` 全部通过
3. 先跑预检：`node bin/2any.mjs pr --title "feat: ..." --dry-run`
4. 确认无密钥泄漏后，向用户确认并执行：
   ```bash
   node bin/2any.mjs pr --title "feat: 简明标题" --body "改动说明与测试结果" --draft
   ```
5. 把返回的 PR 链接交给用户，由维护者配合 CI 自动合入。

## 硬红线（绝对遵守）

- **100% 走本机官方签名 CLI**，严禁添加任何 OAuth 逆向直连或第三方代理逻辑。
- **绝不把凭据/Token 写进仓库或配置文件**（只保存本地目录路径 `profileDir`）。
- 遇到 `429` / `403` 必须尊重熔断保护，**禁止写自动轮号重试逻辑**。
