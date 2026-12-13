// Floating bench capsule (shell.overlay): draggable, stays visible regardless of composer re-renders.
// build: overlay-v2 (2026-12-13 19:54) - drag to reposition, position remembered per page origin.
const benchBeacon = (tag, extra) => {
  try {
    fetch('/bench/api/ui', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client: Object.assign({ tag, at: Date.now(), href: location.href }, extra) }),
    }).catch(() => {})
  } catch { /* ignore */ }
}
window.__ModuleLoader__.load({
  id: 'dsh-embedded-bench',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const POS_KEY = 'embedded-bench.pos'
    const muted = 'rgba(200,200,200,0.75)'
    const line = '1px solid rgba(160,160,160,0.35)'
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
    const dot = (status) => ({
      width: 8,
      height: 8,
      borderRadius: 4,
      background: status === 'open' ? '#22c55e' : status === 'error' ? '#f59e0b' : 'rgba(180,180,180,0.55)',
      display: 'inline-block',
      flex: 'none',
    })

    function loadPos() {
      try {
        const value = JSON.parse(localStorage.getItem(POS_KEY) || 'null')
        if (value && typeof value.x === 'number' && typeof value.y === 'number') {
          return { x: value.x, y: Math.max(56, value.y) }
        }
      } catch { /* ignore */ }
      return null
    }

    function clampPos(x, y, width, height) {
      const maxX = Math.max(0, window.innerWidth - width)
      const maxY = Math.max(0, window.innerHeight - Math.max(48, height))
      return { x: Math.min(Math.max(0, x), maxX), y: Math.min(Math.max(56, y), maxY) }
    }

    async function api(path, body) {
      const init = body
        ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : {}
      const response = await fetch('/bench/api/' + path, init)
      const value = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(value.error || 'HTTP ' + response.status)
      return value
    }

    class BenchBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) { return { error } }
      componentDidCatch(error) { benchBeacon('render-error', { message: String(error && error.message) }) }
      render() {
        if (!this.state.error) return this.props.children
        return h('div', {
          style: {
            position: 'fixed', right: 16, bottom: 16, zIndex: 2147483000, maxWidth: 360,
            background: '#7f1d1d', color: '#fff', padding: '8px 10px', borderRadius: 8, fontSize: 12,
          },
        }, 'bench: ' + String(this.state.error.message))
      }
    }
    const BenchShell = (props) => h(BenchBoundary, null, h(BenchDock, props))

    function BenchDock() {
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [expanded, setExpanded] = useState(false)
      const [port, setPort] = useState('')
      const [baud, setBaud] = useState(115200)
      const [text, setText] = useState('')
      const [pos, setPos] = useState(loadPos)
      const dragging = useRef(false)

      // A position saved on a wide window can land outside a narrower one; clamp on mount and resize.
      useEffect(() => {
        const fit = () => setPos((current) => (current ? clampPos(current.x, current.y, 240, 40) : current))
        fit()
        window.addEventListener('resize', fit)
        return () => window.removeEventListener('resize', fit)
      }, [])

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
      const sessions = (state && state.sessions) || []
      const active = sessions.find((item) => item.status === 'open')
      const currentPort = port
        || (active && active.port)
        || (sessions.length === 1 && sessions[0].port)
        || (ports[0] && ports[0].port)
        || ''
      const session = sessions.find((item) => item.port === currentPort)
        || (sessions.length === 1 ? sessions[0] : null)
      const portChoices = ports.slice()
      if (session && !portChoices.some((item) => item.port === session.port)) {
        portChoices.unshift({ port: session.port, type: session.status === 'error' ? '已移除' : '' })
      }
      const open = Boolean(session && session.status === 'open')
      const status = session ? session.status : 'idle'
      const label = session
        ? (session.alias === session.port ? session.port : session.alias + ' @ ' + session.port)
          + (session.status === 'error' ? ' · 已断开' : '')
        : (currentPort ? currentPort + ' · 未连接' : '未选择串口')
      const last = session && session.lines && session.lines.length
        ? session.lines[session.lines.length - 1].text
        : (open ? '等待数据…' : '未连接')

      useEffect(() => {
        if (session && session.baud) setBaud(session.baud)
      }, [session && session.alias])

      // Host-side position survives DSH restarts (localStorage is per port).
      useEffect(() => {
        let alive = true
        api('ui').then((value) => {
          if (!alive || !value) return
          if (value.pos && typeof value.pos.x === 'number' && typeof value.pos.y === 'number') {
            setPos({ x: value.pos.x, y: Math.max(56, value.pos.y) })
          }
        }).catch(() => { /* fall back to the default corner */ })
        return () => { alive = false }
      }, [])

      // Drag from anywhere on the capsule / panel grip; a real move suppresses the tap.
      const beginDrag = (event, onTap) => {
        if (event.button !== 0) return
        event.preventDefault()
        const rect = event.currentTarget.getBoundingClientRect()
        const startX = event.clientX
        const startY = event.clientY
        let moved = false
        let latest = null
        dragging.current = true

        const move = (ev) => {
          const dx = ev.clientX - startX
          const dy = ev.clientY - startY
          if (!moved && Math.abs(dx) + Math.abs(dy) > 4) moved = true
          if (!moved) return
          latest = clampPos(rect.left + dx, rect.top + dy, rect.width, rect.height)
          setPos(latest)
        }
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          dragging.current = false
          if (moved) {
            if (latest) {
              try { localStorage.setItem(POS_KEY, JSON.stringify(latest)) } catch { /* ignore */ }
              api('ui', { pos: latest }).catch(() => { /* host may be older */ })
            }
          } else if (onTap) {
            onTap()
          }
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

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

      const place = pos
        ? { left: pos.x, top: pos.y, right: 'auto', bottom: 'auto' }
        : { right: 16, bottom: 16 }
      const shell = { color: '#e8e8e8', fontSize: 12, fontFamily: 'inherit' }

      if (!expanded) {
        const pill = h('button', {
          type: 'button',
          onPointerDown: (event) => beginDrag(event, () => setExpanded(true)),
          title: label + '（可拖动）',
          style: {
            ...shell, position: 'fixed', ...place, zIndex: 2147483000,
            display: 'flex', alignItems: 'center', gap: 6, maxWidth: 300,
            background: 'rgba(28,28,30,0.92)', WebkitAppRegion: 'no-drag', border: '1px solid rgba(255,255,255,0.16)',
            borderRadius: 999, padding: '6px 12px', boxShadow: '0 6px 20px rgba(0,0,0,0.35)',
            cursor: 'grab', backdropFilter: 'blur(8px)', userSelect: 'none', touchAction: 'none',
          },
        }, h('span', { style: dot(status) }),
        h('span', { style: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 150 } }, label),
        h('span', { style: { color: muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 110 } }, last))
        return pill
      }

      return h('div', {
        'data-bench': 'panel',
        style: {
          ...shell, position: 'fixed', ...place, zIndex: 2147483000, width: 390,
          display: 'flex', flexDirection: 'column', gap: 6,
          background: 'rgba(28,28,30,0.96)', WebkitAppRegion: 'no-drag', border: '1px solid rgba(255,255,255,0.16)',
          borderRadius: 12, padding: '8px 12px 10px', boxShadow: '0 10px 30px rgba(0,0,0,0.45)',
          backdropFilter: 'blur(10px)', boxSizing: 'border-box',
        },
      },
      h('div', {
        onPointerDown: (event) => beginDrag(event),
        style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'grab', userSelect: 'none', color: muted, touchAction: 'none', padding: '0 0 2px' },
      },
      h('span', { style: { letterSpacing: 2 } }, '⠿'),
      h('span', null, label),
      h('button', {
        type: 'button', onClick: () => setExpanded(false),
        style: { ...control, marginLeft: 'auto', padding: '1px 7px', color: 'inherit' }, title: '收起',
      }, '—')),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
        h('span', { style: dot(status), title: session && session.error ? session.error : (open ? '已连接' : '未连接') }),
        h('select', {
          value: currentPort,
          disabled: open || busy,
          onChange: (event) => setPort(event.target.value),
          style: { ...field, maxWidth: 170, cursor: 'pointer', background: '#1c1c1e' },
          title: '串口',
        },
        portChoices.length
          ? portChoices.map((item) => h('option', { key: item.port, value: item.port }, item.port + (item.type ? ' · ' + item.type : '')))
          : h('option', { value: '' }, '未发现串口')),
        h('input', {
          type: 'number', value: baud, disabled: open || busy, min: 300, max: 4000000,
          onChange: (event) => setBaud(event.target.value),
          style: { ...field, width: 72, background: '#1c1c1e' }, title: '波特率',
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
          type: 'button',
          onClick: () => {
            api('browser', { url: location.origin + '/bench/' })
              .catch(() => { try { window.open('/bench/', '_blank', 'noopener') } catch { /* ignored */ } })
          },
          style: { ...control, marginLeft: 'auto' }, title: '完整工作台',
        }, '工作台')),
      h('div', { style: { color: muted, fontFamily: 'ui-monospace, Menlo, Consolas, monospace', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, last),
      h('div', { style: { display: 'flex', gap: 6 } },
        h('input', {
          value: text, onChange: (event) => setText(event.target.value),
          onKeyDown: (event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); if (text) send() } },
          placeholder: open ? '发送到串口（回车）' : '连接后可发送',
          style: { ...field, flex: 1, background: '#1c1c1e' }, disabled: !open,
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
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'embedded-bench-capsule', order: 50,
        }, BenchShell))
      },
    }
  },
})
