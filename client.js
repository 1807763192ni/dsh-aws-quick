window.__ModuleLoader__.load({
  id: 'dsh-aws-quick',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React

    const NAMESPACE = 'dsh-aws-quick'
    const SECTION_ID = 'aws-quick'
    const BASE = '/plugins/dsh-aws-quick'

    // Copy in both languages. `t` falls back to the key when a locale is
    // missing, so every label here is also a readable English string.
    const COPY = {
      zh: {
        nav: 'Amazon Quick',
        title: 'Amazon Quick',
        intro: '把 Amazon Quick 账号当作模型提供方。登录一次，之后 token 自动续期。',
        loading: '加载中…',
        accounts: '账号池',
        oneAccount: '1 个账号',
        nAccounts: '{n} 个账号',
        empty: '还没有账号。点下面「登录新账号」。',
        current: '当前使用',
        standby: '备用',
        renews: 'token 续期至',
        use: '使用',
        remove: '移除',
        signIn: '登录新账号',
        signingIn: '等待浏览器里完成…',
        clickToCancel: '点一下取消这次登录',
        signInHint: '会打开浏览器到 Amazon Quick 授权页。',
        ifNotOpened: '如果浏览器没自动打开，把这个地址贴进去：',
        poolNote: '当前使用的账号负责回答请求。它额度用尽时，会自动换池里另一个账号重试。',
        bridgeDown: '本地桥接进程还没起来。它随插件启动，稍等几秒；一直不行看插件日志。',
        failed: '操作失败',
        contextTitle: '上下文窗口（token）',
        contextCurrent: '当前',
        contextSave: '保存',
        contextHint: 'DSH 按这个数字决定什么时候压缩上下文。桥把一轮塞进 Quick 的单条消息（默认 63 KB），默认 128000，可调范围 32000–1000000。设太大时 DSH 来不及压缩，旧轮次会被桥裁掉或转成附件。',
      },
      en: {
        nav: 'Amazon Quick',
        title: 'Amazon Quick',
        intro: 'Your Amazon Quick account as a model provider. Sign in once; tokens renew on their own.',
        loading: 'Loading…',
        accounts: 'Account pool',
        oneAccount: '1 account',
        nAccounts: '{n} accounts',
        empty: 'No account yet. Use “Sign in another account” below.',
        current: 'In use',
        standby: 'Standby',
        renews: 'token renews',
        use: 'Use',
        remove: 'Remove',
        signIn: 'Sign in another account',
        signingIn: 'Waiting for the browser…',
        clickToCancel: 'Click to cancel this sign-in',
        signInHint: 'Opens Amazon Quick in your browser.',
        ifNotOpened: 'If the browser did not open, paste this into it:',
        poolNote: 'The active account answers requests. When it runs out of quota, another account in the pool is tried.',
        bridgeDown: 'The local bridge is not running yet. It starts with the plugin — wait a moment, or check the plugin log.',
        failed: 'Action failed',
        contextTitle: 'Context window (tokens)',
        contextCurrent: 'Current',
        contextSave: 'Save',
        contextHint: 'DSH uses this number to decide when to compact. The bridge packs a turn into one Quick message (63 KB by default), so the default is 128000; range 32000–1000000. Set too high, DSH compacts too late and the bridge shortens or attaches older turns.',
      },
    }

    // Relative to the page so a DSH served from a sub-path still resolves.
    const url = (path) => new URL(`${BASE}/${path}`, document.baseURI).pathname

    async function getPool() {
      const response = await fetch(url('pool'), { headers: { accept: 'application/json' } })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }

    async function post(path, body = {}) {
      const response = await fetch(url(path), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const text = await response.text()
      let value = {}
      try { value = JSON.parse(text) } catch {}
      if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`)
      return value
    }

    // ---- styles (host theme tokens only) -----------------------------------

    const style = {
      section: { display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 820, color: 'var(--dsw-alias-label-primary)' },
      title: { margin: 0, fontSize: 18, fontWeight: 600 },
      intro: { margin: 0, fontSize: 13, color: 'var(--dsw-alias-label-tertiary)' },
      card: { border: '1px solid var(--dsw-alias-border-l2)', borderRadius: 10, padding: 14, display: 'flex', flexDirection: 'column', gap: 10, background: 'var(--dsw-alias-bg-l1)' },
      row: { display: 'flex', alignItems: 'center', gap: 10 },
      label: { fontSize: 13, fontWeight: 600 },
      hint: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' },
      input: { padding: '6px 10px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', fontSize: 13, width: 140 },
      button: { padding: '6px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', fontSize: 13, cursor: 'pointer' },
      // A primary button must use the token the host's own primary buttons
      // use. `brand-primary` is a brand accent, not a button fill: in the
      // light theme it can be a light colour, which made white text vanish.
      primary: {
        padding: '6px 12px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-button-primary-fill)',
        background: 'var(--dsw-alias-button-primary-fill)',
        color: 'var(--dsw-alias-label-primary-foreground)',
        fontSize: 13,
        cursor: 'pointer',
        fontWeight: 500,
      },
      banner: (tone) => ({ padding: '8px 12px', borderRadius: 8, fontSize: 12, background: `color-mix(in srgb, var(--dsw-alias-${tone === 'warning' ? 'state-warn' : 'state-error'}-primary) 12%, transparent)`, color: `var(--dsw-alias-label-${tone === 'warning' ? 'warning' : 'error'})` }),
      account: { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2)' },
      active: { borderColor: 'var(--dsw-alias-button-primary-fill)', background: 'var(--dsw-alias-bg-layer-2)' },
      dot: (on) => ({ width: 8, height: 8, borderRadius: 4, background: on ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-tertiary)', flex: '0 0 auto' }),
      grow: { flex: '1 1 auto', minWidth: 0 },
    }

    // ---- component ---------------------------------------------------------

    function QuickAccountSettings({ t }) {
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [signInUrl, setSignInUrl] = useState('')
      const [contextWindow, setContextWindow] = useState(null)
      const [contextInput, setContextInput] = useState('')
      // `t` comes from the slot's `inject` (ctx.locale.bind(namespace)).
      // If a host ever hands it undefined, fall back to the English copy.
      const tt = (key) => {
        let value = COPY.en[key] ?? key
        if (typeof t === 'function') {
          try { const v = t(key); if (typeof v === 'string' && v !== '') value = v } catch {}
        }
        return value.replace('{n}', String(state?.accounts?.length ?? 0))
      }

      const refresh = useCallback(async () => {
        try {
          const next = await getPool()
          setState(next)
          setError('')
          // A finished sign-in leaves its URL behind; the link is stale
          // once the flow is over, so clear it with the pending flag. While
          // one is running, take the URL from the poll: the login response
          // only waits a few seconds for it to exist.
          if (next.signInPending !== true) setSignInUrl('')
          else if (typeof next.signInUrl === 'string' && next.signInUrl !== '') setSignInUrl(next.signInUrl)
        } catch (e) {
          setError(e.message)
        }
      }, [])

      useEffect(() => { refresh() }, [refresh])

      const refreshSettings = useCallback(async () => {
        try {
          const response = await fetch(url('settings'), { headers: { accept: 'application/json' } })
          if (!response.ok) return
          const next = await response.json()
          if (Number.isInteger(next.contextWindow)) {
            setContextWindow(next.contextWindow)
            setContextInput(String(next.contextWindow))
          }
        } catch {}
      }, [])

      useEffect(() => { refreshSettings() }, [refreshSettings])

      // Poll while a sign-in is running or while the bridge is still coming up.
      useEffect(() => {
        const pending = state?.signInPending
        const bridgeDown = state && !state.bridgeRunning
        if (!pending && !bridgeDown) return undefined
        const timer = setInterval(() => { refresh() }, pending ? 1500 : 3000)
        return () => clearInterval(timer)
      }, [state?.signInPending, state?.bridgeRunning, refresh])

      const act = async (fn, message) => {
        setBusy(true)
        setError('')
        try {
          await fn()
          if (message) setSignInUrl(message)
          await refresh()
        } catch (e) {
          setError(e.message)
        } finally {
          setBusy(false)
        }
      }

      const saveContext = () => act(async () => {
        const saved = await post('settings', { contextWindow: Number(contextInput) })
        if (Number.isInteger(saved.contextWindow)) {
          setContextWindow(saved.contextWindow)
          setContextInput(String(saved.contextWindow))
        }
        await refreshSettings()
      })

      if (state === null) {
        return h('div', { style: style.section },
          h('h2', { style: style.title }, tt('nav')),
          error ? h('div', { style: style.banner('warning') }, error) : h('p', { style: style.hint }, tt('loading')),
        )
      }

      const accounts = Array.isArray(state.accounts) ? state.accounts : []
      const busyNow = busy
      const signInPending = state.signInPending === true

      return h('div', { style: style.section },
        h('h2', { style: style.title }, tt('nav')),
        h('p', { style: style.intro }, tt('intro')),

        error ? h('div', { style: style.banner('warning') }, error) : null,
        state.bridgeRunning ? null : h('div', { style: style.banner('warning') }, tt('bridgeDown')),

        // --- account list
        h('div', { style: style.card },
          h('div', { style: style.row },
            h('span', { style: { ...style.label, ...style.grow } }, tt('accounts')),
            h('span', { style: style.hint }, accounts.length === 1 ? tt('oneAccount') : tt('nAccounts')),
          ),
          accounts.length === 0
            ? h('p', { style: style.hint }, tt('empty'))
            : accounts.map(account => h('div', { key: account.id, style: account.active ? { ...style.account, ...style.active } : style.account },
                h('span', { style: style.dot(account.active) }),
                h('div', { style: style.grow },
                  h('div', { style: { fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, account.label || account.id),
                  h('div', { style: style.hint },
                    account.active ? tt('current') : tt('standby'),
                    account.expiresAt ? ` · ${tt('renews')} ${new Date(account.expiresAt).toLocaleString()}` : '',
                  ),
                ),
                account.active ? null : h('button', { style: style.button, disabled: busyNow,
                  onClick: () => act(() => post('pool/activate', { id: account.id })) }, tt('use')),
                h('button', { style: style.button, disabled: busyNow,
                  onClick: () => act(() => post('pool/remove', { id: account.id })) }, tt('remove')),
              )),
        ),

        // --- sign in + out of pool
        h('div', { style: { ...style.card, gap: 8 } },
          h('div', { style: style.row },
            signInPending
              ? h('button', { style: style.button, disabled: busyNow,
                  onClick: () => act(async () => {
                    await post('pool/cancel')
                    setSignInUrl('')
                  }) }, tt('signingIn'))
              : h('button', { style: style.primary, disabled: busyNow,
                  onClick: () => act(async () => {
                    const started = await post('pool/login', {})
                    setSignInUrl(started.url || '')
                    return started
                  }) }, tt('signIn')),
            h('span', { style: style.hint }, signInPending ? tt('clickToCancel') : tt('signInHint'))
          ),
          state.signInError ? h('div', { style: style.banner('warning') }, state.signInError) : null,
          signInUrl ? h('div', { style: style.hint },
            tt('ifNotOpened'),
            h('div', { style: { marginTop: 4, wordBreak: 'break-all', fontSize: 12 } }, signInUrl),
          ) : null,
          h('p', { style: style.hint }, tt('poolNote')),
        ),

        // --- context window: the one number the plugin reports to DSH as
        // model capacity, and the one the user may want to tune per machine
        h('div', { style: { ...style.card, gap: 8 } },
          h('div', { style: style.row },
            h('span', { style: { ...style.label, ...style.grow } }, tt('contextTitle')),
            h('span', { style: style.hint }, contextWindow === null ? '' : `${tt('contextCurrent')} ${contextWindow}`),
          ),
          h('div', { style: style.row },
            h('input', {
              type: 'number',
              inputMode: 'numeric',
              min: 32000,
              max: 1000000,
              step: 1000,
              value: contextInput,
              disabled: busyNow,
              style: style.input,
              'aria-label': tt('contextTitle'),
              onChange: event => setContextInput(event.target.value),
            }),
            h('button', {
              style: style.primary,
              disabled: busyNow || contextInput === '',
              onClick: saveContext,
            }, tt('contextSave')),
          ),
          h('p', { style: style.hint }, tt('contextHint')),
        ),
      )
    }

    return {
      name: 'dsh-aws-quick',
      inject: ['slots', 'locale'],
      apply(ctx) {
        // The section label and the component both read through this binding;
        // the shell's own label() calls run before the locale is ready, so the
        // bound function is kept and called at render time.
        let t = (key) => (COPY.en[key] ?? key)
        try {
          if (ctx.locale?.register) ctx.effect(() => ctx.locale.register(NAMESPACE, COPY))
          if (ctx.locale?.bind) t = ctx.locale.bind(NAMESPACE)
        } catch {}
        const QuickAccountSettingsLocalized = (props) => QuickAccountSettings({ ...props, t: props.t ?? t })

        // Register the section and its nav icon together: the shell renders
        // the icon by the same id this row uses.
        const registerSection = () => ctx.slots.inject('settings.section', () => {
          const disposers = []
          disposers.push(ctx.slots.register({
            name: 'settings.section',
            id: SECTION_ID,
            order: 36,
            label: () => t('nav'),
            locale: NAMESPACE,
          }, QuickAccountSettingsLocalized))
          try {
            const iconInject = ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
              name: 'settings.section.icon',
              id: SECTION_ID,
              locale: NAMESPACE,
            }, () => h('svg', { width: 16, height: 16, viewBox: '0 0 36 36', 'aria-hidden': true, style: { display: 'block' } },
              h('rect', { x: 5.5, y: 7, width: 25, height: 19, rx: 5, fill: '#3f6fd8' }),
              h('path', { d: 'M11 25.5 L11 31.5 L17 25.5 Z', fill: '#2b4fa8' }),
              h('g', { fill: 'none', stroke: '#fff', strokeWidth: 2, strokeLinecap: 'round' },
                h('path', { d: 'M10.5 13.5 H25.5' }),
                h('path', { d: 'M10.5 18 H25.5' }),
                h('path', { d: 'M10.5 22.5 H19' }),
              ),
            )))
            if (typeof iconInject === 'function') disposers.push(iconInject)
          } catch {}
          return () => { for (const dispose of disposers) { try { dispose?.() } catch {} } }
        })
        registerSection()
      },
    }
  },
})
