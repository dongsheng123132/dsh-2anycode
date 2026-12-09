// 2AnyCode (2Any) — Beginner-friendly DSH Web Settings UI.
// Zero external dependencies; uses host React; progressive disclosure:
//   - Top view: 1-click import + "Copy for AI to setup" + clean account rows
//   - Advanced drawer: permission mode, Reverse MCP, subagent, quota, profileDir
;(function () {
  // A future DSH may rename the loader or drop it entirely; that must cost only the
  // settings panel, never a synchronous TypeError in the renderer.
  if (typeof window === 'undefined' || !window.__ModuleLoader__ || typeof window.__ModuleLoader__.load !== 'function') {
    try { console.warn('[2anycode] DSH module loader unavailable; settings UI not registered') } catch (e) {}
    return
  }
  window.__ModuleLoader__.load({
  id: 'dsh-2anycode',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports

    var React = null
    try { React = require('react') } catch (e) { React = null }
    var API = 'api/plugins/dsh-2anycode'

    var AI_SETUP_PROMPT = [
      '请帮我自动配置和调试 DeepSeek Harness 的 2AnyCode (dsh-2anycode) 插件：',
      '1. 先找到插件目录下的 skills/2anycode/SKILL.md 阅读指引（本机常见路径：~/.dsh/profiles/desktop/node_modules/dsh-2anycode）；',
      '2. 依次运行 `2any doctor --json`、`2any scan --json`、`2any setup --all --json`、`2any test --image --json`（若 `2any` 不在 PATH，用 `node ~/.dsh/profiles/desktop/node_modules/dsh-2anycode/bin/2any.mjs` 替代 `2any`）；',
      '3. `--image` 会真实跑一次看图自测（每个账号消耗一次很小的额度），请确认每个账号的 vision.ok 都为 true，也就是图像与文字输入都真的能用；',
      '4. 有账号登录态缺失时，用结果里的 loginCommand 给我官方登录命令；没登录又暂时不想登的，帮我跑 `2any account --disable <id>` 先停用（配置不丢）；',
      '5. 把结果用简短中文汇报给我（哪些能用、哪些要登录、下一步做什么）。',
    ].join('\n')

    var AI_PR_PROMPT = [
      '请基于 dsh-2anycode 仓库帮我优化体验并提一个干净的 PR：',
      '1. 阅读仓库里的 AGENTS.md 与 skills/2anycode/SKILL.md；',
      '2. 切新分支改完代码后跑 `npm test` 确认全绿；',
      '3. 执行 `node bin/2any.mjs pr --title "feat: ..." --draft` 自动校验并打开 GitHub PR，把链接发给我合并。',
    ].join('\n')

    function apiCall(subpath, body) {
      var opts = body !== undefined
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : { method: 'GET' }
      return fetch(API + subpath, opts).then(function (res) {
        return res.json().catch(function () { return {} }).then(function (data) {
          var out = data && typeof data === 'object' ? data : {}
          if (!res.ok && out.ok !== true) {
            out.ok = false
            out.message = out.message || ('HTTP ' + res.status)
          }
          return out
        })
      }).catch(function (err) {
        // Network rejection (host restart, CSP, offline) must resolve to a normal error
        // object so every caller can clear its busy flag and show a notice.
        return { ok: false, message: '网络请求失败：' + ((err && err.message) || err) }
      })
    }

    function copyText(text) {
      if (navigator && navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text).then(function () { return true }).catch(function () { return false })
      }
      return Promise.resolve(false)
    }

    function h(tag, props) {
      var children = Array.prototype.slice.call(arguments, 2)
      return React.createElement.apply(React, [tag, props].concat(children))
    }

    var S = {
      wrap: { maxWidth: 740, padding: '20px 24px 48px', fontFamily: 'inherit', color: 'inherit' },
      topBar: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap', marginBottom: 16 },
      title: { margin: 0, fontSize: 19, fontWeight: 650, letterSpacing: '-0.02em' },
      sub: { margin: '4px 0 0', fontSize: 12.5, opacity: 0.68 },
      actions: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
      btn: {
        padding: '7px 13px', borderRadius: 9, border: '1px solid rgba(128,128,128,0.28)',
        background: 'transparent', color: 'inherit', fontSize: 12.5, fontWeight: 500, cursor: 'pointer',
      },
      btnPrimary: {
        padding: '7px 14px', borderRadius: 9, border: '1px solid #2563eb',
        background: '#2563eb', color: '#ffffff', fontSize: 12.5, fontWeight: 550, cursor: 'pointer',
      },
      btnGhost: {
        padding: '5px 9px', borderRadius: 7, border: 'none',
        background: 'rgba(128,128,128,0.1)', color: 'inherit', fontSize: 12, cursor: 'pointer',
      },
      btnDanger: {
        padding: '5px 10px', borderRadius: 7, border: '1px solid rgba(220,38,38,0.4)',
        background: 'transparent', color: '#dc2626', fontSize: 12, cursor: 'pointer',
      },
      toast: {
        position: 'sticky', top: 8, zIndex: 20,
        padding: '9px 13px', borderRadius: 10, fontSize: 12.5, marginBottom: 14,
        border: '1px solid rgba(37,99,235,0.45)', background: 'rgba(20,32,58,0.92)', color: '#e5efff',
        backdropFilter: 'blur(8px)',
      },
      card: {
        border: '1px solid rgba(128,128,128,0.2)', borderRadius: 13, padding: '14px 16px',
        marginBottom: 10, background: 'rgba(128,128,128,0.03)',
      },
      row: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      pill: {
        display: 'inline-block', padding: '2px 8px', borderRadius: 999, fontSize: 11, fontWeight: 550,
        background: 'rgba(128,128,128,0.12)', marginLeft: 7,
      },
      pillGood: {
        display: 'inline-block', padding: '2px 8px', borderRadius: 999, fontSize: 11, fontWeight: 550,
        background: 'rgba(16,185,129,0.14)', color: '#059669', marginLeft: 6,
      },
      drawer: {
        marginTop: 12, paddingTop: 12, borderTop: '1px solid rgba(128,128,128,0.16)',
        fontSize: 12.5, display: 'flex', flexDirection: 'column', gap: 10,
      },
      input: {
        width: '100%', boxSizing: 'border-box', padding: '7px 10px', borderRadius: 8,
        border: '1px solid rgba(128,128,128,0.28)', background: 'transparent', color: 'inherit', fontSize: 13,
      },
      label: { display: 'block', fontSize: 12, fontWeight: 500, marginBottom: 4, opacity: 0.8 },
      grid2: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 10 },
      warn: {
        padding: '7px 10px', borderRadius: 8, fontSize: 12, marginTop: 8,
        border: '1px solid rgba(217,119,6,0.42)', background: 'rgba(217,119,6,0.09)',
      },
      footer: {
        marginTop: 22, paddingTop: 14, borderTop: '1px solid rgba(128,128,128,0.15)',
        display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        fontSize: 12, opacity: 0.75,
      },
    }

    function TwoAnyCodeSettings() {
      var st = React.useState({ loading: true, accounts: [], drivers: [], permissionModes: [], scanPreview: [], active: {}, favorites: {} })
      var data = st[0], setData = st[1]
      var nt = React.useState('')
      var notice = nt[0], setNotice = nt[1]
      var imp = React.useState(false)
      var importOpen = imp[0], setImportOpen = imp[1]
      var sel = React.useState({})
      var selected = sel[0], setSelected = sel[1]
      var exp = React.useState({})
      var expanded = exp[0], setExpanded = exp[1]
      var ed = React.useState(null)
      var editing = ed[0], setEditing = ed[1]
      var bs = React.useState('')
      var busy = bs[0], setBusy = bs[1]
      var sm = React.useState({})
      var statusMap = sm[0], setStatusMap = sm[1]
      var fo = React.useState({})
      var favOpen = fo[0], setFavOpen = fo[1]
      var favRef = React.useRef({})
      var formRef = React.useRef(null)

      function reload() {
        apiCall('/state').then(function (res) {
          if (!res || !res.ok) {
            setNotice('读取 2AnyCode 状态失败：' + ((res && res.message) || '请稍后重试'))
            setData(function (p) { return Object.assign({}, p, { loading: false }) })
            return
          }
          favRef.current = res.favorites || {}
          setData({
            loading: false,
            accounts: res.accounts || [],
            drivers: res.drivers || [],
            permissionModes: res.permissionModes || [],
            scanPreview: res.scanPreview || [],
            active: res.active || {},
            favorites: res.favorites || {},
          })
          var initSel = {}
          ;(res.scanPreview || []).forEach(function (c) {
            if (!c.alreadyImported && c.authReady) initSel[c.id] = true
          })
          setSelected(initSel)
        })
      }

      React.useEffect(function () { reload() }, [])

      React.useEffect(function () {
        if (editing && formRef.current && typeof formRef.current.scrollIntoView === 'function') {
          formRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        }
      }, [editing])

      function driverMeta(driverId) {
        for (var i = 0; i < data.drivers.length; i++) {
          if (data.drivers[i].id === driverId) return data.drivers[i]
        }
        return { shortLabel: driverId, supportsImages: false }
      }

      function toggleExpand(id) {
        setExpanded(function (prev) {
          var next = Object.assign({}, prev)
          next[id] = !next[id]
          return next
        })
      }

      function handleCopyPrompt(text, label) {
        copyText(text).then(function (ok) {
          setNotice(ok ? ('已复制「' + label + '」，直接粘贴到任意 AI 对话框里发送即可！') : '浏览器未授权剪贴板，请手动复制。')
        })
      }

      function handleImportApply() {
        var ids = Object.keys(selected).filter(function (k) { return selected[k] })
        if (ids.length === 0) { setNotice('请先勾选至少一个账号'); return }
        setBusy('import')
        apiCall('/import/apply', { ids: ids }).then(function (res) {
          setBusy('')
          if (res && res.ok) {
            setNotice('导入成功！已新增 ' + (res.imported || []).length + ' 个订阅，底部模型选择器已立即可用。')
            setImportOpen(false)
            reload()
          } else {
            setNotice('导入失败：' + ((res && res.message) || '未知错误'))
          }
        })
      }

      function handleQuickUpdate(acct, patch) {
        apiCall('/accounts', Object.assign({}, acct, patch)).then(function (res) {
          if (res && res.ok) {
            setNotice('✓ 已自动保存「' + acct.displayName + '」（热生效，无需重启）')
            if (Array.isArray(res.accounts)) {
              setData(function (p) { return Object.assign({}, p, { accounts: res.accounts }) })
            } else {
              reload()
            }
          } else {
            setNotice('保存失败：' + ((res && res.message) || '未知错误'))
          }
        })
      }

      // The model menu shows one group per CLI (Codex / Claude / agy), not one per account.
      // This picks which account that group actually runs on.
      function handleActivate(acct) {
        setBusy('activate-' + acct.id)
        apiCall('/accounts/activate', { id: acct.id }).then(function (res) {
          setBusy('')
          if (res && res.ok) {
            setNotice('已把「' + acct.displayName + '」设为当前账号，模型菜单已热更新')
            reload()
          } else {
            setNotice('切换失败：' + ((res && res.message) || '未知错误'))
          }
        })
      }

      // How many rows this account contributes to the picker under its current preset.
      function visibleModelCount(acct, drv) {
        var total = (acct.models || []).length
        if ((acct.modelPreset || 'concise') === 'all') return total
        var favs = (data.favorites && data.favorites[acct.driver]) || []
        if (!favs.length) return total
        var ids = {}
        ;(acct.models || []).forEach(function (m) { ids[m.id] = true })
        driverCatalog(acct.driver).forEach(function (m) { ids[m.id] = true })
        var n = 0
        favs.forEach(function (id) { if (ids[id]) n += 1 })
        return n || total
      }

      function toggleFavOpen(driverId) {
        setFavOpen(function (prev) {
          var next = Object.assign({}, prev)
          next[driverId] = !next[driverId]
          return next
        })
      }

      // Union of the models the driver's enabled accounts know about, active account first.
      function driverCatalog(driverId) {
        var activeId = data.active && data.active[driverId]
        var list = data.accounts
          .filter(function (a) { return a.driver === driverId && a.enabled !== false })
          .sort(function (a, b) { return (a.id === activeId ? 0 : 1) - (b.id === activeId ? 0 : 1) })
        var seen = {}
        var out = []
        list.forEach(function (a) {
          ;(a.models || []).forEach(function (m) {
            if (seen[m.id]) return
            seen[m.id] = true
            out.push({ id: m.id, name: m.name || m.id })
          })
        })
        return out
      }

      function handleToggleFavorite(driverId, modelId) {
        var catalog = driverCatalog(driverId)
        var catalogIds = {}
        catalog.forEach(function (m) { catalogIds[m.id] = true })
        var base = (favRef.current && favRef.current[driverId]) || (data.favorites && data.favorites[driverId]) || []
        var current = base.filter(function (id) { return !!catalogIds[id] })
        var next = current.indexOf(modelId) >= 0
          ? current.filter(function (id) { return id !== modelId })
          : current.concat([modelId])
        if (next.length === 0) {
          setNotice('至少收藏一个模型；想临时看全部，就在账号「高级」里把「模型列表」切成「全部」。')
          return
        }
        // Apply immediately in ref + state so rapid consecutive checkbox clicks never clobber each other.
        var optimistic = Object.assign({}, favRef.current || data.favorites || {})
        optimistic[driverId] = next
        favRef.current = optimistic
        setData(function (p) { return Object.assign({}, p, { favorites: optimistic }) })
        apiCall('/accounts/favorites', { driver: driverId, ids: next }).then(function (res) {
          if (res && res.ok) {
            setNotice('✓ 已自动保存收藏，模型菜单已热更新（无需点保存）')
            if (res.favorites && favRef.current === optimistic) {
              favRef.current = res.favorites
              setData(function (p) {
                return Object.assign({}, p, {
                  favorites: res.favorites,
                  accounts: Array.isArray(res.accounts) ? res.accounts : p.accounts,
                })
              })
            }
          } else {
            setNotice('保存收藏失败：' + ((res && res.message) || '未知错误'))
            reload()
          }
        })
      }

      function handleProbe(acct) {
        setBusy('probe-' + acct.id)
        setNotice('正在测通「' + acct.displayName + '」并同步最新模型…')
        apiCall('/accounts/probe', { id: acct.id }).then(function (res) {
          setBusy('')
          if (res && res.ok) {
            var cnt = (res.probe && res.probe.models && res.probe.models.length) || 0
            var detail = (res.probe && res.probe.message) || ('连接正常，已同步 ' + cnt + ' 个模型！')
            setNotice('「' + acct.displayName + '」' + detail)
            reload()
          } else {
            setNotice('测通失败：' + ((res && res.message) || '请确认该官方 CLI 已完成登录'))
          }
        })
      }

      function handleStatus(acct) {
        setBusy('status-' + acct.id)
        apiCall('/accounts/status', { id: acct.id }).then(function (res) {
          setBusy('')
          if (res && res.ok && res.status) {
            setStatusMap(function (prev) {
              var next = Object.assign({}, prev)
              next[acct.id] = res.status
              return next
            })
          } else {
            setNotice('读取「' + acct.displayName + '」状态失败：' + ((res && res.message) || '未知错误'))
          }
        })
      }

      function handleDelete(acct) {
        apiCall('/accounts/delete', { id: acct.id }).then(function (res) {
          if (res && res.ok) { setNotice('已移除「' + acct.displayName + '」'); reload() }
          else setNotice('移除失败：' + ((res && res.message) || '未知错误'))
        })
      }

      function handleResetCircuit(acct) {
        apiCall('/accounts/reset-circuit', { id: acct.id }).then(function (res) {
          if (res && res.ok) { setNotice('已解除「' + acct.displayName + '」的保护熔断'); reload() }
          else setNotice('解除熔断失败：' + ((res && res.message) || '未知错误'))
        })
      }

      function handleSaveForm(ev) {
        ev.preventDefault()
        if (!editing) return
        setBusy('save')
        var payload = Object.assign({}, editing)
        if (typeof payload.modelsText === 'string') {
          var list = payload.modelsText.split(/[\n,]+/).map(function (x) { return x.trim() }).filter(Boolean)
          if (list.length > 0) payload.models = list
          delete payload.modelsText
        }
        apiCall('/accounts', payload).then(function (res) {
          setBusy('')
          if (res && res.ok) {
            setNotice('已保存「' + res.account.displayName + '」，底部模型选择器已热生效！')
            setEditing(null)
            reload()
          } else {
            setNotice('保存失败：' + ((res && res.message) || '未知错误'))
          }
        })
      }

      if (data.loading) return h('div', { style: S.wrap }, '正在加载 2AnyCode…')

      var readyToImport = data.scanPreview.filter(function (c) { return !c.alreadyImported && c.authReady }).length
      var driverIds = []
      data.accounts.forEach(function (a) {
        if (a.enabled !== false && driverIds.indexOf(a.driver) < 0) driverIds.push(a.driver)
      })

      return h('div', { style: S.wrap },
        // Clean header
        h('div', { style: S.topBar },
          h('div', null,
            h('h2', { style: S.title }, '2AnyCode (2Any)'),
            h('p', { style: S.sub }, '原生多订阅控制台 · 100% 官方 CLI 保号 · 支持图+文 · 跨家增量接力')
          ),
          h('div', { style: S.actions },
            h('button', { style: S.btnPrimary, onClick: function () { setImportOpen(!importOpen) } },
              importOpen ? '收起导入' : ('一键导入订阅' + (readyToImport > 0 ? (' (' + readyToImport + ')') : ''))
            ),
            h('button', { style: S.btn, onClick: function () { handleCopyPrompt(AI_SETUP_PROMPT, 'AI 自动配置口令') } },
              '复制给 AI 帮我配'
            ),
            h('button', {
              style: S.btnGhost,
              onClick: function () {
                setEditing({ id: '', driver: 'agy', displayName: '', profileDir: '', command: '', permissionMode: 'workspace', reverseMcp: false, registerSubagent: false, enabled: true, modelsText: '' })
              },
            }, '+ 添加')
          )
        ),

        notice ? h('div', { style: S.toast }, notice) : null,

        // One-click import card
        importOpen ? h('div', { style: S.card },
          h('div', { style: S.row },
            h('strong', { style: { fontSize: 13.5 } }, '从本机自动发现（T3 Code / Orca / 已登录 CLI）'),
            h('button', { style: S.btnPrimary, disabled: busy === 'import', onClick: handleImportApply },
              busy === 'import' ? '导入中…' : '导入已选（秒生效）'
            )
          ),
          h('div', { style: { marginTop: 10 } },
            data.scanPreview.length === 0
              ? h('div', { style: S.sub }, '暂未发现现成账号。点右上角「复制给 AI 帮我配」让 AI 引导你登录。')
              : data.scanPreview.map(function (item) {
                  return h('label', {
                    key: item.importedFrom || item.id,
                    style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 0', borderBottom: '1px solid rgba(128,128,128,0.1)', fontSize: 13, cursor: 'pointer' },
                  },
                    h('input', {
                      type: 'checkbox',
                      checked: !!selected[item.id],
                      onChange: function (ev) {
                        var next = Object.assign({}, selected)
                        next[item.id] = ev.target.checked
                        setSelected(next)
                      },
                    }),
                    h('span', { style: { fontWeight: 550 } }, item.displayName),
                    h('span', { style: S.pill }, item.sourceLabel),
                    h('span', { style: { fontSize: 11.5, opacity: 0.68 } },
                      item.alreadyImported ? '已导入' : (item.authReady ? '可直接用' : '需登录')
                    )
                  )
                })
          )
        ) : null,

        // Add/Edit form (only when user clicks + 添加 or 编辑)
        editing ? h('form', { ref: formRef, style: S.card, onSubmit: handleSaveForm },
          h('div', { style: { fontWeight: 600, marginBottom: 10, fontSize: 14 } }, editing.routeId ? ('编辑：' + editing.displayName) : '添加新订阅账号'),
          h('div', { style: S.grid2 },
            h('div', null,
              h('label', { style: S.label }, '订阅类型'),
              h('select', {
                style: S.input,
                value: editing.driver,
                onChange: function (ev) { setEditing(Object.assign({}, editing, { driver: ev.target.value })) },
              }, data.drivers.map(function (d) {
                return h('option', { key: d.id, value: d.id }, d.label + (d.available ? '' : ' (未安装)'))
              }))
            ),
            h('div', null,
              h('label', { style: S.label }, '名称（会显示在模型选择器）'),
              h('input', {
                style: S.input,
                placeholder: '例如：Agy 2号 / Codex 主力',
                value: editing.displayName,
                onChange: function (ev) { setEditing(Object.assign({}, editing, { displayName: ev.target.value })) },
                required: true,
              })
            )
          ),
          h('div', { style: S.grid2 },
            h('div', null,
              h('label', { style: S.label }, '独立配置目录（多账号必填不同路径，单号可留空）'),
              h('input', {
                style: S.input,
                placeholder: '~/.dsh/2anycode/profiles/agy/acct2',
                value: editing.profileDir || '',
                onChange: function (ev) { setEditing(Object.assign({}, editing, { profileDir: ev.target.value })) },
              })
            ),
            h('div', null,
              h('label', { style: S.label }, '权限档位'),
              h('select', {
                style: S.input,
                value: editing.permissionMode,
                onChange: function (ev) { setEditing(Object.assign({}, editing, { permissionMode: ev.target.value })) },
              }, data.permissionModes.map(function (m) {
                return h('option', { key: m.id, value: m.id }, m.label)
              }))
            )
          ),
          h('div', { style: S.actions },
            h('button', { type: 'submit', style: S.btnPrimary, disabled: busy === 'save' }, busy === 'save' ? '保存中…' : '保存并立即生效'),
            h('button', { type: 'button', style: S.btn, onClick: function () { setEditing(null) } }, '取消')
          )
        ) : null,

        // Favorites: what the DSH model menu shows. One short list per CLI keeps the picker
        // quiet; everything else stays one click away via "编辑收藏" or the account's 全部 preset.
        driverIds.length > 0 ? h('div', { style: S.card },
          h('div', { style: S.row },
            h('div', { style: { fontSize: 13.5, fontWeight: 550 } }, '模型菜单只显示收藏的模型'),
            h('span', { style: S.pillGood }, '自动保存 · 改完即生效')
          ),
          h('div', { style: Object.assign({}, S.sub, { marginTop: 4 }) }, '勾选或取消勾选会立刻保存并刷新底部模型菜单，不需要额外点保存或重启。'),
          driverIds.map(function (driverId) {
            var drv = driverMeta(driverId)
            var catalog = driverCatalog(driverId)
            var catalogById = {}
            catalog.forEach(function (m) { catalogById[m.id] = m })
            var favs = ((data.favorites && data.favorites[driverId]) || []).filter(function (id) { return !!catalogById[id] })
            var open = !!favOpen[driverId]
            return h('div', { key: 'fav-' + driverId, style: { marginTop: 12 } },
              h('div', { style: S.row },
                h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 5 } },
                  h('span', { style: S.pill }, drv.shortLabel || driverId),
                  favs.map(function (id) {
                    var hit = catalogById[id]
                    return h('span', { key: id, style: S.pillGood }, hit ? hit.name : id)
                  }),
                  h('span', { style: { fontSize: 11.5, opacity: 0.58 } }, '菜单显示 ' + (favs.length || catalog.length) + ' 个')
                ),
                h('button', { style: S.btnGhost, onClick: function () { toggleFavOpen(driverId) } }, open ? '收起 ▴' : '编辑收藏 ▾')
              ),
              open ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 } },
                catalog.map(function (m) {
                  var on = favs.indexOf(m.id) >= 0
                  return h('label', {
                    key: m.id,
                    style: {
                      display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, padding: '4px 8px',
                      borderRadius: 8, border: '1px solid ' + (on ? 'rgba(37,99,235,0.45)' : 'rgba(128,128,128,0.22)'),
                      cursor: 'pointer', opacity: on ? 1 : 0.7,
                    },
                  },
                    h('input', { type: 'checkbox', checked: on, onChange: function () { handleToggleFavorite(driverId, m.id) } }),
                    m.name
                  )
                })
              ) : null
            )
          })
        ) : null,

        // Clean account list (progressive disclosure)
        data.accounts.length === 0
          ? h('div', { style: S.card },
              h('div', { style: { fontSize: 13.5, fontWeight: 550, marginBottom: 4 } }, '还没有订阅账号'),
              h('div', { style: S.sub }, '点上方「一键导入订阅」3 秒导入 T3 Code / Orca / 本机账号，或点「复制给 AI 帮我配」让 AI 替你完成。')
            )
          : data.accounts.map(function (acct) {
              var drv = driverMeta(acct.driver)
              var cb = acct.circuitBreaker || { state: 'closed' }
              var isOpen = !!expanded[acct.id]
              var stInfo = statusMap[acct.id]
              var isActive = !!(data.active && data.active[acct.driver] === acct.id)
              var dotColor = cb.state !== 'closed' ? '#d97706' : (acct.accentColor || (acct.enabled !== false ? '#10b981' : '#9ca3af'))

              return h('div', { key: acct.id, style: S.card },
                h('div', { style: S.row },
                  h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap' } },
                    h('span', { style: { display: 'inline-block', width: 9, height: 9, borderRadius: 99, background: dotColor, marginRight: 9 } }),
                    h('strong', { style: { fontSize: 14.5 } }, acct.displayName),
                    h('span', { style: S.pill }, drv.shortLabel || acct.driver),
                    isActive ? h('span', { style: S.pillGood }, '当前') : null,
                    drv.supportsImages ? h('span', { style: S.pillGood }, '图+文') : null,
                    h('span', { style: { fontSize: 11.5, opacity: 0.58, marginLeft: 8 } }, visibleModelCount(acct, drv) + ' 模型')
                  ),
                  h('div', { style: S.actions },
                    h('label', { style: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 12.5, cursor: 'pointer' } },
                      h('input', {
                        type: 'checkbox',
                        checked: acct.enabled !== false,
                        onChange: function (ev) { handleQuickUpdate(acct, { enabled: ev.target.checked }) },
                      }),
                      acct.enabled !== false ? '已启用' : '已停用'
                    ),
                    acct.enabled !== false && !isActive
                      ? h('button', {
                          style: S.btnGhost,
                          disabled: busy === ('activate-' + acct.id),
                          onClick: function () { handleActivate(acct) },
                        }, busy === ('activate-' + acct.id) ? '切换中…' : '设为当前')
                      : null,
                    h('button', {
                      style: S.btnGhost,
                      disabled: busy === ('probe-' + acct.id),
                      onClick: function () { handleProbe(acct) },
                    }, busy === ('probe-' + acct.id) ? '测通中…' : '测通'),
                    h('button', { style: S.btnGhost, onClick: function () { toggleExpand(acct.id) } },
                      isOpen ? '收起 ▴' : '高级 ▾'
                    )
                  )
                ),

                cb.state !== 'closed' ? h('div', { style: S.warn },
                  '⚠️ 保护熔断（' + cb.state + '）：' + (cb.reason || '上游限流') + ' ',
                  h('button', { style: S.btn, onClick: function () { handleResetCircuit(acct) } }, '解除熔断')
                ) : null,

                isOpen ? h('div', { style: S.drawer },
                  h('div', { style: S.row },
                    h('div', { style: S.actions },
                      h('span', { style: { opacity: 0.72 } }, '权限：'),
                      h('select', {
                        value: acct.permissionMode || 'workspace',
                        style: { fontSize: 12, padding: '3px 7px', borderRadius: 7, border: '1px solid rgba(128,128,128,0.3)', background: 'transparent', color: 'inherit' },
                        onChange: function (ev) { handleQuickUpdate(acct, { permissionMode: ev.target.value }) },
                      }, data.permissionModes.map(function (m) {
                        return h('option', { key: m.id, value: m.id }, m.label)
                      })),
                      h('span', { style: { opacity: 0.72 } }, '模型列表：'),
                      h('select', {
                        value: acct.modelPreset || 'concise',
                        style: { fontSize: 12, padding: '3px 7px', borderRadius: 7, border: '1px solid rgba(128,128,128,0.3)', background: 'transparent', color: 'inherit' },
                        onChange: function (ev) { handleQuickUpdate(acct, { modelPreset: ev.target.value }) },
                      },
                        h('option', { value: 'concise' }, '收藏'),
                        h('option', { value: 'all' }, '全部')
                      ),
                      acct.driver === 'agy' ? h('label', { style: { cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 } },
                        h('input', {
                          type: 'checkbox',
                          checked: !!acct.reverseMcp,
                          onChange: function (ev) { handleQuickUpdate(acct, { reverseMcp: ev.target.checked }) },
                        }),
                        '走 DSH 审批卡片（反向 MCP）'
                      ) : null,
                      h('label', { style: { cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4 } },
                        h('input', {
                          type: 'checkbox',
                          checked: !!acct.registerSubagent,
                          onChange: function (ev) { handleQuickUpdate(acct, { registerSubagent: ev.target.checked }) },
                        }),
                        '作为子代理工具'
                      )
                    ),
                    h('div', { style: S.actions },
                      h('button', { style: S.btnGhost, disabled: busy === ('status-' + acct.id), onClick: function () { handleStatus(acct) } },
                        busy === ('status-' + acct.id) ? '查询中…' : '查额度'
                      ),
                      h('button', {
                        style: S.btnGhost,
                        onClick: function () {
                          setEditing(Object.assign({}, acct))
                        },
                      }, '编辑'),
                      h('button', { style: S.btnDanger, onClick: function () { handleDelete(acct) } }, '删除')
                    )
                  ),
                  h('div', { style: { fontSize: 11.5, opacity: 0.65 } },
                    '路由：' + acct.routeId + (acct.profileDir ? (' ｜目录：' + acct.profileDir) : '')
                  ),
                  stInfo ? h('div', { style: { fontSize: 12, opacity: 0.85 } },
                    '状态：' + (stInfo.available ? 'CLI 正常' : '缺 CLI') +
                    (stInfo.version ? (' · ' + stInfo.version) : '') +
                    (stInfo.quota && stInfo.quota.length ? (' ｜额度：' + stInfo.quota.map(function (q) { return q.group + ' ' + q.remaining }).join(' / ')) : '')
                  ) : null
                ) : null
              )
            }),

        // Calm footer with 1-click AI PR prompt
        h('div', { style: S.footer },
          h('span', null, 'MIT 开源 · 数据全留本机 · 零遥测零中转'),
          h('button', { style: S.btnGhost, onClick: function () { handleCopyPrompt(AI_PR_PROMPT, 'AI 提 PR 指南') } },
            '复制 AI 提 PR 口令'
          )
        )
      )
    }

    var INSTALLED = new WeakSet()

    // The host Plugins page declares the config slots (see
    // @deepseek-ai/dsh-client-ui-plugin-manager slot-contract):
    //   plugins.item         -> list, official plugins only (OCCUPIED by official settings pages)
    //   plugins.bundle.config -> keyed by the bundle's npm package name, rendered on the bundle page
    //   plugins.row.config    -> keyed by "<package name>#<row id>", gives that row a Configure control
    // A third-party bundle must use the two keyed slots; registering into plugins.item puts nothing
    // under this bundle and leaves the user with no settings surface at all.
    var BUNDLE_PACKAGE = 'dsh-2anycode'
    var ROW_KEY = BUNDLE_PACKAGE + '#dsh-2anycode'
    var SUMMARY = '多订阅账号池 · 一键导入 · 跨家增量接力 · 数据全留本机'

    function TwoAnyCodeConfigPanel(props) {
      var view = props && props.view
      if (view === 'summary') return h('span', null, SUMMARY)
      return h(TwoAnyCodeSettings, null)
    }

    function apply(ctx) {
      if (!React || !ctx || typeof ctx.inject !== 'function') return
      if (INSTALLED.has(ctx)) return
      INSTALLED.add(ctx)
      // Any throw below must clear the guard, otherwise this ctx can never mount again and the
      // settings page simply never appears — the exact "looks like it isn't installed" symptom.
      function fail(where, err) {
        INSTALLED.delete(ctx)
        try {
          if (typeof console !== 'undefined' && console.warn) console.warn('[2anycode] slot mount failed at ' + where + ':', (err && err.message) || err)
        } catch {}
      }
      function warn(where, err) {
        try {
          if (typeof console !== 'undefined' && console.warn) console.warn('[2anycode] ' + where + ' failed:', (err && err.message) || err)
        } catch {}
      }
      try {
        ctx.inject(['slots'], function (scope) {
          if (!scope.slots || typeof scope.slots.inject !== 'function') { fail('slots service', 'no slots.inject'); return }
          try {
            // Bundle page: our configuration between the description and the rows.
            scope.effect(function () {
              return scope.slots.inject('plugins.bundle.config', function () {
                try {
                  return scope.slots.register(
                    {
                      name: 'plugins.bundle.config',
                      key: BUNDLE_PACKAGE,
                      order: 12,
                    },
                    TwoAnyCodeConfigPanel
                  )
                } catch (err) {
                  warn('bundle slot register', err)
                  return function () {}
                }
              })
            })
            // Row page: a Configure control on the dsh-2anycode row.
            scope.effect(function () {
              return scope.slots.inject('plugins.row.config', function () {
                try {
                  return scope.slots.register(
                    {
                      name: 'plugins.row.config',
                      key: ROW_KEY,
                    },
                    TwoAnyCodeConfigPanel
                  )
                } catch (err) {
                  warn('row slot register', err)
                  return function () {}
                }
              })
            })
          } catch (err) { fail('slot register', err) }
        })
      } catch (err) { fail('ctx.inject', err) }
    }

    exports.apply = apply
    exports.TwoAnyCodeSettings = TwoAnyCodeSettings
    exports.TwoAnyCodeConfigPanel = TwoAnyCodeConfigPanel
    return module.exports
  },
  })
})()
