# dsh-2anycode (2AnyCode / 2Any) — 仓库约定

- 包名：`dsh-2anycode`（品牌名 **2AnyCode**，简称 **2Any**）
- 唯一版本源：`package.json`（当前 `0.1.0`，代码里一律读 `core/version.mjs` 的 `PKG_VERSION`，不许硬编码）
- 分层规矩：
  - `core/` 保持零外部依赖、纯 Node ESM，不引入 `@deepseek-ai/*`；
  - `adapters/dsh-plugin/host.mjs` 鸭子类型实现 DSH `LlmAdapter` 与 `connection.fetch`，避免双份 cordis 身份分裂；
  - `adapters/dsh-plugin/client.js` 复用宿主 `React`，通过 `plugins.bundle.config`（key = npm 包名）与 `plugins.row.config`（key = `包名#row id`）槽位挂载设置页；`plugins.item` 是官方插件专用，第三方不许用；
  - **刻意不绑 DSH 版本**：manifest 不写顶层 `engines.dsh`、不写 `dsh.engines`、不声明 `@deepseek-ai/dsh*` peer，宿主升级到 0.3/1.0 也不会拒载；
  - **模型菜单按 CLI 分组，不按账号**：每个 driver 只注册一条路由 `2any-<driver>`（`core/store.mjs` 的 `driverRouteId`），同 driver 的多个账号用「当前账号」切换（设置页 / `2any account --use` / `POST /accounts/activate`），route id 保持不变以免会话掉选择；组头 `2Any · agy1`，行上不加 badge（宿主会把 badge 重复到每一行）；
  - 模型默认只显示收藏：收藏按 driver 存在 `accounts.json` 的 `favorites`（设置页手工勾选 / `POST /accounts/favorites`），`drivers.mjs` 的 `defaultFavorites` 只是每 CLI 3 个的兜底；账号字段 `modelPreset`（`concise` 默认 / `all`）是「收藏 / 全部」逃生口，发现出来的 20 个 effort 变体不会全灌进选择器；
  - **Claude 账号的模型跟 `settings.json` 走**：`discoverClaudeModels` 读 magpie / 自定义网关的 `modelPicker.options`、`availableModels`、`env.ANTHROPIC_*`，官方订阅配置保持内置默认；账号字段 `modelsSource`（`settings` 自动同步 / `user` 手工指定）防止自动同步把手改的列表回滚，只有 `POST /probe` 用 `force` 覆盖；`upsert` 缺 `models` 时保留原列表，不重置成驱动默认值；
  - 所有账号配置与接力游标保存在 `~/.dsh/2anycode/`，绝不往仓库或插件包里写入任何凭据/密钥；设置 API 返回的 `env` 值一律用掩码（`SECRET_MASK`），前端回写掩码时保留原值；
  - 新增 REST 端点必须同时加进 `connection.fetch.register` 的显式路由清单，否则 404。
- 安全红线：
  - 100% 走本机官方签名 CLI，禁止直连私密 OAuth HTTP API；
  - `agy` 见 429/403 立刻 `session/cancel` 并熔断，禁止自动轮号；
  - 禁止给 Claude Code 传 `--bare`。
- 验收命令：`npm test`（纯单测）与 `npm run test:live`（真实本机双号 + Delta Handoff 验收）。
