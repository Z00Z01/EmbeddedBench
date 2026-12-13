// In-dialog bench strip: port select, live last line, send box and a shortcut to the full page.
// build: dock-v3 (2026-12-13 19:49) - bump revision so the host rebuilds the bundle.
window.__ModuleLoader__.load({
  id: 'dsh-embedded-bench',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const muted = 'rgba(127,127,127,0.9)'
    const line = '1px solid rgba(127,127,127,0.35)'
    const control = {
      background: 'transparent',
      color: 'inherit',
      border: line,
      borderRadius: 6,
      padding: '3px 8px',
      fontSize: 12,
      outline: 'none',
      cursor: 'pointer',
    }
    const field = { ...control, cursor: 'text', minWidth: 0 }
    const dot = (ok) => ({
      width: 8,
      height: 8,
      borderRadius: 4,
      background: ok ? '#22c55e' : 'rgba(127,127,127,0.5)',
      display: 'inline-block',
      flex: 'none',
    })

    async function api(path, body) {
      const init = body
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : {}
      const response = await fetch('/bench/api/' + path, init)
      const value = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(value.error || 'HTTP ' + response.status)
      return value
    }

    function BenchDock() {
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [port, setPort] = useState('')
      const [baud, setBaud] = useState(115200)
      const [text, setText] = useState('')

      useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const value = await api('state?lines=1')
            if (!alive) return
            setState(value)
            setError('')
          } catch (failure) {
            if (alive) setError(String((failure && failure.message) || failure))
          }
        }
        tick()
        const timer = setInterval(tick, 1500)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      const ports = (state && state.ports) || []
      const session = state && state.sessions && state.sessions[0]
      const open = Boolean(session && session.status === 'open')
      const currentPort = port || (ports[0] && ports[0].port) || ''

      useEffect(() => {
        if (session && session.baud) setBaud(session.baud)
      }, [session && session.alias])

      const run = async (work) => {
        setBusy(true)
        try { await work(); setError('') } catch (failure) { setError(String((failure && failure.message) || failure)) } finally { setBusy(false) }
      }
      const connect = () => run(async () => {
        if (open) await api('close', {})
        else await api('open', { port: currentPort, baud: Number(baud) || 115200 })
      })
      const send = () => run(async () => {
        if (!session) throw new Error('先连接一个串口')
        await api('send', { alias: session.alias, text })
        setText('')
      })

      const last = session && session.lines && session.lines.length
        ? session.lines[session.lines.length - 1]
        : (open ? '等待数据…' : '未连接')

      return h('div', {
        style: {
          display: 'flex', flexDirection: 'column', gap: 6, padding: '6px 2px 4px',
          width: '100%', alignSelf: 'stretch', boxSizing: 'border-box',
          fontSize: 12, color: 'inherit',
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
        h('span', { style: dot(open), title: open ? '已连接' : '未连接' }),
        h('select', {
          value: currentPort,
          disabled: open || busy,
          onChange: (event) => setPort(event.target.value),
          style: { ...field, maxWidth: 180, cursor: 'pointer' },
          title: '串口',
        },
        ports.length
          ? ports.map((item) => h('option', { key: item.port, value: item.port }, item.port + (item.type ? ' · ' + item.type : '')))
          : h('option', { value: '' }, '未发现串口')),
        h('input', {
          type: 'number', value: baud, disabled: open || busy, min: 300, max: 4000000,
          onChange: (event) => setBaud(event.target.value),
          style: { ...field, width: 78 }, title: '波特率',
        }),
        h('button', {
          type: 'button', onClick: connect, disabled: busy || (!open && !currentPort),
          style: { ...control, opacity: busy ? 0.5 : 1 },
        }, open ? '断开' : '连接'),
        h('button', {
          type: 'button', disabled: busy,
          onClick: () => run(async () => setState(await api('state?lines=1'))),
          style: { ...control, padding: '3px 6px' }, title: '刷新',
        }, '↻'),
        h('button', {
          type: 'button', onClick: () => window.open('/bench/', '_blank', 'noopener'),
          style: { ...control, marginLeft: 'auto' }, title: '完整工作台',
        }, '工作台')),
      h('div', { style: { color: muted, fontFamily: 'ui-monospace, Menlo, Consolas, monospace', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, last),
      h('div', { style: { display: 'flex', gap: 6 } },
        h('input', {
          value: text, onChange: (event) => setText(event.target.value),
          onKeyDown: (event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); if (text) send() } },
          placeholder: open ? '发送到串口（回车）' : '连接后可发送',
          style: { ...field, flex: 1 }, disabled: !open,
        }),
        h('button', {
          type: 'button', onClick: send, disabled: !open || busy || !text,
          style: { ...control, opacity: !open || busy || !text ? 0.5 : 1 },
        }, '发送')),
      error ? h('div', { style: { color: '#f87171', fontSize: 11 } }, error) : null)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'embedded-bench-dock', order: 5,
        }, BenchDock))
      },
    }
  },
})
