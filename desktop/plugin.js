import * as sdk from '@hermes/plugin-sdk'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const { Button, host, PALETTE_AREA, ROUTES_AREA, SIDEBAR_NAV_AREA, Skeleton, STATUSBAR_AREAS, useQuery } = sdk

const ID = 'cadence'
const ROUTE = '/cadence'

function compact(value) {
  const n = Number(value) || 0
  if (n >= 1e9) return `${(n / 1e9).toFixed(1).replace(/\.0$/, '')}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`
  return String(Math.round(n))
}

function parseCli(output) {
  const lines = String(output || '').split('\n').map(line => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (lines[i].startsWith('{')) return JSON.parse(lines[i])
  }
  throw new Error(lines.slice(-2).join(' ') || 'Activity returned no data')
}

async function activity(argv) {
  if (typeof globalThis.__cadenceActivityImpl === 'function') {
    return globalThis.__cadenceActivityImpl(argv)
  }
  const args = ['cadence', ...argv, '--json']
  let response
  if (typeof host.requestProfile === 'function' && typeof host.profileRoutes === 'function') {
    const routes = await host.profileRoutes()
    const route = routes.find(item => item.primary) || routes.find(item => item.mode === 'local') || routes[0]
    if (route) {
      response = await host.requestProfile(
        route,
        'cli.exec',
        { argv: ['--profile', route.targetProfile, ...args], timeout: 90 },
        95000
      )
    }
  }
  response ||= await host.request('cli.exec', { argv: args, timeout: 90 })
  return readCli(response)
}

function readCli(response) {
  if (!response) throw new Error('No answer from Hermes')
  if (response.blocked) throw new Error(response.hint || 'The activity command was blocked')
  if (response.code) throw new Error(response.output || `Activity exited ${response.code}`)
  const payload = parseCli(response.output)
  if (payload.error) throw new Error(payload.error)
  return payload
}

const READ_BUDGET = '45'
const READ_ROUNDS = 80
const READ_TIMEOUTS = 3

function unknownBudget(error) {
  return /unrecognized arguments: --budget/i.test(String(error && error.message))
}

function timedOut(error) {
  return /time ?out|timed out/i.test(String(error && error.message))
}

async function readInSteps(run, onProgress) {
  let budget = true
  let timeouts = 0
  for (let round = 0; round < READ_ROUNDS; round += 1) {
    let payload
    try {
      payload = await run(budget ? ['--budget', READ_BUDGET] : [])
    } catch (error) {
      if (budget && unknownBudget(error)) {
        budget = false
        continue
      }
      if (budget && timedOut(error) && timeouts < READ_TIMEOUTS) {
        timeouts += 1
        if (onProgress) onProgress(null)
        continue
      }
      if (timedOut(error)) throw new Error('Hermes stopped the read before it finished. What was read is saved, so Try again picks up where it stopped.')
      throw error
    }
    if (!payload || !payload.pending) return payload
    timeouts = 0
    if (onProgress) onProgress(Number(payload.progress) || 0)
  }
  throw new Error('Your year is still being read. What was read is saved, so Try again picks up where it stopped.')
}

async function remoteMachines() {
  if (typeof host.profileRoutes !== 'function' || typeof host.requestProfile !== 'function') return []
  const seen = new Set()
  return (await host.profileRoutes()).filter(route => {
    if (route.mode !== 'remote' || seen.has(route.connectionId)) return false
    seen.add(route.connectionId)
    return true
  })
}

async function addRemoteMachine(route, year) {
  const exportOnce = async extra => readCli(await host.requestProfile(
    route,
    'cli.exec',
    { argv: ['--profile', route.targetProfile, 'cadence', 'wrapped', '--export', '--year', String(year), ...extra, '--json'], timeout: 90 },
    95000,
    { spawnPriority: 'foreground' }
  ))
  let payload
  try {
    payload = await readInSteps(exportOnce)
  } catch (error) {
    if (/unrecognized arguments|invalid choice|unknown command|not found/i.test(error.message)) throw new Error('install or update Cadence there first')
    throw error
  }
  return activity(['wrapped', '--add-json', JSON.stringify(payload)])
}

function Stat({ label, value, hint, rule }) {
  return jsxs('div', {
    className: 'min-w-0',
    style: { padding: '14px 16px', boxShadow: rule ? 'inset 1px 0 0 var(--ui-stroke-tertiary)' : undefined },
    children: [
      jsx('div', { className: 'truncate text-[0.68rem] text-(--ui-text-tertiary)', children: label }),
      jsx('div', { className: 'mt-1 truncate text-[1.2rem] font-medium leading-none text-foreground', children: value }),
      jsx('div', { className: 'mt-1.5 h-4 truncate text-[0.68rem] text-(--ui-text-quaternary)', children: hint || '' })
    ]
  })
}

function level(value, max) {
  if (!value || !max) return 0
  const ratio = value / max
  if (ratio > 0.75) return 4
  if (ratio > 0.45) return 3
  if (ratio > 0.2) return 2
  return 1
}

function cellColor(step) {
  if (!step) return 'color-mix(in srgb, var(--ui-text-quaternary) 28%, transparent)'
  const mix = [0, 34, 55, 76, 100][step]
  return `color-mix(in srgb, var(--ui-accent) ${mix}%, var(--ui-bg-tertiary))`
}

function metricValue(cell, mode, running) {
  if (mode === 'weekly') return cell.weekTokens
  if (mode === 'cumulative') return running
  return cell.tokens
}

function Heatmap({ cells, mode, rangeStart, selected, onSelect }) {
  const hostRef = useRef(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const node = hostRef.current
    if (!node) return undefined
    const measure = () => setWidth(node.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const weeks = []
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7))
  const valued = cells.map(cell => ({ ...cell, weekTokens: 0 }))
  weeks.forEach((week, index) => {
    const total = week.reduce((sum, cell) => sum + (cell.future ? 0 : cell.tokens), 0)
    week.forEach((cell, dayIndex) => {
      valued[index * 7 + dayIndex].weekTokens = total
    })
  })
  let running = 0
  const points = valued.map(cell => {
    if (!cell.future) running += cell.tokens
    return { ...cell, cumulative: running }
  })
  const max = Math.max(1, ...points.map(cell => metricValue(cell, mode, cell.cumulative)))
  const months = []
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  points.forEach((cell, index) => {
    if (index % 7 !== 0) return
    const label = monthNames[Number(cell.day.slice(5, 7)) - 1] || ''
    const column = index / 7
    const previous = months.at(-1)
    if (previous && (previous.label === label || column - previous.column < 3)) return
    months.push({ label, column })
  })
  const gap = 3
  const labelWidth = 78
  const gutter = 12
  const count = Math.max(1, weeks.length)
  const inner = Math.max(0, width - labelWidth - gutter)
  const fitted = inner ? Math.floor((inner - gap * (count - 1)) / count) : 12
  const cell = Math.max(11, Math.min(14, fitted || 12))
  const graphWidth = labelWidth + gutter + count * cell + Math.max(0, count - 1) * gap
  const track = `${cell}px`
  return jsx('div', {
    ref: hostRef,
    className: 'w-full overflow-x-auto',
    children: jsxs('div', {
        className: 'mx-auto',
        style: { width: graphWidth },
        children: [
          jsx('div', {
            className: 'relative text-[0.68rem] leading-none text-(--ui-text-tertiary)',
            style: { height: 16, marginLeft: labelWidth + gutter, marginBottom: 6 },
            children: months.map(month => jsx('span', {
              style: { position: 'absolute', left: month.column * (cell + gap), whiteSpace: 'nowrap' },
              children: month.label
            }, `${month.label}-${month.column}`))
          }),
          jsxs('div', {
            className: 'flex items-start',
            style: { gap: gutter },
            children: [
              jsx('div', {
                className: 'shrink-0 text-right text-[0.62rem] leading-none text-(--ui-text-tertiary)',
                style: { width: labelWidth, display: 'grid', gridTemplateRows: `repeat(7, ${track})`, rowGap: gap },
                children: ['Monday', '', 'Wednesday', '', 'Friday', '', ''].map((label, index) => jsx('span', {
                  style: { height: cell, lineHeight: `${cell}px`, fontSize: 11, whiteSpace: 'nowrap' },
                  children: label
                }, index))
              }),
              jsx('div', {
                style: {
                  display: 'grid',
                  gridTemplateRows: `repeat(7, ${track})`,
                  gridAutoColumns: track,
                  gridAutoFlow: 'column',
                  gap
                },
                children: points.map(cellPoint => {
                  const step = cellPoint.future ? 0 : level(metricValue(cellPoint, mode, cellPoint.cumulative), max)
                  const chosen = selected === cellPoint.day
                  return jsx('button', {
                    type: 'button',
                    title: cellPoint.future ? cellPoint.day : `${cellPoint.day}: ${compact(cellPoint.tokens)} estimated tokens, ${cellPoint.sessions} sessions`,
                    'aria-label': cellPoint.day,
                    style: {
                      width: cell,
                      height: cell,
                      padding: 0,
                      border: 0,
                      borderRadius: 2,
                      display: 'block',
                      boxSizing: 'border-box',
                      background: cellPoint.future ? 'transparent' : cellColor(step),
                      opacity: !cellPoint.future && rangeStart && cellPoint.day < rangeStart ? 0.28 : 1,
                      boxShadow: chosen ? 'inset 0 0 0 1px var(--ui-text-primary, var(--foreground))' : 'none'
                    },
                    onClick: () => !cellPoint.future && onSelect(cellPoint.day)
                  }, cellPoint.day)
                })
              })
            ]
          }),
          jsxs('div', {
            className: 'mt-2 flex items-center justify-end gap-1 text-[0.62rem] text-(--ui-text-tertiary)',
            style: { marginLeft: labelWidth + gutter },
            children: [
              jsx('span', { children: 'Less' }),
              [0, 1, 2, 3, 4].map(step => jsx('span', {
                'aria-hidden': 'true',
                style: {
                  width: cell,
                  height: cell,
                  borderRadius: 2,
                  background: cellColor(step),
                  display: 'inline-block'
                }
              }, step)),
              jsx('span', { children: 'More' })
            ]
          })
        ]
    })
  })
}

const SLICE_COLORS = [
  'var(--ui-accent)',
  'var(--ui-warm)',
  'var(--ui-cyan)',
  'var(--ui-purple)',
  'var(--ui-green)',
  'var(--ui-orange)',
  'var(--ui-yellow)',
  'var(--ui-blue)'
]
const BREAKDOWN_VIEWS = [['chart', 'Chart'], ['bars', 'Bars'], ['table', 'Table']]

function colorAt(index) {
  return SLICE_COLORS[index % SLICE_COLORS.length]
}

function storedView(key) {
  try {
    const value = localStorage.getItem(key)
    return BREAKDOWN_VIEWS.some(([id]) => id === value) ? value : 'chart'
  } catch {
    return 'chart'
  }
}

function saveView(key, value) {
  try { localStorage.setItem(key, value) } catch { /* the toggle still works for this visit */ }
}

const SCOPE_KEY = 'hermes.cadence.scope'
const SCOPES = [['all', 'All profiles'], ['profile', 'This profile']]
const SCOPE_EVENT = 'hermes.cadence.scope-change'

let scopeEpoch = 0

function bumpScopeEpoch(scope) {
  scopeEpoch += 1
  try {
    window.dispatchEvent(new CustomEvent(SCOPE_EVENT, { detail: { epoch: scopeEpoch, scope } }))
  } catch {
    /* ignore */
  }
}

// null follows plugins.entries.cadence.settings.scope; a click pins a choice on this device.
function storedScope() {
  try {
    const value = localStorage.getItem(SCOPE_KEY)
    return SCOPES.some(([id]) => id === value) ? value : null
  } catch {
    return null
  }
}

function useDeviceScope(initial) {
  const [scope, setScopeState] = useState(initial)
  const [epoch, setEpoch] = useState(scopeEpoch)
  useEffect(() => {
    const sync = event => {
      const chosen = event?.detail?.scope
      if (chosen !== undefined && SCOPES.some(([id]) => id === chosen)) {
        setScopeState(chosen)
      } else {
        setScopeState(storedScope())
      }
      setEpoch(scopeEpoch)
    }
    const onStorage = event => {
      if (event.key === SCOPE_KEY || event.key === null) sync(event)
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener(SCOPE_EVENT, sync)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(SCOPE_EVENT, sync)
    }
  }, [])
  const setScope = next => {
    setScopeState(next)
    bumpScopeEpoch(next)
  }
  return [scope, setScope, epoch]
}

function scopeArgs(scope) {
  return scope ? ['--scope', scope] : []
}

function topRows(rows, limit) {
  if (rows.length <= limit) return rows
  const rest = rows.slice(limit)
  const value = rest.reduce((sum, row) => sum + row.value, 0)
  const total = rows.reduce((sum, row) => sum + row.value, 0) || 1
  return rows.slice(0, limit).concat([{
    key: 'other',
    label: `${rest.length} more`,
    sub: '',
    value,
    display: `${Math.round((value / total) * 100)}%`
  }])
}

function Donut({ rows }) {
  const total = rows.reduce((sum, row) => sum + row.value, 0) || 1
  const radius = 42
  const circumference = 2 * Math.PI * radius
  let traveled = 0
  const slices = rows.filter(row => row.value > 0).map((row, index) => {
    const length = (row.value / total) * circumference
    const slice = { ...row, index, length, traveled }
    traveled += length
    return slice
  })
  const lead = slices[0]
  return jsxs('div', {
    style: { position: 'relative', width: 148, height: 148, flex: '0 0 auto' },
    children: [
      jsx('svg', {
        viewBox: '0 0 120 120',
        width: 148,
        height: 148,
        'aria-hidden': 'true',
        children: slices.map(slice => jsx('circle', {
          cx: 60,
          cy: 60,
          r: radius,
          fill: 'none',
          stroke: colorAt(slice.index),
          strokeWidth: 14,
          strokeDasharray: `${Math.max(slice.length - 1.2, 0)} ${circumference}`,
          strokeDashoffset: -slice.traveled,
          transform: 'rotate(-90 60 60)'
        }, slice.key))
      }),
      lead ? jsxs('div', {
        style: { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', textAlign: 'center', pointerEvents: 'none' },
        children: [
          jsx('div', { className: 'text-[0.95rem] font-medium leading-none text-foreground', children: `${Math.round((lead.value / total) * 100)}%` }),
          jsx('div', { className: 'mt-1 max-w-[78px] truncate text-[0.62rem] text-(--ui-text-tertiary)', children: lead.label })
        ]
      }) : null
    ]
  })
}

function Legend({ rows }) {
  const total = rows.reduce((sum, row) => sum + row.value, 0) || 1
  return jsx('ul', {
    className: 'min-w-0 flex-1',
    children: rows.map((row, index) => jsxs('li', {
      className: 'flex items-center gap-2 py-1 text-[0.72rem]',
      title: `${row.label}${row.sub ? ` · ${row.sub}` : ''} · ${row.display}`,
      children: [
        jsx('span', { 'aria-hidden': 'true', style: { width: 8, height: 8, borderRadius: 2, background: colorAt(index), flex: '0 0 auto' } }),
        jsxs('span', {
          className: 'min-w-0 flex-1 truncate text-foreground',
          children: [row.label, row.sub ? jsx('span', { className: 'text-(--ui-text-tertiary)', children: ` · ${row.sub}` }) : null]
        }),
        jsx('span', { className: 'shrink-0 text-(--ui-text-tertiary)', children: `${Math.round((row.value / total) * 100)}%` })
      ]
    }, row.key))
  })
}

function Bars({ rows }) {
  const max = Math.max(1, ...rows.map(row => row.value))
  return jsx('ul', {
    children: rows.map((row, index) => jsxs('li', {
      style: { padding: '6px 0' },
      children: [
        jsxs('div', {
          className: 'mb-1 flex items-baseline justify-between gap-3 text-[0.72rem]',
          children: [
            jsx('span', { className: 'min-w-0 truncate text-foreground', title: row.sub || row.label, children: row.label }),
            jsx('span', { className: 'shrink-0 text-(--ui-text-tertiary)', children: row.display })
          ]
        }),
        jsx('div', {
          style: { height: 7, borderRadius: 99, background: 'color-mix(in srgb, var(--ui-text-quaternary) 22%, transparent)' },
          children: jsx('div', {
            style: { width: `${Math.max(2, (row.value / max) * 100)}%`, height: '100%', borderRadius: 99, background: colorAt(index) }
          })
        })
      ]
    }, row.key))
  })
}

function Table({ rows, nameLabel }) {
  return jsxs('div', {
    children: [
      jsxs('div', {
        className: 'grid text-[0.62rem] text-(--ui-text-quaternary)',
        style: { gridTemplateColumns: 'minmax(0, 1fr) auto', paddingBottom: 6 },
        children: [jsx('span', { children: nameLabel }), jsx('span', { children: 'Amount' })]
      }),
      jsx('ul', {
        style: { maxHeight: 280, overflow: 'auto' },
        children: rows.map(row => jsxs('li', {
          className: 'grid items-center gap-3 border-t border-(--ui-stroke-tertiary) text-[0.72rem]',
          style: { gridTemplateColumns: 'minmax(0, 1fr) auto', padding: '7px 0' },
          children: [
            jsxs('span', {
              className: 'min-w-0',
              children: [
                jsx('span', { className: 'block truncate text-foreground', children: row.label }),
                row.sub ? jsx('span', { className: 'block truncate text-[0.62rem] text-(--ui-text-tertiary)', children: row.sub }) : null
              ]
            }),
            jsx('span', { className: 'shrink-0 text-(--ui-text-tertiary)', children: row.display })
          ]
        }, row.key))
      })
    ]
  })
}

function Breakdown({ title, rows, empty, view, onView, nameLabel }) {
  const shown = view === 'table' ? rows : topRows(rows, 6)
  let body = jsxs('div', {
    style: { display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' },
    children: [jsx(Donut, { rows: shown }), jsx(Legend, { rows: shown })]
  })
  if (!rows.length) body = jsx('div', { className: 'text-[0.72rem] text-(--ui-text-tertiary)', children: empty })
  else if (view === 'bars') body = jsx(Bars, { rows: shown })
  else if (view === 'table') body = jsx(Table, { rows, nameLabel })
  return jsxs('section', {
    className: 'rounded-xl border border-(--ui-stroke-tertiary)',
    style: { padding: 16 },
    children: [
      jsxs('div', {
        className: 'mb-3 flex items-center justify-between gap-3',
        children: [
          jsx('h2', { className: 'text-[0.82rem] font-medium text-foreground', children: title }),
          jsx(Toggles, { label: `${title} view`, options: BREAKDOWN_VIEWS, value: view, onChange: onView })
        ]
      }),
      body
    ]
  })
}

function modelRows(models) {
  return models.map(model => ({
    key: `${model.model}:${model.provider || ''}`,
    label: model.model,
    sub: model.provider || '',
    value: Number(model.tokens) || 0,
    display: `${compact(model.tokens)} · ${model.share}%`
  }))
}

function sourceRows(sources) {
  const total = sources.reduce((sum, source) => sum + (Number(source.sessions) || 0), 0) || 1
  return sources.map(source => ({
    key: source.source,
    label: source.source,
    sub: '',
    value: Number(source.sessions) || 0,
    display: `${source.sessions} sessions · ${Math.round((Number(source.sessions) / total) * 100)}%`
  }))
}

function profileRows(profiles) {
  const total = profiles.reduce((sum, row) => sum + (Number(row.tokens) || 0), 0) || 1
  return profiles.map(row => ({
    key: row.profile,
    label: row.profile,
    sub: `${row.sessions} sessions`,
    value: Number(row.tokens) || 0,
    display: `${compact(row.tokens)} · ${Math.round(((Number(row.tokens) || 0) / total) * 100)}%`
  }))
}

function isoDay(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function localDay(daysAgo) {
  const date = new Date()
  date.setDate(date.getDate() - daysAgo)
  return isoDay(date)
}

const TOGGLE_ON = 'color-mix(in srgb, var(--ui-text-quaternary) 24%, transparent)'

function Toggles({ options, value, onChange, label }) {
  return jsx('div', {
    role: 'group',
    'aria-label': label,
    className: 'flex text-[0.72rem]',
    style: { gap: 2, flexWrap: 'wrap' },
    children: options.map(([id, text]) => jsx('button', {
      type: 'button',
      'aria-pressed': id === value,
      className: id === value ? 'text-foreground' : 'text-(--ui-text-tertiary) hover:text-foreground',
      style: { padding: '3px 8px', borderRadius: 6, background: id === value ? TOGGLE_ON : 'transparent', transition: 'background-color .15s, color .15s' },
      onClick: () => onChange(id),
      children: text
    }, id))
  })
}

function Divider() {
  return jsx('span', { 'aria-hidden': 'true', style: { width: 1, height: 14, background: 'var(--ui-stroke-tertiary)', flex: '0 0 auto' } })
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function longDay(iso) {
  const [year, month, day] = String(iso).split('-').map(Number)
  if (!year || !month || !day) return String(iso)
  const date = new Date(year, month - 1, day)
  const thisYear = new Date().getFullYear() === year
  return `${WEEKDAY_NAMES[date.getDay()]}, ${MONTH_NAMES[month - 1]} ${day}${thisYear ? '' : `, ${year}`}`
}

function clockTime(seconds) {
  const value = Number(seconds)
  if (!value) return ''
  const date = new Date(value * 1000)
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function weekLine(weeks) {
  if (!weeks) return ''
  const part = (label, week) => (week.days ? `${label} ${compact(week.tokens)} across ${plural(week.days, 'day', 'days')}.` : `${label} nothing yet.`)
  return `${part('This week', weeks.this)} ${part('Last week', weeks.last)}`
}

const BANNER_KEY = 'hermes.cadence.wrapped.banner'

function wrappedSeason(now = new Date()) {
  return now.getMonth() === 11 || now.getMonth() === 0
}

function WrappedBanner({ now }) {
  const today = now || new Date()
  const year = defaultYear(today)
  const [hidden, setHidden] = useState(() => readKey(BANNER_KEY, '') === String(year))
  if (hidden || !wrappedSeason(today)) return null
  return jsxs('div', {
    className: 'rounded-xl',
    style: {
      display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', padding: '12px 14px 12px 16px',
      border: '1px solid color-mix(in srgb, var(--ui-accent) 38%, transparent)',
      background: 'linear-gradient(100deg, color-mix(in srgb, var(--ui-accent) 16%, transparent), transparent 72%)'
    },
    children: [
      jsx('span', {
        'aria-hidden': 'true',
        style: { width: 30, height: 30, borderRadius: 8, display: 'grid', placeItems: 'center', flex: '0 0 auto', color: 'var(--ui-accent)', background: 'color-mix(in srgb, var(--ui-accent) 18%, transparent)' },
        children: jsx('svg', { viewBox: '0 0 16 16', width: 15, height: 15, children: jsx('path', { d: 'M8 1.5 9.6 6.4 14.5 8 9.6 9.6 8 14.5 6.4 9.6 1.5 8 6.4 6.4Z', fill: 'currentColor' }) })
      }),
      jsxs('div', {
        className: 'min-w-0',
        style: { flex: '1 1 220px' },
        children: [
          jsx('div', { className: 'text-[0.82rem] font-medium text-foreground', children: `Your ${year} with Hermes is ready` }),
          jsx('div', { className: 'text-[0.72rem] text-(--ui-text-tertiary)', children: 'Hermes Wrapped turns your year into a story you can share.' })
        ]
      }),
      jsxs('div', {
        className: 'flex items-center',
        style: { gap: 6 },
        children: [
          jsx('button', {
            type: 'button',
            className: 'text-[0.72rem] font-medium',
            style: { padding: '6px 12px', borderRadius: 8, background: 'var(--ui-accent)', color: '#fff' },
            onClick: () => host.navigate(WRAPPED_ROUTE),
            children: 'Open Hermes Wrapped'
          }),
          jsx('button', {
            type: 'button',
            'aria-label': 'Hide this until next year',
            title: 'Hide this until next year',
            className: 'text-(--ui-text-tertiary) hover:text-foreground',
            style: { width: 28, height: 28, borderRadius: 6, display: 'grid', placeItems: 'center' },
            onClick: () => { saveView(BANNER_KEY, String(year)); setHidden(true) },
            children: jsx('svg', { viewBox: '0 0 16 16', width: 12, height: 12, 'aria-hidden': 'true', children: jsx('path', { d: 'M3.5 3.5 12.5 12.5M12.5 3.5 3.5 12.5', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }) })
          })
        ]
      })
    ]
  })
}

function PageSkeleton() {
  return jsxs('div', {
    className: 'flex flex-col gap-6',
    style: { padding: '24px clamp(16px, 4vw, 32px)' },
    'aria-busy': 'true',
    'aria-label': 'Loading Cadence',
    children: [
      jsx(Skeleton, { className: 'h-10' }),
      jsx(Skeleton, { className: 'h-20' }),
      jsx(Skeleton, { className: 'h-40' }),
      jsx(Skeleton, { className: 'h-40' })
    ]
  })
}

function DayDetail({ day, query, onClose }) {
  const sessions = query.data?.sessions || []
  const tokens = sessions.reduce((sum, session) => sum + (Number(session.tokens) || 0), 0)
  const shown = sessions.slice(0, 12)
  return jsxs('section', {
    className: 'rounded-xl border border-(--ui-stroke-tertiary)',
    style: { padding: 16 },
    'aria-label': `Chats on ${longDay(day)}`,
    children: [
      jsxs('div', {
        className: 'mb-3 flex items-center justify-between gap-3',
        children: [
          jsxs('div', {
            className: 'min-w-0',
            children: [
              jsx('h2', { className: 'text-[0.82rem] font-medium text-foreground', children: longDay(day) }),
              query.isLoading ? null : jsx('div', {
                className: 'text-[0.72rem] text-(--ui-text-tertiary)',
                children: sessions.length ? `${plural(sessions.length, 'chat', 'chats')} · ${compact(tokens)} estimated tokens` : 'No chats on this day.'
              })
            ]
          }),
          jsx(Button, { size: 'xs', variant: 'text', onClick: onClose, children: 'Close' })
        ]
      }),
      query.isLoading ? jsx(Skeleton, { className: 'h-16' }) : query.error ? jsx('div', {
        className: 'text-[0.72rem] text-(--ui-text-tertiary)',
        children: query.error.message
      }) : shown.length ? jsx('ul', {
        children: shown.map(session => jsxs('li', {
          className: 'grid items-center gap-3 border-t border-(--ui-stroke-tertiary) text-[0.72rem]',
          style: { gridTemplateColumns: 'minmax(0, 1fr) auto', padding: '7px 0' },
          children: [
            jsxs('span', {
              className: 'min-w-0',
              children: [
                jsx('span', { className: 'block truncate text-foreground', title: session.title, children: session.title }),
                jsx('span', {
                  className: 'block truncate text-[0.62rem] text-(--ui-text-tertiary)',
                  children: [clockTime(session.started_at), session.model, session.source, session.profile].filter(Boolean).join(' · ')
                })
              ]
            }),
            jsx('span', { className: 'shrink-0 text-(--ui-text-tertiary)', children: compact(session.tokens) })
          ]
        }, session.id))
      }) : null,
      sessions.length > shown.length ? jsx('div', {
        className: 'mt-2 text-[0.62rem] text-(--ui-text-tertiary)',
        children: `and ${plural(sessions.length - shown.length, 'more chat', 'more chats')}`
      }) : null
    ]
  })
}

function ActivityPage() {
  const [range, setRange] = useState('all')
  const [mode, setMode] = useState('daily')
  const [selected, setSelected] = useState(null)
  const [modelView, setModelView] = useState(() => storedView('hermes.activity.models'))
  const [placeView, setPlaceView] = useState(() => storedView('hermes.activity.places'))
  const [agentView, setAgentView] = useState(() => storedView('hermes.cadence.agents'))
  const [scope, setScope, epoch] = useDeviceScope(storedScope())
  const report = useQuery({
    queryKey: ['cadence', 'summary', scope, epoch],
    queryFn: () => activity(['summary', ...scopeArgs(scope)]),
    staleTime: 180000
  })
  const detail = useQuery({
    queryKey: ['activity-board', 'day', selected, scope],
    queryFn: () => activity(['day', selected, ...scopeArgs(scope)]),
    enabled: Boolean(selected)
  })
  if (report.isLoading) return jsx(PageSkeleton, {})
  if (report.error) {
    return jsxs('div', {
      className: 'flex max-w-xl flex-col gap-2 p-6 text-[0.8rem]',
      children: [
        jsx('div', { className: 'text-foreground', children: 'Activity could not load' }),
        jsx('div', { className: 'text-(--ui-text-tertiary)', children: report.error.message }),
        jsxs('div', {
          className: 'flex flex-wrap items-center gap-3',
          children: [
            jsx(Button, { size: 'xs', variant: 'text', onClick: () => void report.refetch(), children: 'Retry' }),
            jsx('div', {
              className: 'flex gap-3 text-[0.72rem]',
              children: SCOPES.map(([id, label]) => jsx('button', {
                type: 'button',
                className: id === (scope || 'all') ? 'text-foreground' : 'text-(--ui-text-tertiary)',
                onClick: () => { saveView(SCOPE_KEY, id); setScope(id) },
                children: label
              }, id))
            })
          ]
        }),
        scope !== 'profile' ? jsx(Button, {
          size: 'xs',
          variant: 'text',
          onClick: () => { saveView(SCOPE_KEY, 'profile'); setScope('profile') },
          children: 'Show this profile only'
        }) : null
      ]
    })
  }
  const data = report.data
  const streaks = data.streaks
  const totals = data.totals
  const span = data.spans?.[range] || data.totals
  const longest = data.longest_stretch
  const weeks = data.weeks
  const rangeStart = range === 'all' ? null : localDay(Number(range) - 1)
  const weekNote = weekLine(weeks)
  const rhythm = span.rhythm
  return jsx('div', {
    className: 'h-full w-full overflow-y-auto',
    children: jsxs('div', {
      className: 'flex flex-col gap-6',
      style: { padding: '24px clamp(16px, 4vw, 32px)' },
      children: [
        jsxs('div', {
          className: 'flex items-end justify-between gap-4',
          style: { flexWrap: 'wrap' },
          children: [
            jsxs('div', {
              children: [
                jsx('h1', { className: 'text-[1.05rem] font-medium text-foreground', children: 'Cadence' }),
                jsx('p', {
                  className: 'text-[0.72rem] text-(--ui-text-tertiary)',
                  children: data.scope === 'all'
                    ? `Days you used Hermes across ${(data.included_profiles || []).length} profiles. A continued chat counts on the day it continued.`
                    : 'Days you used Hermes. A continued chat counts on the day it continued.'
                })
              ]
            }),
            jsxs('div', {
              className: 'flex items-center',
              style: { gap: 10, flexWrap: 'wrap' },
              children: [
                jsx(Toggles, {
                  label: 'Profiles',
                  options: SCOPES,
                  value: data.scope || 'profile',
                  onChange: id => { saveView(SCOPE_KEY, id); setScope(id); setSelected(null) }
                }),
                jsx(Divider, {}),
                jsx(Toggles, { label: 'Time range', options: [['30', '30 days'], ['90', '90 days'], ['all', 'All time']], value: range, onChange: setRange }),
                jsx(Divider, {}),
                jsx(Button, { size: 'xs', variant: 'text', onClick: () => void report.refetch(), children: 'Refresh' }),
                jsx(Button, { size: 'xs', variant: 'text', onClick: () => host.navigate(WRAPPED_ROUTE), children: 'Hermes Wrapped' })
              ]
            })
          ]
        }),
        jsx(WrappedBanner, {}),
        jsxs('div', {
          className: 'overflow-hidden rounded-xl border border-(--ui-stroke-tertiary)',
          style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(180px, 100%), 1fr))' },
          children: [
            jsx(Stat, { label: range === 'all' ? 'Lifetime tokens' : `${range} day tokens`, value: compact(span.tokens), hint: 'includes cache' }),
            jsx(Stat, { label: 'Peak day', value: compact(span.peak_tokens), hint: span.peak_day || 'estimated', rule: true }),
            jsx(Stat, { label: 'Longest stretch', value: longest ? longest.label : '—', hint: longest ? longest.day : 'no timed run yet', rule: true }),
            jsx(Stat, { label: 'Longest streak', value: `${streaks.longest}d`, hint: `${streaks.active_days} active days`, rule: true }),
            jsx(Stat, { label: 'Current streak', value: `${streaks.current}d`, hint: streaks.current ? 'through today or yesterday' : 'no recent day', rule: true })
          ]
        }),
        jsxs('section', {
          children: [
            jsxs('div', {
              className: 'mb-3 flex items-center justify-between gap-3',
              children: [
                jsx('h2', { className: 'text-[0.82rem] font-medium text-foreground', children: 'Token activity' }),
                jsx(Toggles, { label: 'Heatmap view', options: [['daily', 'Daily'], ['weekly', 'Weekly'], ['cumulative', 'Cumulative']], value: mode, onChange: setMode })
              ]
            }),
            jsx(Heatmap, { cells: data.cells, mode, rangeStart, selected, onSelect: day => setSelected(day === selected ? null : day) }),
            jsx('div', {
              className: 'mt-3 text-[0.72rem] text-(--ui-text-tertiary)',
              children: [
                weekNote,
                rhythm ? ` Busiest on ${rhythm.weekday} around ${rhythm.hour}.` : ''
              ].join('')
            }),
            jsx('div', {
              className: 'mt-2 text-[0.62rem] text-(--ui-text-tertiary)',
              children: 'Estimated across the days a chat was active. Not a provider invoice. Click a day for its chats.'
            })
          ]
        }),
        selected ? jsx(DayDetail, { day: selected, query: detail, onClose: () => setSelected(null) }) : null,
        jsxs('div', {
          style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(340px, 100%), 1fr))', gap: 16 },
          children: [
            jsx(Breakdown, {
              title: 'Models',
              rows: modelRows(span.models || data.models),
              empty: 'No model usage yet.',
              view: modelView,
              onView: next => { setModelView(next); saveView('hermes.activity.models', next) },
              nameLabel: 'Model'
            }),
            jsx(Breakdown, {
              title: 'Where you used Hermes',
              rows: sourceRows(span.sources || data.sources),
              empty: 'No sessions yet.',
              view: placeView,
              onView: next => { setPlaceView(next); saveView('hermes.activity.places', next) },
              nameLabel: 'Place'
            }),
            data.scope === 'all' ? jsx(Breakdown, {
              title: 'Agents',
              rows: profileRows((data.spans ? span.profiles : data.profiles) || []),
              empty: 'No agent sessions yet.',
              view: agentView,
              onView: next => { setAgentView(next); saveView('hermes.cadence.agents', next) },
              nameLabel: 'Profile'
            }) : null
          ]
        })
      ]
    })
  })
}

function StatusChip() {
  const [scope, , epoch] = useDeviceScope(storedScope())
  const report = useQuery({
    queryKey: ['cadence', 'summary', scope, epoch],
    queryFn: () => activity(['summary', ...scopeArgs(scope)]),
    staleTime: 180000
  })
  const current = report.data?.streaks?.current
  return jsx('button', {
    type: 'button',
    className: 'inline-flex h-full items-center px-1.5 text-[0.6875rem] text-(--ui-text-tertiary) hover:text-foreground',
    onClick: () => host.navigate(ROUTE),
    children: current == null ? 'Cadence' : `${current} day streak`
  })
}

const WRAPPED_ROUTE = '/hermes-wrapped'
const WRAPPED_KEYS = {
  colorway: 'hermes.cadence.wrapped.colorway',
  handle: 'hermes.cadence.wrapped.handle',
  agent: 'hermes.cadence.wrapped.agent',
  layout: 'hermes.cadence.wrapped.layout',
  size: 'hermes.cadence.wrapped.size',
  texture: 'hermes.cadence.wrapped.texture',
  sound: 'hermes.cadence.wrapped.sound'
}
const SLIDE_MS = 6500
const DISPLAY_FAMILY = 'Hermes Wrapped Display'
const DISPLAY_FONT = `'${DISPLAY_FAMILY}', 'Oswald', 'Collapse', 'Bebas Neue', 'Arial Narrow', 'Helvetica Neue', sans-serif`
const DISPLAY_WOFF2 = 'd09GMgABAAAAABxcABAAAAAAO5gAABv+AAQaXgAAAAAAAAAAAAAAAAAAAAAAAAAAGmYboCwcegZgP1NUQVQqAIFwEQgKwFCxDAE2AiQDg0QLgWQABCAFiFwHIAwHG9oxRQdixjgAmE3uFEW5YIzP/j8mN8bQGlDvPxCEaJqJQBRDe9plVFIwNGFmCoM7+D6GTulxegyhw1spv1VCGRec9kJftzeI/KPwM2GUkoZ2fbFQ2tVMzUwcBjGdeITGPsmFeLL7qteDTy97j3ZkRmYIMb5IxAzx2+oHccXESLIe0UpJhYANNqWIYAPKmhsZtyv2xdZV6UW5Pz2vopblMhTqfiry3pznP+5Dz73vTQSyUywi63gm3G33Yr3GBSxqtX9gznUItYw66sz1poiw228BQQlo+P4P2Ld7OVfC+XPq54V8S4BJSngF2pa3nP/vhTCAOZnJxb31l1QpgH+/XL7uSldm9lluSWcxCkGZECDp7p9cCyClSVSiKbUMD3IA+on/337tPrbNHNqKWEQ8qX3ZBQ+RSqIEVftypbNK1fYS+feJXLs+itYfRIfRf5B8Rkkyaulebo11IB/J2iPbBzrtgb0Pto9ln+l8zxQRZEBaHwBEHxFlhEH02WcffxBlgA9xGohVnNWEyPL7m2S+P+xYuY6VrpBKEJEgInbMRTeBiUvFk4B/+/cBIMAPCgEoBlEETDFSMNUopAiypBHxqKiktI4VIEySClLYvCR+pOlHkKfV6fvjYDjaIkRSHp4cjQD54218ACCZgPeeVb5/jA6AdMA5TMqvePcvX0E7kCa+jS3hHE8y2JAjSGCnEXTgm7M353M9dzuss/t/9ASm1MhGbdK/nRbTZ7qtqkWAQQc6eibO7Fkwy2bNbJ+j83Bez8dV4kDcZnKxS17Oita67bbH9hMwInjkTt6te3Gf25yNUFR9vwOBFIsQyRgqHy+UZsnpiRoYqBmZqpvbaNs5Grq7m3p6m/nwYenLl5V//9ZoOmBY1Tz5/OH7B4rT540gXoS0TxBnA9MHmmfeHRI9cJ6bVK2i6333q17XvVOfI98zP1i/WIgTCbygAvhF851VtLtl/8zzkVfH+yfCibygm/2qojhLVNoM4Img0XzEbvxTmv9rp2ekkYK8Fl6DJUtYT+ZJ3UlHd3Mr/CtaERMQh0RwKlFoK1IJM8s9lYbqeeVaS/2kYUZyqTXS5tw7M9283Wd78h86jvSMgzdnFKLZaCljLNUrsBaKwyuxBCroljkTRljRtRhAHBJWci/FBRcAF8AVKplVwHOp7nNvtrUGOk29M/UlDGAIo2uPo3tHWIRMTmWlnWd9YE5LL19by6mRaDtnzhMGf2AP0FzTEXR6XO3VJSfeXgVEplfcbILeg9pHq0fx5OzKcFjzgsazq+4Iwb61y9lXYfwMxfuMCaxM9JGblOnnRaMYQRwSUILKZIoFWSE2d50JBv/lfYtPYWqwOu4HDnXwlU7fPPBJw1tagOZH0YRgOni1tlmcgM/957wCngj3/GgekIcEwFhvTPQ82RH9KUYQhwSUoLJxgQgW2TOaabkpH4lmOHVJcxNE/jkbQfuAWEna69EIKJ40FERBWWQB6mTAs7ATBqxWmenDevB7AswrTeCZHaVkJqQkkuHjn7r/LxajsdLj00GWHyVgIqVAQZTC5OkuBfKf2tmy/Ncln3do6+2xpVQ1N/CigLjIZ2CO5y9f2t2LS+gRgdXkVxfNqFzLHBPj4a3b6qeQ5MFjzfdxVlsA7jepN3Of/08j1Irx+CisuNdsCrmWuznaFBkcAXllh1pkBYmAJKLcSY5UPxIrYr2DAsl50/jy4H1Xld72IKdOgC7dE9eRjvpxVHFUG02uBEPwrp65E5P9OJYySS/gvVfLvpS7dHps715YWQEuOdYoX9jI1v/gSRmdecPi3zjyrqpps78wEiYvIPAGVCuQhPXExbRSe2Mvgc2mlJqvreUk34IdXTSHkZNk4eE2laIdNxjVyUlg++2DJ0quVeFKPsHQKO8HY0u82PiuAW+pCdr8/l6fjJjc+HwW6eWeutL538jLo51CrLU380x80kUCX4DSMdfydBmm1CTQONMrSgiIpucuHGlUbM39HiRNAaJCckaefWMwAIwyljg776KNkHdobsUpeErcnlwA9u9JKILdChqH2N+jW6jU3fKsxWAD3gNxJP9kIwPOVPajF1H5ZmECseeLae8E0/vBJlykynmoUajuKzhvbUiEsICSjKWyiVwugy/NlNMS09FT/gUGo6/+zlHDh18dCPKLkqIBMmkyACaSIjIAOAA6FAYaMAWUTBhiiSGIOBEHgDUbh4MgeS6Vh8ELAQVJHDC4GBe0MJCbcBh9KE9h0xBcr7nhPkCg4YtghYYB9Fav2AggRLQRVdoegClGpkRQOG4YvXYfUHMJS566KIQJh9E6Bfif4PLN/vE15AeTywWvdnNoFr84LDKmCnAFqGQrP0O5FJIbXxGKwy8ORhRIrUudZkH9bg+A1vDc8ooobcoVZ8NwRCNvIg6eRF8XM5f+a7BuM6arNupuSgFocII+QRQGUxM/P/fEXyMTB+REnfbYBIOkwclmqrscHwxRKihPTqtV0LhpD7jBKx3XGZ2rC+lizgxoAgo6bbpNdIfHdFrnWD445wlOBa9xljvVHy4f7n8WlYcZYDRAHYBmAD2Ub2JTdn61ug3oEtCkWY0QiwZmdaxseoVFOHRqU69dP7chGFg4eAQtglr1gZEDISDGAMBjYC08f+H/A2oAVMg9GPelyFKncrdAfOoQNqvTwFil/aAIKXWZQWEMT9bv5l6aDgogvbKgx1rxERy2BbEg3e7eBqEsEUViZMEwZDFmaEKNc1hZ4oWcbGt5U42JflWzeJsQnUgkbxvGE1PzjYpvR6SZQoO0QhIvdq7GJyLOZXQ2oSkZjYhkifNQDPo1NXIKJp5XLHKcLPe9qHVRJl1JWoFlPZYoKaRl20PZEQ7Eiw0Y0KK8u1TE10fW4X23nR+FeZSRUnDGhO2UclqDk72SPxrp9NXf3i5IODFrLGsTUJFeFZY5TYx3w4qwJijkgklIR4kl42xDQlgpp01VAjOEocQ/OeVpChqNaJmFdv41KakvWqOSg+NRA/qRDDfdKxCOMAo4kMX5QSzVEVulQRkpUCUZ5Vqq3ponKLJflHbfw7zwd5e/+ADIvn/SvEF91SSiDgM3eemfYSDsh4dAXix1L/3VNJfSp0RqPjn/4tDHJTDCGstWvM8XzwZk8VrYkFQMkrUqHxZt3u0V+SEWlrA/if8VB0Psy9AjDHBdKBLeQp9iCrwkImUe5PJFFesW51IihhobGjE6vSui2jE/aWKPBPPETS7qsIXeZMo12j35EIe0UJ9DYvnmLNLLzqVijpNOxBLLkjHjrixqV8ZQ4n0LGgHFYjo6nj7EEGwL3/oeQySTP2xyUS2Ge4FkVbeKr3IJ0X3BIi/q1/2tYHXXHgG0MLrROIQkoiFVCS70B2/gfkfKIG0Ecfd1HSkZYSl5mj8WVkGmXw6JEFPrVyltpIPYIN6yhD1OINKji/KtjW2hCGUn3AMr1btQohPhdgpqVIscVDsJ013YTAka6nvAj1M72JEMt0/UBKrEHD27rjeyCI8xsx84SeIqk5T1g4IAeBWBMc1FR0CBY1BGEKkMt0oBp8f28IeNgSBQhQEAVN30+xmFTbijZ9HpYql7WvMYm1JTUkJY7MRE+8iRvRpinV/8sd4FmGkJGQ4wEP3FqgV3psemy14IFw+ebUAl/OHFF2kbnt/iwInAqsvpNiXB3vpCfZHddQ5UFvp1CQCyF1n3yqvopio2cPXGeww6Ku+yRup7IG9mEzBOmuVMS3gVutcO90sRjjOXWAN8a32+egR6+ZY5wla9Nau+I3VnG+l+mW7hDTh8H/db0TmgzYBErUTOeFL4JWEDjAigLNjcNKWhPIOMy3/hzd4h75uVEXbMrMWadReZLBygQEKb0DClIfKrkWVXR1UwppaTBUNi7x8jzyPWORi/swhDEsOypoAeH3PfkN0Jz38dkwaMGMrFjcS26mNx/zqy9pH+fz+EMCbRxXp3Fv9YBJc/ljpoBpHfbBOB52iZxLhi+iNEmz8m68QPtqyH63qBFFo1S80hMWdxBrm5be0kRC5qG8v6a198dYKhyQqwpFvEvN0l+M9XD3gyIm4SCCaf2NZr6aUaPnAqLma1+a4f0XnYzlk2LwnSoVu1wrZY6eolUHjcLI6wbw5x0LGh2JiBZGJlzDSuop1FuYOVEd/qJRwXgxgfvWNcRch4YCd0p0WO1hT6RSIfpxJL9MZLzylKLvFtLM/wVbziL6NyDbmot0nsvQoCEWspVSk4TlAakGO0wmiWkujQOX7jsAfQ0tyxkBiXyFkV0qbRg3CH8EQ02WA0rEt48kpnebm6PnIKPhSRwPTDNH3SFEB/h5qSFst73aPHswAxShfGzjAfk9kRcSKt91OLnO3sm+Lsp+sBUd1Kyzdvp0ZFVNQdPCMc2GAewh2I5eLKvvKSSumQrBeSzm57HO7LFengt9iicVzlNvK68egskxl0PvAEE/eYmMtYVEodF2AR6hCW+3ZgQ8uwsXsar9DaKq8RF9vKh7dyso9Etue87K/ZpaMJq07aAsow2xxhfyhx0QqAlF1EzUDnQPTqe1/8zu3sYJc83CU/UsYJaC0jBs2hlxOYZXaxG1ICFfR/SXuuhcOsNwqxeov5o2+JdQoNsfW1VozSNElXvqTgSV9l0EYprLPfkImRZ8gEQMlqj+jZm+upjezNEV17a5eCFTaZr9WV2Sdx2Lv7UFOYg8to7GRHmeua2cTs61IDFXQ7MiLhD7XS2/jRuDSMmcCyKo5Q/dQ7xUwMUEF94w+9cGjy0PenxoAK8ozduXZq6lQPQKLRZ2JON+S52VMRY3trt5Idtkiu6dG9+7G4y/2oBOaeNQz2rScwXlv489nRDP13b6KBblmnrbegW4HpAKiEbkHg6SmMq/YoeujWZj2xuY5dBVTQLfueqmun+i8+cn88yDdf7eDGw2NADj6Anmze8G48tLhsQaI70MOd+Cy86/im53btPgmNzSVnASWrLazhJhq4jdyRsLqtPaKeWc6Ov62JiKZtGnthonR32fgFLPrCeNnu0t4DQAXl2TrKuT12T2UgTNNbm19WkUqv0QiHMVQleP1yy5trNYL0Tfy2KS9q4xk6bz98/8abCyLPxB6I/Iv1Tn2Com93iXKdi9GBPQ81R8S9/xPRz6dQJS1iBSjIcgSl4qGUlrMl8NwvSrCbikV843aTakMdsIXG+sK6ajbTjKyGnyuAd7WXosLF3EWeXuGwDjfKxe0eKdg1N75rYdfYHKBldfSoWHEX/0YVavgaFneHH1V1k++C4iEVWMygQOfctFraTIYBAlNpFOgs/xXVRkLzf8H66bRC6KLxU+2nAPHk1qmRpebXLa+fOjR7aedi4Dv3d0Cwn3t7yfGP0ZlB3rYDXN8zxsfG+oPP218aA+cyOA/htORyyGYSNpAPKXLdbyKRXzRmy89sSg11BYLNbp8TSaVZcMfpI0UnQln9mYi3zJeVZVOrJbhhUJdB/PJ5ThJKFrymRRFIn739FuW3cmzNZKInL3+yAJk/npubE1nome8BX2domrl8V+W6mu9q5mjUbhrXoay8pC/dm5Gd/eck+lsGuyDn983FzktmBa/aTQfXMrSmluZvynG1j3GIZ+PZSSjJXbrICqWH7u8/2ZRZIkFnFkzmgW/EeS0cvnt7rRy1tpENuTTxTwdLLmDEZxVaKK48LWsONm/rq1eULrFysrMuYoB1vWKggi0usutZ5kJd/ZifnFEgKePZBmzr4JvndD6UgYG/B/bF54vke5ElxQqBFoV857ebR/JfdjEpd3KOPLKekz31wd58W7qxRiMT2PvoNduN7Xxes0bHb2nnGrRN+zythtM874fOh8zcU4HFle/NROagz1TgsPZTgb7xIubL1Tq687hvB5BAM5h/TDlMyvuTjGdm7il+uTDz4c+eBhJ9Up9MDs8OA9OtkmelI0PvpyHlswWWmTZjlXvTjuaHb5cYurQy8up9+7/c13jdVVD+JlBAMxAQ66/w/jaiqBTySnEVnk7Oe5yzcuV6WWp+5uuvpcBTVi7vSUX5WS++9nzUcyUV/xgL06lym5Zfe4NveXUrS9CgeVPzYgupDx4hCF1UvXl5AyXflwzkdTSN32o6D4geA0noBR0Kj/sQLMKXz38OYfPyD4LfREAKZ7diAZTHvn74Ml5nxPN3HencbkYS/AuT0XN/5HRTVqkRnVlwkAik+qTvRpyZfl03Mzufi/1Lvhl8mOHoMhAcA4Kf70IX8pGltKePb0is5XyBpY7Bt3qdheYIv971WmEeKbfwTs+Onf/4NJHQXEsBn2zSmWhoq0Qh65Vdn7te31sPoZ4pyanfunVlBJzNoKRM0Z9J3iz+uDBr/Nm1Gf2M9EsjCUzHdBf5Q+yhi6M6EGnU7WVZOJZReo2gZtqlOyg0VhhB1qEqnjpbub98/9Qwdjt13nRZfhnoF4YJe0yF+dcP7/n4nNVZ7jy/s+alCn0tWgwo4cv+E4nKziuhZALoN2R9MuIJhq6Cq/qzv0PkwSeFrptW6ltg6W8eQj+zEdxIboQ2JpPDJ4cBrZAB9WT8kZ988Fh+Or1oewmkHlCvJ9e3UG4y19jCJmVp7+8gAtOrZgn61FR5ZPKg9npavgEnzNFfXe9bH0kOnxkG+v/IorJPzXZinQxhxlvw/1VmcZY6qv4PKEDa/AphyDRo4UX8SofDp+RFLINGYY9fYTlZVm3NDeUrtCiUVpEfym2uBrt2zT3y5Uv3Tc7FXxs/twMCrNEVVm3/EQrlRhnmrasE5gzbyh3q1Nb1DwwFhfgGUfWLJ978agdInXT5NMyoHbcAK0pnHjtdWhraQlUhBbCizBgCmSaVV/K3kUkWTmZx1oLQJukKiE3mTqHUZ7XIvfsfeglVpaiChv1aUHD/b9P+9+vqT/uk/f5i4Xgd+FtpaVUThu1XeecWtx5tSq2SMg/NYlA/BI8i/zd+8Ef3/KX49xtdFFCiSZfbx61uYoPCrJqAkZtw0mqoE15za3ULn9ZmTE2DXxJ+TS7tRZg01nvded85KkkRvYux1WupHy+t7uMybbXo7Ja/y3dijhwEumvLb23ZGrt2P4BP1Pu1rGhVzqKPOvEx3w3TAwPP3yE2mdslXB/MAAxc908TVN+DeJgNivq19eOYhLsUGY5j0PEeYmnTblQiv3WOyTqCQl1jMufHQSq06dNuhCPgF4XIN25LM6utT5tg3zp1pEFRExr3G+pq/RpOtJpn+n41PVQ0Et6JnW4vLfH0cRlVtYB3vtsfYDhw8vTTbPf5C7uATVMH9BfOiqlnOl/bB23x5L1X2Y3nzu2yaWpb0OegC7x7gToSQqbQX8954L3Na5lRtIRvnz1/Fmxd37ZqdrF8EtoVdOkjqLwe53FS4iCqORL4b8/FKkavwztlnVm/cPkCoLJnb/TVI9w6pri2UiOun8/m8mpZ89Qqcd2+XbC04pFZghEmxeeTZsfHh+P2Syn+Xqa1yycThoEFn12R0qXPidXAQt6yNyKoN6pzIbxYmhIyZj+kp3S1ErN7CNnVOIszXBPhWg3YuTug5twTEKDW1HxIAoTvwqnh8rTBrweFN96Bhf6hfsC7oQNNEkkHahJxzNmAOIWalrQ1ifRRrLgwkHbE40UcKvLwMYB8I4rhF5ZTvB5muwUBMi6qbxJK2lFTiFMNziQ2H5eko0kC3E/WtJesZNcpa61puhnCKGEmTW+pVV1CK08HX9OP/uXnDnqri9SpVJICrjZ6+8+/oAH1yc4I7fQ2FzkwErnT1UrvCPdz6VXVWtL05+mstcq3GYge/OBPzWRwQgOKH9RMBCc1f34ArhifjoC5hG7TTV8dw3QEiHJu1voZ5iNH8Yh0uIvvAmV/cg9oOQMvXcM5/anbJeWAV6aG57XhSea1rIHMbtvi5OYlXSR8WtMWo5xPb1MTA6rGdrEG4xna9xD1+1iNhO7DYNDd0vZGhRL1+rvyO7ZD5swKXVKy0IiyqRBVJZt1TYO8eve0zBUQbEPYEObMUajdoRkmOVCmdBvy+fzAZKKg3FU7Poj/AuFCMC3o+gz02uvg4yyZmydwq5zaWKGYZi2xUkTMmmq+XOKEOE6xjONSG//tuXHkxTRDxoAS2YK2kS/qSAnffxGoD2v/c8RKYfaVmFcD99cXakno3z7JOvC/M9ll6EcKi4/hWKXVQHPr7d1vg0/6O7tTu8fhW86WwP9pqAm8j4lZ9Xo6rkri7ettS/OKPcdNPLIx2wHOF8CDDh9qrFiQ+YJBgZeZSC6ZlN1UV76rCyz968pR79GLfRePeY9dAVvfr7LGullRW5VMH47ZrNF4NGbVmVGgvu1VeZWPwY6AdPXQSs2K85D04jToXQU2sEvIaT+9wOzAfnmwMCuBEBueCa8VY7+YLEC2fb9vYcvXAPf64eptR6r3m1bNq8CRewJqzd0BPdoRckX6qAMNneFwo3+A2esKh0LoSCMNJV9nMT+QY2gN44JnQ42v6+rbGH3DGmgY+f+PG0i3qZ+fn3oezHknX5hXjaAd7BsEAJdRvgbz5CV1F4TY4v3d/T3V4vMFH+BuAMymADaA4kfd/mktH1Avk1TckgxNJfgipfeU+mV2ZhmdX8xGgHn6ah/+vvsK1fmXbhgvAddec0EAXlT9GvdmYPwxK4BNARD8/jEwzzzC814g8wMd0406tbjiOqgqJmwVVZ7I6SZ8BrN7gCZclemQ0+ocPGI9qWaFc6CKsEpofi9SKJXH+NpGeZEk+5DswnHlHXcOyM2aeH7Xzrri+UUpG4pv3LXy8zM/f+kkw2flOPcf/QUU/Y7+QPoghn5D+jXlU7SFNIvi8ULmp2rmeNtVcR7my3lG5ilcn/yhyJxe8suAbHGZLaY82ySbQvGmUKzZyLmXiybJA+LNoNj+3jACgK9qvqZ0ShiSy9B18gKjXD6Q732K5m21s6BES/Azr/TFxUbE8poWcwAZAuSZOlaUjBJkIt5wEPuN4pzF3uPyrI2QHijLpzz3K1sFRtJokGeSWZGVj1XLw+rnsGqrX957SuRNefO1soBzocpYYGCMNptUAveXq8fRsGebzeuBnXINiDKWA0rQ9YChkg8DpmopCVi6pU3AVikzAbd01kf3kM9f/2WpHwKBFCo+EFRttL0Z2TOxWaife+I27lmisUFDxkSFhfSIIxIRECo31HiD4KHXiEnw69OFqFbUoIigTqqhMzLX6jEoKoaIycFk7SExCnx8IeGuNSKAl2AO6m/QYJUc0ieou6IBYKacL6SZWwaLtaZoCg/yj9wkym+IB/WQsaLYqXYfvzH1gkJGVu5REjxCAmJK+SJBCXFKexW45MLJ2ER6gwzcPWDGhPWWEyWNkG7DB0lWTBsB75Pj7UiMp0vQKBm2kAHRiwUJyXXr0OGATjg2rjaAa+t08esXc0RGnlgMnpgHBhj6NhubGzTgD3qP/JOJHthEDQbnQNt4NBhyl/pm3jmoxSyikR26IIrO8+DGtHGECfWXD7CWO4aB42imV6jxQplLUlFi+I0SD9tiBvQ1tUQAsYOSpk5dZXdQOMbVjOlMBB8KJFqETJwXcB4K6ENg5hhYP3bUZCbmTnEvAleuztlEJanH47R/FwMA'
const WING_RED = '#f20000'
const WING_GREEN = '#79f200'
const BRAND_BLUE = '#0000f2'
const MONO_FONT = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace"
const SANS_FONT = "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif"
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const COLORWAYS = {
  blue: { label: 'Hermes Blue', bg: '#0a12e0', deep: '#050a9e', ink: '#f5eddc', accent: '#f5eddc', chips: ['#f5eddc', '#a9b6ff', '#ffd27a', '#ffffff', '#7a88ff'] },
  teal: { label: 'Hermes Teal', bg: '#062424', deep: '#021111', ink: '#ffe6cb', accent: '#3fd6b8', chips: ['#3fd6b8', '#ffe6cb', '#f3a26b', '#7fd3ff', '#d4f28a'] },
  ember: { label: 'Ember', bg: '#1d0a06', deep: '#0d0402', ink: '#ffdcc0', accent: '#ff5b2e', chips: ['#ff5b2e', '#ffb04a', '#ffdcc0', '#ff3d5e', '#ffd36e'] },
  rose: { label: 'Rosé', bg: '#22121c', deep: '#12090f', ink: '#ffd6e3', accent: '#ff7eab', chips: ['#ff7eab', '#ffd6e3', '#c7a8ff', '#ffb59e', '#9de1ff'] },
  neon: { label: 'Neon', bg: '#0b0c0f', deep: '#000000', ink: '#f4f4f4', accent: '#c8ff3e', chips: ['#c8ff3e', '#ff4fa6', '#b7a6ff', '#ff9a3c', '#4d74ff'] },
  verdant: { label: 'Verdant', bg: '#06140c', deep: '#020904', ink: '#d6ffe1', accent: '#38f27a', chips: ['#38f27a', '#a6ffbf', '#1fb85a', '#d6ffe1', '#7dffa8'] },
  marble: { label: 'Marble', bg: '#efeee9', deep: '#dcdbd3', ink: '#0a12e0', accent: '#0a12e0', light: true, chips: ['#0a12e0', '#ff5b2e', '#14141a', '#6d7bff', '#1fa98c'] },
  nous: { label: 'Nous Blue', bg: '#e8f2fd', deep: '#cfe0f8', ink: '#170d02', accent: '#0053fd', light: true, chips: ['#0053fd', '#170d02', '#ff5f97', '#12a383', '#ff8a2a'] },
  mono: { label: 'Mono', bg: '#0d0d0d', deep: '#000000', ink: '#f2f2f2', accent: '#ffffff', chips: ['#ffffff', '#c4c4c4', '#8f8f8f', '#e6e6e6', '#5f5f5f'] },
  wing: { label: 'Wing', bg: '#0d0d1e', deep: '#05050f', ink: '#eef0ff', accent: '#6f78ff', glow: BRAND_BLUE, chroma: true, chips: ['#6f78ff', WING_GREEN, '#ff5a4f', '#eef0ff', '#a9aeff'] }
}
const COLORWAY_ORDER = Object.keys(COLORWAYS)

const CARD_SIZES = {
  x: { label: 'X', detail: '1600 × 900', w: 1600, h: 900 },
  linkedin: { label: 'LinkedIn', detail: '1200 × 627', w: 1200, h: 627 },
  square: { label: 'Square', detail: '1080 × 1080', w: 1080, h: 1080 },
  post: { label: 'Instagram post', detail: '1080 × 1350', w: 1080, h: 1350 },
  story: { label: 'Story', detail: '1080 × 1920', w: 1080, h: 1920 }
}
const CARD_LAYOUTS = { bento: 'Bento', poster: 'Poster' }

function rgba(hex, alpha) {
  const value = hex.replace('#', '')
  const n = parseInt(value.length === 3 ? value.split('').map(ch => ch + ch).join('') : value, 16)
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`
}

function palette(key) {
  const base = COLORWAYS[key] || COLORWAYS.blue
  return {
    ...base,
    key: COLORWAYS[key] ? key : 'blue',
    soft: rgba(base.ink, 0.66),
    faint: rgba(base.ink, 0.16),
    ghost: rgba(base.ink, 0.07),
    tile: base.light ? rgba(base.ink, 0.06) : rgba(base.ink, 0.065)
  }
}

function readKey(key, fallback) {
  try {
    return localStorage.getItem(key) || fallback
  } catch {
    return fallback
  }
}

function fmt(value) {
  return Math.round(Number(value) || 0).toLocaleString('en-US')
}

function plural(count, one, many) {
  return `${fmt(count)} ${Number(count) === 1 ? one : many || `${one}s`}`
}

function niceDate(iso) {
  if (!iso) return ''
  const [, m, d] = iso.split('-').map(Number)
  return `${MONTH_SHORT[m - 1]} ${d}`
}

function reducedMotion() {
  try {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

function growth(data) {
  const before = data.totals.previous_year_messages
  if (!before || data.year - 1 < FIRST_YEAR) return null
  return Math.round(((data.totals.messages - before) / before) * 100)
}

function sparkStat(data) {
  const ship = data.shipping || {}
  if (ship.pushes) return { label: 'Git pushes', value: ship.pushes, sub: `${plural(ship.prs, 'PR')} opened` }
  if (ship.commits) return { label: 'Commits', value: ship.commits, sub: `${plural(ship.tests, 'test run')}` }
  return { label: 'Tool calls', value: data.tools.calls, sub: `${plural(data.tools.distinct, 'tool')} used` }
}

function caption(data) {
  const parts = [`${fmt(data.totals.messages)} messages`]
  if (data.streak.longest) parts.push(`a ${data.streak.longest} day streak`)
  const spark = sparkStat(data)
  if (spark.value) parts.push(`${fmt(spark.value)} ${spark.label.toLowerCase()}`)
  const across = agentCount(data) > 1 ? ` across ${agentCount(data)} agents` : ''
  return `My ${data.year} with Hermes Agent${across}: ${parts.join(', ')}. I'm ${data.archetype.name}, risen to ${data.ascent.tier}. #HermesWrapped`
}

const WRAPPED_CSS = `
.hw-root{position:relative;display:flex;height:100%;width:100%;align-items:center;justify-content:center;overflow:hidden;-webkit-user-select:none;user-select:none}
.hw-stage{position:relative;overflow:hidden;border-radius:calc(var(--u)*3.2);box-shadow:0 30px 80px rgba(0,0,0,.35);touch-action:manipulation;outline:none}
.hw-root[data-full="1"] .hw-stage{border-radius:0;box-shadow:none}
.hw-slide{position:absolute;inset:0;container-type:inline-size;display:flex;flex-direction:column;padding:calc(var(--u)*7 + 58px) calc(var(--u)*7) calc(var(--u)*8)}
.hw-eyebrow{font-family:${MONO_FONT};font-size:calc(var(--u)*2.5);letter-spacing:.16em;text-transform:uppercase}
.hw-display{font-family:${DISPLAY_FONT};font-weight:700;text-transform:uppercase;line-height:.92;letter-spacing:.01em}
.hw-body{font-family:${SANS_FONT};font-size:calc(var(--u)*3.7);line-height:1.35}
.hw-sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.hw-mono{font-family:${MONO_FONT}}
.hw-rise{animation:hw-rise .9s cubic-bezier(.2,.8,.2,1) both}
.hw-pop{animation:hw-pop .7s cubic-bezier(.2,1.4,.4,1) both}
.hw-grow{transform-origin:left center;animation:hw-grow 1.1s cubic-bezier(.2,.8,.2,1) both}
.hw-rise-up{transform-origin:center bottom;animation:hw-up 1s cubic-bezier(.2,.8,.2,1) both}
.hw-fade{animation:hw-fade 1.2s ease both}
.hw-spin{animation:hw-spin 90s linear infinite;transform-origin:50% 50%}
.hw-bloom{animation:hw-bloom 1.2s cubic-bezier(.2,1.1,.3,1) both}
.hw-sweep{animation:hw-sweep 1.7s cubic-bezier(.65,0,.2,1) both}
.hw-ping{animation:hw-ping 2.4s ease-out 2.2s infinite both}
.hw-pulse{animation:hw-pulse 2.4s ease-in-out infinite}
.hw-read{width:min(320px,100%);height:10px;background:linear-gradient(90deg,var(--ink) calc(var(--read) - 14px),transparent var(--read)),radial-gradient(circle,var(--ink) .9px,transparent 1.3px) 0 0/4px 4px,radial-gradient(circle,var(--track) .9px,transparent 1.3px) 2px 2px/4px 4px;-webkit-mask-image:linear-gradient(90deg,#000 var(--read),rgba(0,0,0,.55) calc(var(--read) + 1px));mask-image:linear-gradient(90deg,#000 var(--read),rgba(0,0,0,.55) calc(var(--read) + 1px))}
.hw-read-wait{background:radial-gradient(circle,var(--ink) .9px,transparent 1.3px) 0 0/4px 4px;-webkit-mask-image:linear-gradient(90deg,transparent,#000 45%,#000 55%,transparent);mask-image:linear-gradient(90deg,transparent,#000 45%,#000 55%,transparent);-webkit-mask-size:40% 100%;mask-size:40% 100%;-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;animation:hw-read-wait 1.6s ease-in-out infinite alternate}
.hw-twinkle{animation:hw-twinkle 3.2s ease-in-out infinite both}
.hw-cell{animation:hw-fade .5s ease both}
.hw-bar{position:relative;height:calc(var(--u)*1.1);border-radius:99px;overflow:hidden}
.hw-progress{position:absolute;inset:0;transform-origin:left center}
.hw-progress[data-run="1"]{animation-name:hw-grow;animation-timing-function:linear;animation-fill-mode:both}
.hw-chip{display:inline-flex;align-items:center;gap:calc(var(--u)*1.2);border-radius:999px;padding:calc(var(--u)*1.1) calc(var(--u)*2.6);font-family:${MONO_FONT};font-size:calc(var(--u)*2.4);letter-spacing:.12em;text-transform:uppercase}
.hw-btn{appearance:none;border:0;background:transparent;color:inherit;cursor:pointer;font:inherit;display:inline-flex;align-items:center;justify-content:center;min-height:36px;min-width:36px;border-radius:999px}
.hw-btn:focus-visible{outline:2px solid currentColor;outline-offset:-2px}
.hw-swatch{transition:filter .18s,outline-color .18s}
.hw-cap{display:block;text-box:trim-both cap alphabetic}
.hw-swatch:hover{filter:brightness(1.15)}
.hw-swatch:focus-visible{outline-offset:-2px}
.hw-spark{offset-rotate:0deg;offset-distance:0%;opacity:0;animation:hw-spark 3.4s cubic-bezier(.45,0,.25,1) infinite}
@keyframes hw-spark{0%{offset-distance:0%;opacity:0}10%{opacity:1}85%{opacity:1}100%{offset-distance:100%;opacity:0}}
.hw-side{opacity:.55;transition:opacity .2s,border-color .2s,transform .2s}
.hw-side:hover,.hw-side:focus-visible{opacity:1;border-color:var(--hw-side-hot)!important;transform:scale(1.06)}
.hw-side:active{transform:scale(.94)}
.hw-pill{appearance:none;cursor:pointer;border-radius:999px;font-family:${MONO_FONT};font-size:11px;letter-spacing:.08em;text-transform:uppercase;padding:0 12px;min-height:32px;display:inline-flex;align-items:center;gap:6px}
.hw-studio input{font:inherit}
.hw-studio input:focus{outline:2px solid var(--hw-thumb-hot,currentColor);outline-offset:-2px}
.hw-quiet{text-decoration:underline;text-decoration-color:transparent;text-underline-offset:3px;transition:text-decoration-color .2s,color .2s}
.hw-quiet:hover{text-decoration-color:currentColor}
.hw-scroll{scrollbar-width:thin;scrollbar-color:var(--hw-thumb,rgba(127,127,127,.35)) transparent;overscroll-behavior:contain;scroll-behavior:smooth}
.hw-scroll::-webkit-scrollbar{width:6px;height:6px}
.hw-scroll::-webkit-scrollbar-track{background:transparent;margin:6px 0}
.hw-scroll::-webkit-scrollbar-thumb{background:var(--hw-thumb,rgba(127,127,127,.35));border-radius:99px;border:1px solid transparent;background-clip:padding-box}
.hw-scroll:hover::-webkit-scrollbar-thumb{background:var(--hw-thumb-hot,var(--hw-thumb));background-clip:padding-box}
.hw-scroll::-webkit-scrollbar-corner{background:transparent}
.hw-draw{stroke-dasharray:1;stroke-dashoffset:1;animation:hw-draw 2.4s cubic-bezier(.6,.05,.3,1) forwards}
.hw-pop.hw-chroma{animation:hw-pop .7s cubic-bezier(.2,1.4,.4,1) both,hw-chroma 1.3s cubic-bezier(.2,.8,.2,1) backwards}
.hw-stage[data-chroma="1"] .hw-display{text-shadow:-.025em 0 rgba(242,0,0,.6),.025em 0 rgba(121,242,0,.6)}
.hw-video{position:absolute;inset:0;z-index:8;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:20px;cursor:auto}
.hw-menu{position:absolute;z-index:6;display:flex;flex-direction:column;min-width:220px;max-height:min(340px,62vh);overflow:auto;padding:6px;border-radius:10px;box-shadow:0 18px 50px rgba(0,0,0,.45)}
.hw-menu button{appearance:none;border:0;background:transparent;color:inherit;text-align:left;cursor:pointer;border-radius:6px;padding:9px 10px;font-family:${MONO_FONT};font-size:12px;letter-spacing:.06em;text-transform:uppercase;display:flex;justify-content:space-between;gap:12px}
.hw-menu button:focus-visible{outline:2px solid currentColor;outline-offset:-2px}
.hw-holo{transition:transform .35s cubic-bezier(.2,.8,.2,1),filter .35s ease}
:root[data-shell='portal'] .hw-root{background:linear-gradient(180deg,rgba(10,10,26,.42),rgba(7,7,26,.74))!important;-webkit-backdrop-filter:blur(14px) saturate(1.1);backdrop-filter:blur(14px) saturate(1.1)}
:root[data-shell='portal'] .hw-stage{border-radius:9px;box-shadow:0 0 0 1px rgba(238,240,255,.08),0 40px 90px rgba(0,0,0,.5)}
:root[data-shell='portal'] .hw-root[data-full="1"] .hw-stage{border-radius:0;box-shadow:none}
:root[data-shell='portal'] .hw-pill,:root[data-shell='portal'] .hw-menu{border-radius:3px}
@keyframes hw-rise{from{opacity:0;transform:translateY(28px)}to{opacity:1;transform:none}}
@keyframes hw-pop{from{opacity:0;transform:scale(.6)}to{opacity:1;transform:none}}
@keyframes hw-grow{from{transform:scaleX(0)}to{transform:scaleX(1)}}
@keyframes hw-up{from{transform:scaleY(0)}to{transform:scaleY(1)}}
@keyframes hw-fade{from{opacity:0}to{opacity:1}}
@keyframes hw-spin{to{transform:rotate(360deg)}}
@keyframes hw-pulse{0%,100%{opacity:.55}50%{opacity:1}}
@keyframes hw-read-wait{from{-webkit-mask-position:0 0;mask-position:0 0}to{-webkit-mask-position:100% 0;mask-position:100% 0}}
.hw-wave{animation:hw-wave 1.6s ease-in-out infinite}
.hw-rail{position:absolute;z-index:6;display:flex;flex-direction:column;align-items:center;gap:2px;padding:6px;border-radius:14px}
.hw-rail-btn{flex-direction:column;gap:5px;width:62px;min-height:54px;padding:6px 0;border-radius:10px;opacity:.7;transition:opacity .2s,background-color .2s,transform .15s}
.hw-rail-btn:hover,.hw-rail-btn:focus-visible,.hw-rail-btn[aria-expanded="true"]{opacity:1;background:var(--hw-rail-hot)}
.hw-rail-btn:active{transform:scale(.94)}
.hw-rail-label{font-family:${MONO_FONT};font-size:8px;line-height:1;letter-spacing:.08em;text-transform:uppercase;max-width:58px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hw-pixel{shape-rendering:crispEdges;display:block}
.hw-wave-2{animation-delay:.25s}
@keyframes hw-wave{0%,100%{opacity:1}50%{opacity:.35}}
@keyframes hw-twinkle{0%,100%{opacity:0;transform:scale(.3) rotate(0deg)}45%{opacity:1;transform:scale(1) rotate(45deg)}70%{opacity:.2;transform:scale(.5) rotate(90deg)}}
@keyframes hw-draw{to{stroke-dashoffset:0}}
@keyframes hw-bloom{from{opacity:0;transform:scale(.35) rotate(-40deg)}to{opacity:1;transform:none}}
@keyframes hw-sweep{from{transform:rotate(0deg)}}
@keyframes hw-ping{0%{opacity:.9;transform:scale(.6)}70%,100%{opacity:0;transform:scale(1.9)}}
@keyframes hw-chroma{from{text-shadow:-.09em 0 rgba(242,0,0,.9),.09em 0 rgba(121,242,0,.9)}to{text-shadow:0 0 rgba(242,0,0,0),0 0 rgba(121,242,0,0)}}
@media (prefers-reduced-motion: reduce){
.hw-wave,.hw-read-wait,.hw-rise,.hw-pop,.hw-grow,.hw-rise-up,.hw-fade,.hw-cell,.hw-pop.hw-chroma{animation:none!important}
.hw-draw{animation:none!important;stroke-dashoffset:0}
.hw-holo{transform:none!important}
.hw-spin,.hw-pulse,.hw-bloom,.hw-sweep,.hw-ping,.hw-twinkle{animation:none!important}
.hw-spark{display:none}
}
`

function delay(ms) {
  return { animationDelay: `${ms}ms` }
}

function u(n) {
  return `calc(var(--u) * ${n})`
}

const DISPLAY_WIDTHS = [[' ,.:;!\'·|', 0.26], ['-()[]IJ', 0.35], ['17EFLTZ+/×', 0.5], ['MW', 0.72], ['%@—', 1.06]]

function displayEm(text) {
  let em = 0
  for (const ch of String(text).toUpperCase()) {
    const hit = DISPLAY_WIDTHS.find(([chars]) => chars.includes(ch))
    em += (hit ? hit[1] : 0.62) + 0.01
  }
  return Math.max(em, 0.62)
}

function fitSize(text, size, room = 100) {
  return `min(${u(size)}, ${(room / (displayEm(text) * 1.04)).toFixed(3)}cqi)`
}

function breakable(text) {
  return String(text).replace(/([-_/.])/g, '$1\u200b')
}

function fitOrWrap(text, size, floor, width) {
  if (width / (displayEm(text) * 1.04) >= floor) return { text, style: { fontSize: fitSize(text, size), whiteSpace: 'nowrap' } }
  return { text: breakable(text), style: { fontSize: u(floor), overflowWrap: 'anywhere' } }
}

function CountUp({ value, duration = 1200, format = fmt }) {
  const target = Number(value) || 0
  const [shown, setShown] = useState(() => (reducedMotion() ? target : 0))
  useEffect(() => {
    if (reducedMotion() || typeof requestAnimationFrame !== 'function') {
      setShown(target)
      return undefined
    }
    let frame = 0
    const started = performance.now()
    const tick = now => {
      const t = Math.min(1, (now - started) / duration)
      setShown(target * (1 - Math.pow(1 - t, 3)))
      if (t < 1) frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [target, duration])
  return format(shown)
}

function textured(c) {
  return Boolean(c.texture) && c.texture !== 'clean'
}

function Rays({ c, x = 50, y = 110, count = 48, opacity = 0.22 }) {
  if (textured(c)) return null
  const lines = []
  for (let i = 0; i < count; i += 1) {
    const angle = (Math.PI * 2 * i) / count
    lines.push(jsx('line', {
      x1: x, y1: y,
      x2: x + Math.cos(angle) * 220, y2: y + Math.sin(angle) * 220,
      stroke: c.ink, strokeWidth: i % 4 === 0 ? 0.35 : 0.14
    }, i))
  }
  return jsx('svg', {
    'aria-hidden': true,
    viewBox: '0 0 100 100',
    preserveAspectRatio: 'xMidYMid slice',
    style: { position: 'absolute', inset: 0, width: '100%', height: '100%', opacity, pointerEvents: 'none' },
    children: jsx('g', { className: 'hw-spin', style: { transformOrigin: `${x}% ${y}%`, transformBox: 'view-box' }, children: lines })
  })
}

function Rings({ c, opacity = 0.2 }) {
  if (textured(c)) return null
  return jsx('svg', {
    'aria-hidden': true,
    viewBox: '0 0 100 100',
    preserveAspectRatio: 'xMidYMid slice',
    style: { position: 'absolute', inset: 0, width: '100%', height: '100%', opacity, pointerEvents: 'none' },
    children: [18, 30, 42, 54, 66, 78].map((r, i) => jsx('circle', {
      cx: 50, cy: 52, r, fill: 'none', stroke: c.ink, strokeWidth: 0.18, strokeDasharray: i % 2 ? '0.6 1.4' : undefined
    }, r))
  })
}

function Watermark({ c, text = 'HERMES', top = '62%' }) {
  if (textured(c)) return null
  return jsx('div', {
    'aria-hidden': true,
    className: 'hw-display hw-fade',
    style: {
      position: 'absolute', left: '-4%', right: '-4%', top, textAlign: 'center',
      fontSize: u(27), color: 'transparent', WebkitTextStroke: `1px ${c.faint}`, whiteSpace: 'nowrap', pointerEvents: 'none'
    },
    children: text
  })
}

function Grain({ c }) {
  return jsx('div', {
    'aria-hidden': true,
    style: {
      position: 'absolute', inset: 0, pointerEvents: 'none', opacity: c.light ? 0.5 : 0.35,
      backgroundImage: `radial-gradient(${rgba(c.ink, 0.12)} 0.6px, transparent 0.7px)`,
      backgroundSize: `${u(1.6)} ${u(1.6)}`
    }
  })
}

const DITHER_MODES = { flow: 0, rays: 1, rings: 2, waves: 3, orbit: 4, ridge: 5, rain: 6, bloom: 7, orb: 8 }
const DITHER_RIPPLES = 4
const TEXTURES = ['dither', 'ascii', 'clean']
const TEXTURE_LABEL = { dither: 'Dither', ascii: 'ASCII', clean: 'Clean' }
const SLIDE_FIELD = {
  intro: ['orb', 1], messages: ['rings', 0.85], calendar: ['waves', 0.6], rhythm: ['waves', 0.7], streak: ['rain', 0.75],
  models: ['flow', 0.55], tools: ['rain', 0.6], shipping: ['ridge', 0.6], agentic: ['orbit', 0.6], mood: ['bloom', 0.7],
  words: ['flow', 0.5], projects: ['flow', 0.55], moments: ['waves', 0.6], pantheon: ['orbit', 0.5], sigil: ['rings', 0.45],
  archetype: ['bloom', 0.95], ascent: ['ridge', 0.85], share: ['flow', 0.45]
}

const DITHER_VERTEX = `
attribute vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`

const DITHER_FRAGMENT = `
precision mediump float;
uniform vec2 uRes;
uniform float uTime;
uniform float uMode;
uniform float uAmount;
uniform float uRaw;
uniform vec3 uPointer;
uniform vec4 uRipples[${DITHER_RIPPLES}];
uniform vec3 uC0;
uniform vec3 uC1;
uniform vec3 uC2;
uniform vec3 uC3;

float bayer2(vec2 a) { a = floor(a); return fract(dot(a, vec2(0.5, a.y * 0.75))); }
float bayer4(vec2 a) { return bayer2(0.5 * a) * 0.25 + bayer2(a); }
float bayer8(vec2 a) { return bayer4(0.5 * a) * 0.25 + bayer2(a); }

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 s = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), s.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), s.x), s.y);
}
float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 5; i++) { v += a * noise(p); p = p * 2.03 + vec2(1.7, 9.2); a *= 0.5; }
  return v;
}

float field(vec2 uv, float t) {
  float aspect = uRes.x / uRes.y;
  vec2 p = vec2(uv.x * aspect, uv.y);
  float v = 0.0;
  if (uMode < 0.5) {
    vec2 w = vec2(fbm(p * 2.2 + t * 0.05), fbm(p * 2.2 - t * 0.04 + 4.0));
    v = fbm(p * 2.6 + w * 1.6 + t * 0.03);
    v = smoothstep(0.34, 0.86, v) * (0.45 + 0.55 * uv.y);
  } else if (uMode < 1.5) {
    vec2 d = p - vec2(0.5 * aspect, 1.12);
    float ang = atan(d.x, -d.y);
    float r = length(d);
    float beams = pow(0.5 + 0.5 * cos(ang * 22.0 + t * 0.12 + fbm(vec2(ang * 3.0, t * 0.1)) * 2.0), 5.0);
    v = beams * smoothstep(1.45, 0.1, r) * 0.85 + 0.5 * smoothstep(0.7, 0.0, r);
  } else if (uMode < 2.5) {
    vec2 d = p - vec2(0.5 * aspect, 0.5);
    float r = length(d);
    v = pow(0.5 + 0.5 * sin(r * 30.0 - t * 1.1 + fbm(d * 4.0) * 3.0), 3.0) * smoothstep(0.9, 0.05, r) * 0.9;
  } else if (uMode < 3.5) {
    float y = uv.y + 0.06 * sin(p.x * 5.0 + t * 0.5) + 0.05 * fbm(p * 3.0 + t * 0.1);
    v = pow(0.5 + 0.5 * sin(y * 40.0 - t * 0.8), 4.0) * smoothstep(0.25, 1.0, uv.y) * (0.6 + 0.4 * fbm(p * 2.0 - t * 0.05));
  } else if (uMode < 4.5) {
    vec2 d = p - vec2(0.5 * aspect, 0.48);
    float r = length(d);
    float ang = atan(d.y, d.x) + 2.6 / (r + 0.25) - t * 0.22;
    v = pow(0.5 + 0.5 * cos(ang * 5.0 + fbm(d * 3.0 + t * 0.05) * 4.0), 2.0) * smoothstep(1.0, 0.1, r) * 0.85;
    v += 0.45 * smoothstep(0.2, 0.0, r);
  } else if (uMode < 5.5) {
    float ridge = 0.0;
    for (int i = 0; i < 4; i++) {
      float fi = float(i);
      float h = 0.16 + fi * 0.09 + 0.15 * fbm(vec2(p.x * (1.4 + fi * 0.6) + fi * 7.0 + t * 0.02 * (fi + 1.0), fi));
      ridge = max(ridge, step(1.0 - uv.y, h) * (0.95 - fi * 0.2));
    }
    v = ridge * (0.45 + 0.55 * fbm(p * 6.0)) + 0.22 * smoothstep(0.5, 1.0, uv.y);
  } else if (uMode < 6.5) {
    float col = floor(p.x * 44.0);
    float speed = 0.25 + hash(vec2(col, 1.0)) * 0.6;
    float head = fract(hash(vec2(col, 2.0)) + t * speed * 0.16);
    float trail = fract(head - uv.y);
    v = pow(1.0 - trail, 9.0) * step(0.4, hash(vec2(col, 3.0))) * 0.95;
    v += 0.2 * fbm(p * 3.0 + t * 0.04);
  } else if (uMode < 7.5) {
    vec2 d = p - vec2(0.5 * aspect, 0.5);
    float r = length(d);
    float petals = 0.5 + 0.5 * cos(atan(d.y, d.x) * 12.0 + t * 0.2 + fbm(d * 5.0) * 2.0);
    v = smoothstep(0.7, 0.0, r) * (0.3 + 0.7 * petals * smoothstep(0.0, 0.5, r)) * (0.75 + 0.25 * sin(t * 0.9 - r * 12.0));
  } else {
    float radius = 0.36 * min(aspect, 1.0) + 0.012 * sin(t * 0.7);
    vec2 d = (p - vec2(0.5 * aspect, 0.36)) / radius;
    float r2 = dot(d, d);
    vec2 aim = vec2((uPointer.x - 0.5) * 1.6, (0.36 - uPointer.y) * 1.6) * uPointer.z + vec2(cos(t * 0.3), sin(t * 0.23)) * 0.55 * (1.0 - uPointer.z);
    vec3 light = normalize(vec3(aim.x - 0.35, aim.y + 0.45, 0.8));
    if (r2 < 1.0) {
      vec3 n = vec3(d.x, -d.y, sqrt(1.0 - r2));
      float shade = max(0.0, dot(n, light));
      float bands = 0.06 * sin((n.y + 0.08 * fbm(n.xy * 3.0 + t * 0.1)) * 26.0 + t * 0.6);
      v = pow(shade, 1.4) * 0.95 + 0.08 + bands;
    } else {
      float halo = smoothstep(1.9, 1.0, sqrt(r2));
      v = halo * 0.22 * (0.6 + 0.4 * fbm(p * 5.0 + t * 0.1));
      v += 0.25 * pow(0.5 + 0.5 * cos(atan(d.x, -d.y) * 22.0 + t * 0.1), 6.0) * smoothstep(3.2, 1.2, sqrt(r2));
    }
  }
  return v;
}

void main() {
  vec2 frag = gl_FragCoord.xy;
  vec2 uv = frag / uRes;
  uv.y = 1.0 - uv.y;
  float aspect = uRes.x / uRes.y;
  vec2 here = vec2(uv.x * aspect, uv.y);
  vec2 point = vec2(uPointer.x * aspect, uPointer.y);
  vec2 toPoint = here - point;
  float near = exp(-dot(toPoint, toPoint) * 22.0) * uPointer.z;
  vec2 bent = uv - normalize(toPoint + 1e-4) * near * 0.07 * vec2(1.0 / aspect, 1.0);
  float v = field(bent, uTime) * uAmount;
  v += near * 0.6;
  for (int i = 0; i < ${DITHER_RIPPLES}; i++) {
    vec4 rp = uRipples[i];
    float age = uTime - rp.z;
    if (rp.w > 0.0 && age >= 0.0 && age < 1.8) {
      float dist = length(here - vec2(rp.x * aspect, rp.y));
      float ring = exp(-pow((dist - age * 0.7) * 16.0, 2.0));
      v += ring * rp.w * (1.0 - age / 1.8);
    }
  }
  v = clamp(v, 0.0, 1.0);
  if (uRaw > 0.5) { gl_FragColor = vec4(v, v, v, 1.0); return; }
  float level = v * 3.0 + bayer8(frag) - 0.5;
  vec3 color = uC0;
  if (level >= 2.5) color = uC3;
  else if (level >= 1.5) color = uC2;
  else if (level >= 0.5) color = uC1;
  gl_FragColor = vec4(color, 1.0);
}
`

const BAYER8 = (() => {
  const out = new Float32Array(64)
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      let v = 0
      for (let bit = 0; bit < 3; bit += 1) {
        const bx = (x >> bit) & 1
        const by = (y >> bit) & 1
        v += [0, 2, 3, 1][(by << 1) | bx] << (2 * (2 - bit))
      }
      out[y * 8 + x] = (v + 0.5) / 64
    }
  }
  return out
})()

function bayerAt(x, y) {
  return BAYER8[(y & 7) * 8 + (x & 7)]
}

function rgb01(hex) {
  const value = String(hex).replace('#', '')
  const n = parseInt(value.length === 3 ? value.split('').map(ch => ch + ch).join('') : value.slice(0, 6), 16) || 0
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255]
}

function mixHex(a, b, t) {
  const x = rgb01(a)
  const y = rgb01(b)
  const to = v => Math.round(v * 255).toString(16).padStart(2, '0')
  return `#${x.map((v, i) => to(v + (y[i] - v) * t)).join('')}`
}

function ditherRamp(c) {
  if (c.light) return [c.bg, mixHex(c.bg, c.deep, 0.95), mixHex(c.bg, c.accent, 0.22), mixHex(c.bg, c.accent, 0.5)]
  const top = c.glow || c.accent
  return [c.deep, mixHex(c.deep, c.bg, 0.9), mixHex(c.bg, top, 0.3), mixHex(c.bg, top, 0.62)]
}

function createPointer() {
  return { x: 0.5, y: 0.5, tx: 0.5, ty: 0.5, cx: -1e4, cy: -1e4, scx: -1e4, scy: -1e4, power: 0, target: 0, ripples: [], clock: 0, stamp: 0 }
}

function trackPointer(pointer, event, node) {
  const rect = node.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  pointer.tx = (event.clientX - rect.left) / rect.width
  pointer.ty = (event.clientY - rect.top) / rect.height
  pointer.cx = event.clientX
  pointer.cy = event.clientY
  if (pointer.scx < -1e3) { pointer.scx = pointer.cx; pointer.scy = pointer.cy }
  pointer.target = 1
}

function leavePointer(pointer) {
  pointer.target = 0
}

function dropRipple(pointer, event, node) {
  trackPointer(pointer, event, node)
  pointer.ripples = [...pointer.ripples, { x: pointer.tx, y: pointer.ty, at: pointer.clock, power: 1 }].slice(-DITHER_RIPPLES)
}

function stepPointer(pointer, now) {
  const dt = Math.min(0.1, pointer.stamp ? (now - pointer.stamp) / 1000 : 0.016)
  if (dt <= 0) return
  pointer.stamp = now
  const ease = 1 - Math.pow(0.0008, dt)
  pointer.x += (pointer.tx - pointer.x) * ease
  pointer.y += (pointer.ty - pointer.y) * ease
  pointer.scx += (pointer.cx - pointer.scx) * ease
  pointer.scy += (pointer.cy - pointer.scy) * ease
  pointer.power += (pointer.target - pointer.power) * (1 - Math.pow(0.03, dt))
}

function compileDither(gl) {
  const make = (type, source) => {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader) || 'shader')
    return shader
  }
  const program = gl.createProgram()
  gl.attachShader(program, make(gl.VERTEX_SHADER, DITHER_VERTEX))
  gl.attachShader(program, make(gl.FRAGMENT_SHADER, DITHER_FRAGMENT))
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'link')
  gl.useProgram(program)
  const buffer = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
  const pos = gl.getAttribLocation(program, 'aPos')
  gl.enableVertexAttribArray(pos)
  gl.vertexAttribPointer(pos, 2, gl.FLOAT, false, 0, 0)
  const at = name => gl.getUniformLocation(program, name)
  return {
    res: at('uRes'), time: at('uTime'), mode: at('uMode'), amount: at('uAmount'), raw: at('uRaw'), pointer: at('uPointer'),
    ripples: at('uRipples'), colors: [at('uC0'), at('uC1'), at('uC2'), at('uC3')]
  }
}

function fieldValue(mode, u, v, aspect, t) {
  const px = u * aspect
  if (mode === DITHER_MODES.rays) {
    const dx = px - 0.5 * aspect
    const dy = v - 1.12
    const r = Math.hypot(dx, dy)
    return Math.pow(0.5 + 0.5 * Math.cos(Math.atan2(dx, -dy) * 22 + t * 0.12), 5) * Math.max(0, 1 - r / 1.45) * 0.85 + 0.5 * Math.max(0, 1 - r / 0.7)
  }
  if (mode === DITHER_MODES.rings || mode === DITHER_MODES.bloom) {
    const r = Math.hypot(px - 0.5 * aspect, v - 0.5)
    return Math.pow(0.5 + 0.5 * Math.sin(r * 30 - t * 1.1), 3) * Math.max(0, 1 - r / 0.9) * 0.9
  }
  if (mode === DITHER_MODES.waves || mode === DITHER_MODES.ridge) return Math.pow(0.5 + 0.5 * Math.sin((v + 0.06 * Math.sin(px * 5 + t * 0.5)) * 40 - t * 0.8), 4) * Math.max(0, (v - 0.25) / 0.75)
  if (mode === DITHER_MODES.orbit) {
    const dx = px - 0.5 * aspect
    const dy = v - 0.48
    const r = Math.hypot(dx, dy)
    return Math.pow(0.5 + 0.5 * Math.cos((Math.atan2(dy, dx) + 2.6 / (r + 0.25) - t * 0.22) * 5), 2) * Math.max(0, 1 - r) * 0.85
  }
  if (mode === DITHER_MODES.orb) {
    const radius = 0.36 * Math.min(aspect, 1)
    const dx = (px - 0.5 * aspect) / radius
    const dy = (v - 0.36) / radius
    const r2 = dx * dx + dy * dy
    if (r2 >= 1) return Math.max(0, 1.9 - Math.sqrt(r2)) * 0.2
    const shade = Math.max(0, -dx * 0.35 - dy * 0.5 + Math.sqrt(1 - r2) * 0.8)
    return Math.pow(shade, 1.4) * 0.95 + 0.08
  }
  const wave = Math.sin(px * 7 + t * 0.6) * Math.cos(v * 6 - t * 0.4)
  return Math.max(0, (0.5 + 0.5 * wave) * (0.4 + 0.6 * v) - 0.25)
}

function fieldAt(pointer, mode, amount, u, v, aspect, t) {
  const dx = (u - pointer.x) * aspect
  const dy = v - pointer.y
  let value = fieldValue(mode, u, v, aspect, t) * amount + Math.exp(-(dx * dx + dy * dy) * 22) * pointer.power * 0.6
  for (const r of pointer.ripples) {
    const age = t - r.at - 3.7
    if (age < 0 || age > 1.8) continue
    const dist = Math.hypot((u - r.x) * aspect, v - r.y)
    value += Math.exp(-Math.pow((dist - age * 0.7) * 16, 2)) * r.power * (1 - age / 1.8)
  }
  return Math.min(1, Math.max(0, value))
}

const ASCII_RAMP = ' .\'`:-~=+*cxs#%@'
const ASCII_FIELD_RAMP = '  ..::-=+*#%@'
const ASCII_NOISE = '01<>/\\|[]{}#%&*+=-'

function DitherField({ c, mode = 'flow', amount = 0.8, pointer, texture = 'dither' }) {
  const ref = useRef(null)
  const live = useRef(null)
  const redraw = useRef(null)
  live.current = { mode: DITHER_MODES[mode] || 0, amount, ramp: ditherRamp(c), ink: c.ink, accent: c.accent, light: Boolean(c.light) }
  useEffect(() => {
    const canvas = ref.current
    if (!canvas || texture === 'clean' || typeof requestAnimationFrame !== 'function') return undefined
    const own = pointer || createPointer()
    const calm = reducedMotion()
    const ascii = texture === 'ascii'
    const source = ascii ? document.createElement('canvas') : canvas
    let gl = null
    let uniforms = null
    try {
      gl = source.getContext('webgl', { antialias: false, depth: false, stencil: false, premultipliedAlpha: false, preserveDrawingBuffer: ascii, powerPreference: 'low-power' })
      if (gl) uniforms = compileDither(gl)
    } catch {
      gl = null
      uniforms = null
    }
    const paint = ascii || !uniforms ? canvas.getContext('2d') : null
    if (!uniforms && !paint) return undefined
    let image = null
    let pixels = null
    let frame = 0
    let width = 0
    let height = 0
    let tick = 0
    const size = () => {
      const rect = canvas.getBoundingClientRect()
      if (ascii) {
        const dpr = Math.min(2, window.devicePixelRatio || 1)
        const cell = Math.max(7, rect.width / 46)
        const w = Math.max(8, Math.round(rect.width / cell))
        const h = Math.max(8, Math.round(rect.height / (cell * 1.6)))
        const pw = Math.max(1, Math.round(rect.width * dpr))
        const ph = Math.max(1, Math.round(rect.height * dpr))
        if (w !== width || h !== height || canvas.width !== pw || canvas.height !== ph) {
          width = w
          height = h
          canvas.width = pw
          canvas.height = ph
          if (uniforms) {
            source.width = w
            source.height = h
            gl.viewport(0, 0, w, h)
            pixels = new Uint8Array(w * h * 4)
          }
        }
        return
      }
      const pixel = uniforms ? 3 : 6
      const w = Math.max(8, Math.round(rect.width / pixel))
      const h = Math.max(8, Math.round(rect.height / pixel))
      if (w !== width || h !== height) {
        width = w
        height = h
        canvas.width = w
        canvas.height = h
        if (paint) image = paint.createImageData(w, h)
        if (uniforms) gl.viewport(0, 0, w, h)
      }
    }
    const renderGl = (t, raw) => {
      const { mode: m, amount: a, ramp } = live.current
      gl.uniform2f(uniforms.res, width, height)
      gl.uniform1f(uniforms.time, t)
      gl.uniform1f(uniforms.mode, m)
      gl.uniform1f(uniforms.amount, a)
      gl.uniform1f(uniforms.raw, raw ? 1 : 0)
      gl.uniform3f(uniforms.pointer, own.x, own.y, own.power)
      const ripples = new Float32Array(DITHER_RIPPLES * 4)
      own.ripples.forEach((r, i) => ripples.set([r.x, r.y, r.at + 3.7, r.power], i * 4))
      gl.uniform4fv(uniforms.ripples, ripples)
      ramp.forEach((hex, i) => gl.uniform3fv(uniforms.colors[i], rgb01(hex)))
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }
    const renderSoft = t => {
      const { mode: m, amount: a, ramp } = live.current
      const data = image.data
      const aspect = width / height
      const colors = ramp.map(hex => rgb01(hex).map(v => Math.round(v * 255)))
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const value = fieldAt(own, m, a, x / width, y / height, aspect, t)
          const rgb = colors[Math.max(0, Math.min(3, Math.floor(value * 3 + bayerAt(x, y))))]
          const i = (y * width + x) * 4
          data[i] = rgb[0]
          data[i + 1] = rgb[1]
          data[i + 2] = rgb[2]
          data[i + 3] = 255
        }
      }
      paint.putImageData(image, 0, 0)
    }
    const renderAscii = (t, now) => {
      const { mode: m, amount: a, ramp, ink, accent, light } = live.current
      if (uniforms) {
        renderGl(t, true)
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
      }
      const W = canvas.width
      const H = canvas.height
      const cw = W / width
      const ch = H / height
      paint.fillStyle = ramp[0]
      paint.fillRect(0, 0, W, H)
      paint.font = `600 ${ch * 0.86}px ${MONO_FONT}`
      paint.textAlign = 'center'
      paint.textBaseline = 'middle'
      const tones = light ? [rgba(ink, 0.14), rgba(ink, 0.26), rgba(accent, 0.42), rgba(accent, 0.68)] : [rgba(ink, 0.12), rgba(ink, 0.22), rgba(accent, 0.4), rgba(accent, 0.72)]
      const buckets = [[], [], [], []]
      const aspect = width / height
      const flick = Math.floor(now / 110)
      for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
          const value = uniforms ? pixels[((height - 1 - y) * width + x) * 4] / 255 : fieldAt(own, m, a, x / width, y / height, aspect, t)
          if (value < 0.06) continue
          const hot = value > 0.82 && ((x * 31 + y * 17 + flick) % 23 === 0)
          const glyph = hot ? ASCII_NOISE[(x * 7 + y * 13 + flick) % ASCII_NOISE.length] : ASCII_FIELD_RAMP[Math.min(ASCII_FIELD_RAMP.length - 1, Math.floor(value * ASCII_FIELD_RAMP.length))]
          if (glyph === ' ') continue
          const tone = value > 0.7 ? 3 : value > 0.45 ? 2 : value > 0.22 ? 1 : 0
          buckets[tone].push(glyph, (x + 0.5) * cw, (y + 0.5) * ch)
        }
      }
      buckets.forEach((list, tone) => {
        paint.fillStyle = tones[tone]
        for (let k = 0; k < list.length; k += 3) paint.fillText(list[k], list[k + 1], list[k + 2])
      })
    }
    const draw = now => {
      stepPointer(own, now)
      if (ascii && !calm && tick && now - tick < 45) { frame = requestAnimationFrame(draw); return }
      if (!calm) own.clock += Math.min(0.1, tick ? (now - tick) / 1000 : 0.016)
      tick = now
      size()
      const t = own.clock + 3.7
      if (ascii) renderAscii(t, now)
      else if (uniforms) renderGl(t, false)
      else renderSoft(t)
      if (!calm && !document.hidden) frame = requestAnimationFrame(draw)
    }
    redraw.current = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    const wake = () => {
      cancelAnimationFrame(frame)
      if (!document.hidden) { tick = 0; frame = requestAnimationFrame(draw) }
    }
    document.addEventListener('visibilitychange', wake)
    return () => {
      redraw.current = null
      cancelAnimationFrame(frame)
      document.removeEventListener('visibilitychange', wake)
      const lose = gl && gl.getExtension('WEBGL_lose_context')
      if (lose) lose.loseContext()
    }
  }, [pointer, texture])
  useEffect(() => {
    if (reducedMotion() && redraw.current) redraw.current()
  }, [mode, amount, c.key])
  if (texture === 'clean') return null
  return jsx('canvas', {
    ref,
    'aria-hidden': true,
    className: 'hw-dither',
    'data-texture': texture,
    style: { position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', imageRendering: texture === 'ascii' ? 'auto' : 'pixelated' }
  }, texture)
}

const SCRAMBLE_GLYPHS = '#%&@$*+=-/\\<>[]{}01'

function scrambled(text, settled, rand) {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (i < settled || /\s/.test(ch)) out += ch
    else out += SCRAMBLE_GLYPHS[Math.floor(rand() * SCRAMBLE_GLYPHS.length)]
  }
  return out
}

function Scramble({ text, ms = 0, duration = 650 }) {
  const value = String(text)
  const [shown, setShown] = useState(() => (reducedMotion() ? value : scrambled(value, 0, Math.random)))
  useEffect(() => {
    if (reducedMotion() || typeof requestAnimationFrame !== 'function') {
      setShown(value)
      return undefined
    }
    let frame = 0
    let started = 0
    let tick = 0
    const run = now => {
      if (!started) started = now + ms
      const t = (now - started) / duration
      if (t >= 1) { setShown(value); return }
      if (t >= 0 && now - tick > 45) {
        tick = now
        setShown(scrambled(value, Math.floor(t * value.length), Math.random))
      }
      frame = requestAnimationFrame(run)
    }
    frame = requestAnimationFrame(run)
    return () => cancelAnimationFrame(frame)
  }, [value, ms, duration])
  if (shown === value) return value
  return jsxs('span', {
    className: 'hw-scramble',
    style: { position: 'relative', display: 'inline-block' },
    children: [
      jsx('span', { style: { visibility: 'hidden' }, children: value }),
      jsx('span', { 'aria-hidden': true, style: { position: 'absolute', left: 0, top: 0, right: 0, whiteSpace: 'pre', overflow: 'hidden' }, children: shown })
    ]
  })
}

function asciiCells(source, cols, rows) {
  const big = document.createElement('canvas')
  big.width = cols * 4
  big.height = rows * 4
  const art = big.getContext('2d')
  const probe = document.createElement('canvas')
  probe.width = cols
  probe.height = rows
  const ctx = probe.getContext('2d', { willReadFrequently: true })
  if (!ctx || !art) return null
  art.fillStyle = '#000'
  art.fillRect(0, 0, big.width, big.height)
  source(art, big.width, big.height)
  ctx.imageSmoothingEnabled = true
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(big, 0, 0, cols, rows)
  const pixels = ctx.getImageData(0, 0, cols, rows).data
  const out = new Float32Array(cols * rows)
  let peak = 0
  for (let i = 0; i < out.length; i += 1) {
    out[i] = (pixels[i * 4] * 0.3 + pixels[i * 4 + 1] * 0.59 + pixels[i * 4 + 2] * 0.11) / 255
    peak = Math.max(peak, out[i])
  }
  if (peak > 0) for (let i = 0; i < out.length; i += 1) out[i] = Math.pow(out[i] / peak, 0.6)
  return out
}

function textSource(text, family = DISPLAY_FONT, weight = 700) {
  return (ctx, w, h) => {
    ctx.fillStyle = '#fff'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    const size = fitFont(ctx, text, w * 0.96, h * 0.92, family, weight)
    ctx.font = `${weight} ${size}px ${family}`
    ctx.fillText(text, w / 2, h * 0.54)
  }
}

function sigilSource(data) {
  const white = { ...palette('mono'), ink: '#ffffff', accent: '#ffffff', soft: '#ffffff', faint: 'rgba(255,255,255,0.5)', ghost: 'rgba(255,255,255,0.3)', chips: ['#ffffff', '#ffffff', '#ffffff', '#ffffff', '#ffffff'] }
  return (ctx, w, h) => paintSigil(ctx, white, data, w / 2, h / 2, Math.min(w, h * 1.9) * 0.46)
}

function useAsciiSource(make, token) {
  const ref = useRef(null)
  if (!ref.current || ref.current.token !== token) ref.current = { token, source: make() }
  return ref.current.source
}

function AsciiArt({ c, source, cols = 64, aspect = 1, pointer, reveal = 1400, label, style }) {
  const ref = useRef(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas || typeof requestAnimationFrame !== 'function') return undefined
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    const own = pointer || createPointer()
    const calm = reducedMotion()
    const rect = canvas.getBoundingClientRect()
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const W = Math.max(1, Math.round(rect.width * dpr))
    const H = Math.max(1, Math.round(rect.height * dpr))
    canvas.width = W
    canvas.height = H
    const cell = W / cols
    const rows = Math.max(1, Math.round(H / (cell * 1.5)))
    const cellH = H / rows
    const lum = asciiCells(source, cols, rows * 2)
    if (!lum) return undefined
    const sample = (x, y) => Math.max(lum[(y * 2) * cols + x], lum[(y * 2 + 1) * cols + x])
    const seeds = new Float32Array(cols * rows).map(() => Math.random())
    const tones = [rgba(c.ink, 0.2), rgba(c.ink, 0.5), c.ink, c.accent]
    let frame = 0
    let start = 0
    let tick = 0
    const draw = now => {
      stepPointer(own, now)
      if (!start) start = now
      if (!calm && tick && now - tick < 33) { frame = requestAnimationFrame(draw); return }
      tick = now
      const p = calm ? 1 : Math.min(1, (now - start) / reveal)
      const box = canvas.getBoundingClientRect()
      const px = box.width ? ((own.scx - box.left) / box.width) * W : -1e4
      const py = box.height ? ((own.scy - box.top) / box.height) * H : -1e4
      const reach = Math.max(W, H) * 0.22
      ctx.clearRect(0, 0, W, H)
      ctx.font = `700 ${cellH * 0.9}px ${MONO_FONT}`
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'center'
      const buckets = [[], [], [], []]
      const flick = Math.floor(now / 70)
      for (let y = 0; y < rows; y += 1) {
        for (let x = 0; x < cols; x += 1) {
          const i = y * cols + x
          const open = p * 1.3 - Math.abs(x / cols - 0.5) * 0.7 - seeds[i] * 0.3
          if (open <= 0) continue
          const cx = (x + 0.5) * cell
          const cy = (y + 0.5) * cellH
          const near = calm ? 0 : Math.max(0, 1 - Math.hypot(cx - px, cy - py) / reach) * own.power
          const v = Math.min(1, sample(x, y) + near * 0.22)
          if (v < 0.07) continue
          const shake = open < 0.22 || (near > 0.2 && seeds[(i + flick) % seeds.length] < near * 0.85)
          const ch = shake
            ? ASCII_NOISE[Math.floor(seeds[(i * 7 + flick) % seeds.length] * ASCII_NOISE.length)]
            : ASCII_RAMP[Math.min(ASCII_RAMP.length - 1, Math.floor(v * ASCII_RAMP.length))]
          if (ch === ' ') continue
          const tone = near > 0.35 || v > 0.86 ? 3 : v > 0.5 ? 2 : v > 0.22 ? 1 : 0
          buckets[tone].push(ch, cx, cy)
        }
      }
      buckets.forEach((list, tone) => {
        ctx.fillStyle = tones[tone]
        for (let k = 0; k < list.length; k += 3) ctx.fillText(list[k], list[k + 1], list[k + 2])
      })
      if (!calm && !document.hidden) frame = requestAnimationFrame(draw)
    }
    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [c.key, cols, source, pointer, reveal])
  return jsxs('div', {
    className: 'hw-ascii',
    style: { position: 'relative', width: '100%', aspectRatio: String(aspect), ...style },
    children: [
      jsx('canvas', { ref, 'aria-hidden': true, style: { display: 'block', position: 'absolute', inset: 0, width: '100%', height: '100%' } }),
      label ? jsx('span', { className: 'hw-sr', children: label }) : null
    ]
  })
}

function DitherWipe({ c, run }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const canvas = ref.current
    if (!canvas || !run || !run.id || reducedMotion() || typeof requestAnimationFrame !== 'function') return undefined
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    const rect = canvas.getBoundingClientRect()
    const w = Math.max(8, Math.round(rect.width / 6))
    const h = Math.max(8, Math.round(rect.height / 6))
    canvas.width = w
    canvas.height = h
    const image = ctx.createImageData(w, h)
    const base = rgb01(c.deep).map(v => Math.round(v * 255))
    const edge = rgb01(c.accent).map(v => Math.round(v * 255))
    const forward = run.dir >= 0
    const origin = run.origin || null
    let frame = 0
    let start = 0
    const draw = now => {
      if (!start) start = now
      const p = Math.min(1, (now - start) / 520)
      const front = p * 1.2 - 0.1
      const data = image.data
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const along = origin ? Math.min(1, Math.hypot(x / w - origin[0], (y / h - origin[1]) * (h / w)) * 1.15) : forward ? x / w : 1 - x / w
          const gate = bayerAt(x, y) * 0.5 + along * 0.5
          const i = (y * w + x) * 4
          const gap = gate - front
          const rgb = gap < 0.06 ? edge : base
          data[i] = rgb[0]
          data[i + 1] = rgb[1]
          data[i + 2] = rgb[2]
          data[i + 3] = gap > 0 ? 255 : 0
        }
      }
      ctx.putImageData(image, 0, 0)
      if (p < 1) frame = requestAnimationFrame(draw)
      else ctx.clearRect(0, 0, w, h)
    }
    draw(performance.now())
    return () => {
      cancelAnimationFrame(frame)
      ctx.clearRect(0, 0, w, h)
    }
  }, [run && run.id])
  return jsx('canvas', {
    ref,
    'aria-hidden': true,
    style: { position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none', imageRendering: 'pixelated', zIndex: 1 }
  })
}

function Stage({ children }) {
  return jsxs('div', { style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', justifyContent: 'center', padding: `${u(4)} 0` }, children })
}

function Eyebrow({ c, children }) {
  const text = typeof children === 'string' && textured(c) ? jsx(Scramble, { text: children, ms: 60, duration: 520 }) : children
  return jsx('div', { className: 'hw-eyebrow hw-rise', style: { color: c.soft }, children: text })
}

function Big({ c, children, size = 26, fit, room, style, className = 'hw-display hw-pop hw-chroma', ms = 150 }) {
  const fitted = fit === undefined ? null : { fontSize: fitSize(fit, size, room), whiteSpace: 'nowrap' }
  return jsx('div', {
    className,
    style: { color: c.ink, fontSize: u(size), marginBottom: u(size * 0.08), ...fitted, ...delay(ms), ...style },
    children: typeof children === 'string' && textured(c) ? jsx(Scramble, { text: children, ms: ms + 80, duration: 760 }) : children
  })
}

function Line({ c, children, ms = 300, soft = false, style }) {
  return jsx('div', {
    className: 'hw-body hw-rise',
    style: { color: soft ? c.soft : c.ink, ...delay(ms), ...style },
    children
  })
}

function Bar({ c, share, tint, ms = 0 }) {
  return jsx('div', {
    className: 'hw-bar',
    style: { background: c.ghost },
    children: jsx('div', {
      className: 'hw-grow',
      style: { position: 'absolute', inset: 0, width: `${Math.max(2, Math.min(100, share * 100))}%`, background: tint, borderRadius: 99, ...delay(ms) }
    })
  })
}

function StatTile({ c, label, value, sub, tint, ms = 0 }) {
  return jsxs('div', {
    className: 'hw-rise',
    style: {
      background: c.tile, border: `1px solid ${c.faint}`, borderRadius: u(2.4), padding: u(3),
      display: 'flex', flexDirection: 'column', gap: u(1), minWidth: 0, containerType: 'inline-size', ...delay(ms)
    },
    children: [
      jsx('div', { className: 'hw-eyebrow', style: { color: c.soft, fontSize: u(2.1) }, children: label }),
      jsx('div', { className: 'hw-display', style: { color: tint || c.ink, fontSize: fitSize(value, 9.5), lineHeight: 1, whiteSpace: 'nowrap' }, children: value }),
      sub ? jsx('div', { className: 'hw-body', style: { color: c.soft, fontSize: u(2.8) }, children: sub }) : null
    ]
  })
}

function YearGrid({ c, data, style }) {
  const daily = data.calendar.daily
  const start = new Date(`${data.calendar.start}T00:00:00`)
  const offset = (start.getDay() + 6) % 7
  const max = Math.max(1, ...daily)
  const weeks = Math.ceil((daily.length + offset) / 7)
  const peak = data.peaks.day ? data.peaks.day.date : null
  const cells = []
  const labels = []
  for (let i = 0; i < daily.length; i += 1) {
    const slot = i + offset
    const week = Math.floor(slot / 7) + 1
    const value = daily[i]
    const step = value ? Math.min(4, 1 + Math.floor((value / max) * 4)) : 0
    const tint = step ? rgba(c.accent, [0, 0.35, 0.55, 0.78, 1][step]) : c.ghost
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i)
    const iso = isoDay(day)
    cells.push(jsx('div', {
      className: 'hw-cell',
      style: {
        gridColumn: week, gridRow: (slot % 7) + 1, aspectRatio: '1', background: tint, borderRadius: '22%',
        boxShadow: iso === peak ? `0 0 0 ${u(0.35)} ${c.ink}` : undefined, ...delay(week * 18)
      }
    }, i))
    if (day.getDate() === 1 && week + 2 <= weeks) {
      labels.push(jsx('div', {
        className: 'hw-mono',
        style: { gridColumn: `${week} / span 4`, gridRow: 8, fontSize: u(1.8), color: c.soft, paddingTop: u(0.8), whiteSpace: 'nowrap' },
        children: MONTH_SHORT[day.getMonth()]
      }, `l${i}`))
    }
  }
  return jsx('div', {
    style: {
      display: 'grid', gridTemplateColumns: `repeat(${weeks}, minmax(0, 1fr))`, gap: u(0.32), ...style
    },
    children: [...cells, ...labels]
  })
}

const CHRONO_WINDOWS = { night: [0, 5], dawn: [5, 9], day: [9, 17], evening: [17, 24] }
const CLOCK = { core: 9, reach: 25, tick: 38.5, band: 42, numeral: 46.8 }
const CHRONO_PHRASES = { night: 'between midnight and 5 AM', dawn: 'between 5 and 9 AM', day: 'between 9 AM and 5 PM', evening: 'after 5 PM' }

function hourAngle(hour) {
  return (hour / 24) * Math.PI * 2 - Math.PI / 2
}

function arcPath(from, to, r) {
  const [x1, y1] = polar(50, 50, hourAngle(from), r)
  const [x2, y2] = polar(50, 50, hourAngle(to), r)
  const large = (to - from) / 24 > 0.5 ? 1 : 0
  return `M${x1.toFixed(2)} ${y1.toFixed(2)}A${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`
}

function clockPoints(hourly) {
  const max = Math.max(1, ...hourly)
  return hourly.map((value, hour) => polar(50, 50, hourAngle(hour + 0.5), CLOCK.core + CLOCK.reach * (value / max)))
}

function smoothLoop(points) {
  const n = points.length
  const at = i => points[(i + n) % n]
  const parts = [`M${at(0)[0].toFixed(2)} ${at(0)[1].toFixed(2)}`]
  for (let i = 0; i < n; i += 1) {
    const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)]
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6]
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6]
    parts.push(`C${c1[0].toFixed(2)} ${c1[1].toFixed(2)} ${c2[0].toFixed(2)} ${c2[1].toFixed(2)} ${p2[0].toFixed(2)} ${p2[1].toFixed(2)}`)
  }
  return `${parts.join('')}Z`
}

function ClockGlyph({ c, kind }) {
  if (kind === 'night' || kind === 'evening') {
    return jsx('path', { d: 'M50 45.6A4.4 4.4 0 1 0 54.1 51.6A3.5 3.5 0 0 1 50 45.6Z', fill: c.ink })
  }
  return jsxs('g', {
    children: [
      jsx('circle', { cx: 50, cy: 50, r: 2.6, fill: c.ink }),
      ...Array.from({ length: 8 }, (_, i) => {
        const [x1, y1] = polar(50, 50, (i / 8) * Math.PI * 2, 3.8)
        const [x2, y2] = polar(50, 50, (i / 8) * Math.PI * 2, 5)
        return jsx('line', { x1, y1, x2, y2, stroke: c.ink, strokeWidth: 0.7, strokeLinecap: 'round' }, `ray${i}`)
      })
    ]
  })
}

function Clock({ c, hourly, peak, chronotype }) {
  const points = clockPoints(hourly)
  const window = CHRONO_WINDOWS[chronotype] || CHRONO_WINDOWS.day
  const peakHour = peak == null ? null : peak + 0.5
  const tip = peakHour == null ? null : points[peak]
  const ticks = Array.from({ length: 24 }, (_, hour) => {
    const major = hour % 6 === 0
    const [x1, y1] = polar(50, 50, hourAngle(hour), CLOCK.tick - (major ? 1.6 : 0.6))
    const [x2, y2] = polar(50, 50, hourAngle(hour), CLOCK.tick + 0.9)
    const lit = hour >= window[0] && hour < window[1]
    return jsx('line', { x1, y1, x2, y2, stroke: lit ? c.accent : c.ink, strokeOpacity: lit ? 1 : major ? 0.7 : 0.3, strokeWidth: major ? 0.8 : 0.45, strokeLinecap: 'round' }, `tick${hour}`)
  })
  const numerals = [[0, '12a'], [6, '6a'], [12, '12p'], [18, '6p']].map(([hour, text]) => {
    const [x, y] = polar(50, 50, hourAngle(hour), CLOCK.numeral)
    return jsx('text', { x, y: y + 1.1, textAnchor: 'middle', fill: c.soft, style: { font: `3.1px ${MONO_FONT}`, letterSpacing: '.04em' }, children: text }, `label${hour}`)
  })
  return jsxs('svg', {
    viewBox: '-2 -2 104 104',
    role: 'img',
    'aria-label': peak == null ? 'Your day on a 24-hour clock' : `Your day on a 24-hour clock, busiest at ${peak}:00`,
    style: { width: '100%', height: '100%', maxWidth: u(82), maxHeight: '100%', alignSelf: 'center', overflow: 'visible' },
    children: [
      jsx('path', { d: `M${50 - CLOCK.tick} 50A${CLOCK.tick} ${CLOCK.tick} 0 0 1 ${50 + CLOCK.tick} 50Z`, fill: c.ink, fillOpacity: 0.045, className: 'hw-fade' }),
      jsx('circle', { cx: 50, cy: 50, r: CLOCK.tick, fill: 'none', stroke: c.faint, strokeWidth: 0.3 }),
      jsx('circle', { cx: 50, cy: 50, r: CLOCK.core, fill: 'none', stroke: c.faint, strokeWidth: 0.3, strokeDasharray: '0.6 1.2' }),
      jsx('path', { d: arcPath(window[0], window[1], CLOCK.band), fill: 'none', stroke: c.accent, strokeWidth: 1.6, strokeLinecap: 'round', pathLength: 1, className: 'hw-draw', style: { animationDelay: '260ms' } }),
      ...ticks,
      ...numerals,
      jsxs('g', {
        className: 'hw-bloom',
        style: { ...HUB_ORIGIN, animationDelay: '340ms' },
        children: [
          jsx('path', { d: smoothLoop(points), fill: c.accent, fillOpacity: 0.2, stroke: c.accent, strokeWidth: 0.7, strokeLinejoin: 'round' }),
          ...points.map(([x, y], hour) => jsx('circle', { cx: x, cy: y, r: hour === peak ? 0 : 0.42, fill: c.ink, fillOpacity: 0.55 }, `dot${hour}`))
        ]
      }),
      peakHour == null ? null : jsxs('g', {
        className: 'hw-sweep',
        style: { ...HUB_ORIGIN, transform: `rotate(${(peakHour / 24) * 360}deg)`, animationDelay: '520ms' },
        children: [
          jsx('line', { x1: 50, y1: 50 + 3.4, x2: 50, y2: 50 - Math.hypot(tip[0] - 50, tip[1] - 50), stroke: c.ink, strokeWidth: 0.7, strokeLinecap: 'round' }),
          jsx('circle', { cx: 50, cy: 50 - Math.hypot(tip[0] - 50, tip[1] - 50), r: 1.9, fill: c.accent, stroke: c.deep, strokeWidth: 0.6 }),
          jsx('circle', { cx: 50, cy: 50 - Math.hypot(tip[0] - 50, tip[1] - 50), r: 3.6, fill: 'none', stroke: c.accent, strokeWidth: 0.35, className: 'hw-ping', style: { transformBox: 'fill-box', transformOrigin: 'center' } })
        ]
      }),
      jsx('circle', { cx: 50, cy: 50, r: 7.2, fill: c.deep, stroke: c.faint, strokeWidth: 0.3 }),
      jsx(ClockGlyph, { c, kind: chronotype })
    ]
  })
}

function WeekStrip({ c, weekday, favourite }) {
  const max = Math.max(1, ...weekday)
  const names = ['M', 'T', 'W', 'T', 'F', 'S', 'S']
  return jsx('div', {
    role: 'img',
    'aria-label': 'Messages by day of the week',
    style: { display: 'grid', gridTemplateColumns: 'repeat(7, minmax(0, 1fr))', gap: u(2.2), alignItems: 'end', height: u(17) },
    children: weekday.map((value, i) => jsxs('div', {
      style: { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', gap: u(1.2), height: '100%' },
      children: [
        jsx('div', {
          className: 'hw-rise-up',
          style: {
            width: u(2.6), height: `${Math.max(8, 100 * (value / max)) * 0.72}%`, borderRadius: 99,
            background: i === favourite ? c.accent : rgba(c.ink, 0.18 + 0.32 * (value / max)),
            boxShadow: i === favourite ? `0 0 ${u(3)} ${rgba(c.accent, 0.45)}` : 'none',
            ...delay(620 + i * 60)
          }
        }),
        jsx('span', { className: 'hw-mono', style: { fontSize: u(2.1), lineHeight: 1, color: i === favourite ? c.accent : c.soft }, children: names[i] })
      ]
    }, `day${i}`))
  })
}

function YearLine({ c, daily, start }) {
  const weeks = []
  for (let i = 0; i < daily.length; i += 7) weeks.push(daily.slice(i, i + 7).reduce((sum, value) => sum + value, 0))
  if (weeks.length < 2 || !weeks.some(Boolean)) return null
  const max = Math.max(...weeks)
  const peak = weeks.indexOf(max)
  const last = weeks.length - 1 - [...weeks].reverse().findIndex(Boolean)
  const at = i => [(i / (weeks.length - 1)) * 100, 27 - (weeks[i] / max) * 24]
  const points = weeks.slice(0, last + 1).map((_, i) => at(i))
  const [endX] = points[points.length - 1]
  const line = points.map(([x, y], i) => {
    if (!i) return `M${x.toFixed(2)} ${y.toFixed(2)}`
    const [px, py] = points[i - 1]
    const mid = (px + x) / 2
    return `C${mid.toFixed(2)} ${py.toFixed(2)} ${mid.toFixed(2)} ${y.toFixed(2)} ${x.toFixed(2)} ${y.toFixed(2)}`
  }).join('')
  const [peakX, peakY] = at(peak)
  const first = start ? new Date(`${start}T12:00:00`) : null
  const peakDate = first ? new Date(first.getTime() + peak * 7 * 86400000) : null
  return jsxs('div', {
    className: 'hw-fade',
    style: { position: 'relative', marginTop: u(8), height: u(24), ...delay(650) },
    children: [
      jsxs('svg', {
        viewBox: '0 0 100 30',
        preserveAspectRatio: 'none',
        role: 'img',
        'aria-label': 'Messages week by week across the year',
        style: { position: 'absolute', inset: 0, width: '100%', height: '100%', overflow: 'visible' },
        children: [
          jsx('defs', { children: jsxs('linearGradient', { id: `hw-year-${c.key}`, x1: 0, y1: 0, x2: 0, y2: 1, children: [jsx('stop', { offset: '0%', stopColor: c.accent, stopOpacity: 0.38 }), jsx('stop', { offset: '100%', stopColor: c.accent, stopOpacity: 0 })] }) }),
          jsx('path', { d: `${line}L${endX.toFixed(2)} 30L0 30Z`, fill: `url(#hw-year-${c.key})`, className: 'hw-fade', style: { animationDelay: '900ms' } }),
          jsx('path', { d: line, fill: 'none', stroke: c.accent, strokeWidth: 1.4, vectorEffect: 'non-scaling-stroke', strokeLinejoin: 'round', pathLength: 1, className: 'hw-draw', style: { animationDelay: '650ms', strokeWidth: 2 } }),
          jsx('line', { x1: peakX, y1: peakY, x2: peakX, y2: 30, stroke: c.ink, strokeOpacity: 0.35, vectorEffect: 'non-scaling-stroke', strokeDasharray: '2 3' })
        ]
      }),
      jsx('div', { className: 'hw-pop', style: { position: 'absolute', left: `${peakX}%`, top: `${(peakY / 30) * 100}%`, width: u(2.4), height: u(2.4), marginLeft: u(-1.2), marginTop: u(-1.2), borderRadius: 99, background: c.accent, boxShadow: `0 0 0 ${u(0.8)} ${c.deep}, 0 0 ${u(4)} ${c.accent}`, ...delay(1900) } }),
      peakDate ? jsx('div', {
        className: 'hw-mono hw-fade',
        style: { position: 'absolute', top: `calc(${(peakY / 30) * 100}% - ${u(6)})`, left: `${peakX}%`, transform: `translateX(${peakX > 70 ? '-100%' : peakX < 30 ? '0' : '-50%'})`, fontSize: u(2.2), letterSpacing: '.08em', textTransform: 'uppercase', color: c.soft, whiteSpace: 'nowrap', ...delay(2000) },
        children: `Peak week · ${MONTH_SHORT[peakDate.getMonth()]} ${peakDate.getDate()}`
      }) : null
    ]
  })
}

function Dots({ c, count, tint }) {
  const shown = Math.min(count, 30)
  return jsxs('div', {
    style: { display: 'flex', flexWrap: 'wrap', gap: u(1.3), maxWidth: u(86) },
    children: [
      ...Array.from({ length: shown }, (_, i) => jsx('div', {
        className: 'hw-pop',
        style: { width: u(4.2), height: u(4.2), borderRadius: 99, background: tint, ...delay(120 + i * 45) }
      }, i)),
      count > shown ? jsx('div', { className: 'hw-mono', style: { color: c.soft, fontSize: u(2.6), alignSelf: 'center' }, children: `+${count - shown}` }) : null
    ]
  })
}

function seedOf(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

const SIGIL = { hub: 6, tip: 31, ring: 38 }
const HUB_ORIGIN = { transformBox: 'view-box', transformOrigin: '50px 50px' }

function sigilShape(data) {
  const calendar = data.calendar || {}
  const hourly = calendar.hourly || []
  const weekday = calendar.weekday || []
  const monthly = calendar.monthly || []
  const lead = (data.models && data.models.top && data.models.top[0]) || {}
  const seed = seedOf([
    data.year, data.totals.messages, data.totals.sessions, data.totals.tokens,
    data.streak.longest, data.archetype.name, lead.model || '', (data.agents || []).length
  ].join('|'))
  const step = (Math.PI * 2) / 24
  const peakHour = Math.max(1, ...hourly)
  const peakMonth = Math.max(1, ...monthly)
  const busiest = weekday.indexOf(Math.max(...weekday, 0))
  const sides = [3, 4, 6][(seed >>> 9) % 3]
  const turn = (seed >>> 13) % (12 / sides)
  return {
    seed,
    step,
    sides,
    skip: busiest === 0 || busiest === 6 ? 2 : 1,
    petals: Array.from({ length: 24 }, (_, i) => ({
      angle: -Math.PI / 2 + i * step,
      reach: 0.12 + 0.88 * Math.sqrt((hourly[i] || 0) / peakHour)
    })),
    nodes: Array.from({ length: 12 }, (_, i) => ({
      angle: -Math.PI / 2 + i * 2 * step,
      petal: i * 2,
      size: Math.sqrt((monthly[i] || 0) / peakMonth)
    })),
    corners: Array.from({ length: sides }, (_, i) => -Math.PI / 2 + (turn + (i * 12) / sides) * 2 * step)
  }
}

function sigilLoops(shape) {
  const count = shape.nodes.length
  const loops = []
  for (let start = 0; start < shape.skip; start++) {
    const loop = []
    for (let at = start; !loop.includes(at); at = (at + shape.skip) % count) loop.push(at)
    loops.push(loop)
  }
  return loops
}

function sigilPetal(shape, petal) {
  const half = shape.step / 2
  const lean = shape.step * 0.42
  const tip = SIGIL.hub + (SIGIL.tip - SIGIL.hub) * petal.reach
  const pull = (tip - 0.25 * SIGIL.hub * Math.cos(half)) / (0.75 * Math.cos(lean))
  return { tip, controls: [[petal.angle - lean, pull], [petal.angle + lean, pull]], end: [petal.angle + half, SIGIL.hub] }
}

function sigilNodeRadius(node) {
  return 0.8 + node.size * 1.3
}

function sigilSpoke(shape, node) {
  return [sigilPetal(shape, shape.petals[node.petal]).tip + 1.2, SIGIL.ring - sigilNodeRadius(node) - 0.8]
}

function traceSigil(pen, shape, cx, cy, k) {
  const at = ([angle, r]) => [cx + Math.cos(angle) * r * k, cy + Math.sin(angle) * r * k]
  const start = at([shape.petals[0].angle - shape.step / 2, SIGIL.hub])
  pen.moveTo(start[0], start[1])
  shape.petals.forEach(petal => {
    const { controls, end } = sigilPetal(shape, petal)
    const [a, b, e] = [at(controls[0]), at(controls[1]), at(end)]
    pen.bezierCurveTo(a[0], a[1], b[0], b[1], e[0], e[1])
  })
  pen.closePath()
}

function sigilPath(shape, cx, cy, k) {
  const parts = []
  const n = value => value.toFixed(2)
  traceSigil({
    moveTo: (x, y) => parts.push(`M${n(x)} ${n(y)}`),
    bezierCurveTo: (ax, ay, bx, by, x, y) => parts.push(`C${n(ax)} ${n(ay)} ${n(bx)} ${n(by)} ${n(x)} ${n(y)}`),
    closePath: () => parts.push('Z')
  }, shape, cx, cy, k)
  return parts.join('')
}

function polar(cx, cy, angle, r) {
  return [cx + Math.cos(angle) * r, cy + Math.sin(angle) * r]
}

function Sigil({ c, data, size = '100%', draw = true, ms = 0 }) {
  const shape = sigilShape(data)
  const path = sigilPath(shape, 50, 50, 1)
  const points = list => list.map(point => point.map(v => v.toFixed(2)).join(',')).join(' ')
  const dots = shape.nodes.map(node => polar(50, 50, node.angle, SIGIL.ring))
  return jsxs('svg', {
    viewBox: '0 0 100 100',
    role: 'img',
    'aria-label': 'Your Hermes sigil, drawn from the hours, months and days you worked',
    style: { width: size, height: size, overflow: 'visible', display: 'block' },
    children: [
      jsx('circle', { cx: 50, cy: 50, r: SIGIL.ring, fill: 'none', stroke: c.faint, strokeWidth: 0.3 }),
      ...sigilLoops(shape).map((loop, i) => jsx('polygon', { points: points(loop.map(at => dots[at])), fill: 'none', stroke: c.chips[1], strokeOpacity: 0.5, strokeWidth: 0.35, strokeLinejoin: 'round', className: 'hw-fade', style: delay(ms + 900 + i * 80) }, `l${i}`)),
      ...shape.nodes.map((node, i) => {
        const [from, to] = sigilSpoke(shape, node)
        const [x1, y1] = polar(50, 50, node.angle, from)
        const [x2, y2] = polar(50, 50, node.angle, to)
        return jsx('line', { x1, y1, x2, y2, stroke: c.soft, strokeOpacity: 0.55, strokeWidth: 0.35, strokeLinecap: 'round', className: 'hw-fade', style: delay(ms + 600 + i * 40) }, `s${i}`)
      }),
      jsx('path', { d: path, fill: rgba(c.accent, c.light ? 0.14 : 0.2), stroke: 'none', className: 'hw-fade', style: delay(ms + 500) }),
      jsx('path', { d: path, fill: 'none', stroke: c.accent, strokeWidth: 0.5, strokeLinejoin: 'round', pathLength: 1, className: draw ? 'hw-draw' : undefined, style: delay(ms) }),
      jsx('circle', { cx: 50, cy: 50, r: SIGIL.hub, fill: rgba(c.deep, 0.6), stroke: c.ink, strokeWidth: 0.45, className: 'hw-pop', style: { ...HUB_ORIGIN, ...delay(ms + 1200) } }),
      jsx('polygon', { points: points(shape.corners.map(angle => polar(50, 50, angle, SIGIL.hub))), fill: 'none', stroke: c.ink, strokeWidth: 0.45, strokeLinejoin: 'round', className: 'hw-pop', style: { ...HUB_ORIGIN, ...delay(ms + 1250) } }),
      jsx('circle', { cx: 50, cy: 50, r: 1.2, fill: c.ink, className: 'hw-pop', style: { ...HUB_ORIGIN, ...delay(ms + 1300) } }),
      ...shape.nodes.map((node, i) => jsx('circle', {
        cx: dots[i][0], cy: dots[i][1], r: sigilNodeRadius(node), fill: c.chips[1], stroke: c.deep, strokeWidth: 0.6,
        className: 'hw-pop', style: { transformBox: 'fill-box', transformOrigin: 'center', ...delay(ms + 900 + i * 50) }
      }, `d${i}`))
    ]
  })
}

function paintSigil(ctx, c, data, cx, cy, radius, alpha = 1) {
  const shape = sigilShape(data)
  const k = radius / 40
  const at = (angle, r) => polar(cx, cy, angle, r * k)
  const dots = shape.nodes.map(node => at(node.angle, SIGIL.ring))
  const outline = list => {
    ctx.beginPath()
    list.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)))
    ctx.closePath()
  }
  ctx.save()
  ctx.globalAlpha = alpha
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'
  ctx.strokeStyle = rgba(c.ink, 0.16)
  ctx.lineWidth = Math.max(1, 0.3 * k)
  ctx.beginPath()
  ctx.arc(cx, cy, SIGIL.ring * k, 0, Math.PI * 2)
  ctx.stroke()
  ctx.strokeStyle = rgba(c.chips[1], 0.5)
  ctx.lineWidth = Math.max(1, 0.35 * k)
  sigilLoops(shape).forEach(loop => {
    outline(loop.map(i => dots[i]))
    ctx.stroke()
  })
  ctx.strokeStyle = rgba(c.ink, 0.3)
  shape.nodes.forEach(node => {
    const [from, to] = sigilSpoke(shape, node)
    const [x1, y1] = at(node.angle, from)
    const [x2, y2] = at(node.angle, to)
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    ctx.lineTo(x2, y2)
    ctx.stroke()
  })
  ctx.beginPath()
  traceSigil(ctx, shape, cx, cy, k)
  ctx.fillStyle = rgba(c.accent, c.light ? 0.14 : 0.2)
  ctx.fill()
  ctx.strokeStyle = c.accent
  ctx.lineWidth = Math.max(1, 0.5 * k)
  ctx.stroke()
  ctx.fillStyle = rgba(c.deep, 0.6)
  ctx.strokeStyle = c.ink
  ctx.lineWidth = Math.max(1, 0.45 * k)
  ctx.beginPath()
  ctx.arc(cx, cy, SIGIL.hub * k, 0, Math.PI * 2)
  ctx.fill()
  ctx.stroke()
  outline(shape.corners.map(angle => at(angle, SIGIL.hub)))
  ctx.stroke()
  ctx.fillStyle = c.ink
  ctx.beginPath()
  ctx.arc(cx, cy, 1.2 * k, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = c.chips[1]
  ctx.strokeStyle = c.deep
  ctx.lineWidth = 0.6 * k
  shape.nodes.forEach((node, i) => {
    ctx.beginPath()
    ctx.arc(dots[i][0], dots[i][1], sigilNodeRadius(node) * k, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
  })
  ctx.restore()
}

function IntroSlide({ c, data, pointer }) {
  const year = String(data.year)
  const source = useAsciiSource(() => textSource(year), year)
  return jsxs('div', {
    className: 'hw-slide',
    style: { justifyContent: 'flex-end' },
    children: [
      jsx(Rays, { c, y: 112, opacity: 0.3 }),
      jsx(Watermark, { c, top: '18%' }),
      jsx(Eyebrow, { c, children: `Hermes Wrapped${agentNote(data) ? ` · ${agentNote(data)}` : ''}` }),
      textured(c)
        ? jsx('div', { className: 'hw-pop', style: { marginTop: u(2), marginLeft: u(-1.5), marginRight: u(-1.5), ...delay(120) }, children: jsx(AsciiArt, { c, source, cols: 58, aspect: 2.15, pointer, reveal: 1500, label: year }) })
        : jsx(Big, { c, size: 40, ms: 120, style: { marginTop: u(2) }, fit: year, children: year }),
      jsx(Line, { c, ms: 380, style: { fontSize: u(5.2), marginTop: u(3) }, children: 'Your year with Hermes Agent.' }),
      jsx(Line, { c, ms: 560, soft: true, style: { marginTop: u(1.5) }, children: data.complete ? 'The whole year, read on this machine.' : `So far, through ${niceDate(data.generated_on)}. Read on this machine, never uploaded.` }),
      jsx('div', { className: 'hw-eyebrow hw-pulse', style: { color: c.accent, marginTop: u(9) }, children: 'Tap to begin  →' })
    ]
  })
}

function MessagesSlide({ c, data }) {
  const change = growth(data)
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Rings, { c }),
      jsx(Eyebrow, { c, children: 'Conversations' }),
      jsxs(Stage, {
        children: [
          jsx(Line, { c, ms: 150, style: { fontSize: u(4.6) }, children: 'You and Hermes traded' }),
          jsx(Big, { c, size: 27, ms: 250, style: { marginTop: u(2), color: c.accent }, fit: fmt(data.totals.messages), children: jsx(CountUp, { value: data.totals.messages }) }),
          jsx(Line, { c, ms: 450, style: { fontSize: u(4.6) }, children: 'messages this year.' }),
          jsx(YearLine, { c, daily: data.calendar.daily || [], start: data.calendar.start })
        ]
      }),
      jsxs('div', {
        style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: u(2.4) },
        children: [
          jsx(StatTile, { c, label: 'Sessions', value: fmt(data.totals.sessions), ms: 600 }),
          jsx(StatTile, { c, label: 'Active days', value: fmt(data.totals.active_days), ms: 700 }),
          jsx(StatTile, { c, label: 'Tokens', value: compact(data.totals.tokens), ms: 800 }),
          jsx(StatTile, {
            c,
            label: change == null ? 'You sent' : `vs ${data.year - 1}`,
            value: change == null ? compact(data.totals.user_messages) : `${change >= 0 ? '+' : ''}${change}%`,
            tint: change == null ? undefined : c.chips[1],
            ms: 900
          })
        ]
      })
    ]
  })
}

function CalendarSlide({ c, data }) {
  const peakDay = data.peaks.day
  const month = data.peaks.month
  const daily = data.calendar.daily
  const max = Math.max(1, ...data.calendar.monthly)
  const firstDay = daily.findIndex(Boolean)
  const span = firstDay < 0 ? 0 : daily.length - firstDay
  const active = data.totals.active_days || daily.filter(Boolean).length
  const perDay = active ? data.totals.messages / active : 0
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Eyebrow, { c, children: `${data.year} in pixels` }),
      jsx(Big, { c, size: 15, ms: 120, style: { marginTop: u(6) }, fit: month ? month.name : '—', children: month ? month.name : '—' }),
      jsx(Line, { c, ms: 260, soft: true, children: month ? `was your biggest month, with ${plural(month.messages, 'message')}.` : '' }),
      jsx('div', {
        style: { display: 'flex', alignItems: 'flex-end', gap: u(1.2), flex: '1 1 auto', minHeight: u(18), maxHeight: u(46), marginTop: u(6) },
        children: data.calendar.monthly.map((value, i) => jsxs('div', {
          style: { flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: u(1), height: '100%', justifyContent: 'flex-end' },
          children: [
            jsx('div', {
              className: 'hw-rise-up',
              style: {
                width: '100%', height: `${Math.max(3, (value / max) * 100)}%`, borderRadius: u(0.8),
                background: month && i === month.index ? c.accent : c.faint, ...delay(200 + i * 60)
              }
            }),
            jsx('div', { className: 'hw-mono', style: { fontSize: u(1.9), color: c.soft }, children: MONTH_SHORT[i][0] })
          ]
        }, i))
      }),
      jsx(YearGrid, { c, data, style: { marginTop: u(6) } }),
      jsx('div', {
        style: { marginTop: 'auto', paddingTop: u(4), display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: u(2) },
        children: [
          jsx(StatTile, { c, label: 'Days active', value: fmt(active), sub: span ? `of ${fmt(span)} since day one` : '', tint: c.accent, ms: 700 }, 'active'),
          jsx(StatTile, { c, label: 'Busiest day', value: peakDay ? niceDate(peakDay.date) : '—', sub: peakDay ? plural(peakDay.messages, 'message') : '', tint: c.chips[1], ms: 790 }, 'busiest'),
          jsx(StatTile, { c, label: 'Daily average', value: fmt(perDay), sub: 'on days you showed up', tint: c.chips[2], ms: 880 }, 'average')
        ]
      })
    ]
  })
}

function RhythmSlide({ c, data }) {
  const p = data.peaks
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Eyebrow, { c, children: 'Your rhythm' }),
      jsx(Big, { c, size: 15.5, ms: 120, style: { marginTop: u(6) }, fit: p.chronotype.label, children: p.chronotype.label }),
      jsx(Line, { c, ms: 260, soft: true, children: `${Math.round(p.chronotype.share * 100)}% of your messages landed ${CHRONO_PHRASES[p.chronotype.key] || 'in that window'}.` }),
      jsx('div', { style: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: u(40), padding: `${u(3)} 0` }, children: jsx(Clock, { c, hourly: data.calendar.hourly, peak: p.hour ? p.hour.hour : null, chronotype: p.chronotype.key }) }),
      data.calendar.weekday ? jsx(WeekStrip, { c, weekday: data.calendar.weekday, favourite: p.weekday ? p.weekday.index : -1 }) : null,
      jsxs('div', {
        style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: u(2.4), marginTop: u(4) },
        children: [
          jsx(StatTile, { c, label: 'Peak hour', value: p.hour ? p.hour.label : '—', tint: c.accent, ms: 500 }),
          jsx(StatTile, { c, label: 'Favourite day', value: p.weekday ? p.weekday.name.slice(0, 3) : '—', sub: p.weekday ? p.weekday.name : '', ms: 620 })
        ]
      })
    ]
  })
}

function StreakSlide({ c, data }) {
  const s = data.streak
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Rays, { c, x: 100, y: 0, opacity: 0.16 }),
      jsx(Eyebrow, { c, children: 'Streak' }),
      jsxs(Stage, {
        children: [
          jsx(Big, { c, size: 52, ms: 120, style: { color: c.accent }, fit: fmt(s.longest), children: jsx(CountUp, { value: s.longest, duration: 900 }) }),
          jsx(Line, { c, ms: 260, style: { fontSize: u(5) }, children: s.longest === 1 ? 'day in a row, your longest run.' : 'days in a row, your longest run.' }),
          s.start ? jsx(Line, { c, ms: 380, soft: true, children: `${niceDate(s.start)} to ${niceDate(s.end)}. No day off.` }) : null,
          jsx('div', { style: { marginTop: u(7) }, children: jsx(Dots, { c, count: s.longest, tint: c.chips[0] }) }),
        ]
      }),
      jsxs('div', {
        style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: u(2.4) },
        children: [
          jsx(StatTile, { c, label: 'Active days', value: fmt(data.totals.active_days), sub: `of ${data.calendar.daily.length}`, ms: 700 }),
          jsx(StatTile, { c, label: 'Current streak', value: `${s.current}d`, sub: s.current ? 'still going' : 'start a new one today', ms: 800 })
        ]
      })
    ]
  })
}

function ModelsSlide({ c, data }) {
  const top = data.models.top
  const lead = top[0]
  const mind = fitOrWrap(lead ? lead.model : '—', 14, 7, 86)
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Eyebrow, { c, children: 'Minds' }),
      jsxs(Stage, {
        children: [
          jsx(Line, { c, ms: 120, style: { fontSize: u(4.6) }, children: `You talked to ${plural(data.models.distinct, 'model')}. Your favourite:` }),
          jsx(Big, { c, size: 14, ms: 240, style: { marginTop: u(3), color: c.accent, ...mind.style }, children: mind.text }),
          lead ? jsx(Line, { c, ms: 360, soft: true, children: `${Math.round(lead.share * 100)}% of your tokens${lead.provider ? ` via ${lead.provider}` : ''}.` }) : null,
        ]
      }),
      jsx('div', {
        style: { display: 'flex', flexDirection: 'column', gap: u(3.2) },
        children: top.map((row, i) => jsxs('div', {
          className: 'hw-rise',
          style: { display: 'flex', flexDirection: 'column', gap: u(1.2), ...delay(450 + i * 110) },
          children: [
            jsxs('div', {
              style: { display: 'flex', justifyContent: 'space-between', gap: u(2) },
              children: [
                jsx('span', { className: 'hw-mono', style: { color: c.ink, fontSize: u(2.8), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: row.model }),
                jsx('span', { className: 'hw-mono', style: { color: c.soft, fontSize: u(2.8) }, children: `${Math.round(row.share * 100)}%` })
              ]
            }),
            jsx(Bar, { c, share: row.share / (lead.share || 1), tint: c.chips[i % c.chips.length], ms: 500 + i * 110 })
          ]
        }, row.model + row.provider))
      })
    ]
  })
}

function ToolsSlide({ c, data }) {
  const top = data.tools.top
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Eyebrow, { c, children: 'Tools of the trade' }),
      jsxs(Stage, {
        children: [
          jsx(Line, { c, ms: 120, style: { fontSize: u(4.6) }, children: 'Hermes reached for its tools' }),
          jsx(Big, { c, size: 24, ms: 240, style: { marginTop: u(2), color: c.accent }, fit: fmt(data.tools.calls), children: jsx(CountUp, { value: data.tools.calls }) }),
          jsx(Line, { c, ms: 360, style: { fontSize: u(4.6) }, children: 'times on your behalf.' }),
        ]
      }),
      jsx('div', {
        style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: u(2.4) },
        children: top.slice(0, 6).map((row, i) => jsx(StatTile, {
          c,
          label: row.name.replace(/_/g, ' '),
          value: compact(row.calls),
          tint: c.chips[i % c.chips.length],
          ms: 450 + i * 90
        }, row.name))
      }),
      data.tools.distinct > 6 ? jsx(Line, { c, ms: 1000, soft: true, style: { marginTop: u(2) }, children: `Plus ${plural(data.tools.distinct - 6, 'other tool')}.` }) : null
    ]
  })
}

function ShippingSlide({ c, data }) {
  const s = data.shipping
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Rays, { c, x: 50, y: -10, opacity: 0.18 }),
      jsx(Eyebrow, { c, children: 'Ship it' }),
      jsx(Big, { c, size: 33, ms: 120, style: { marginTop: u(8), color: c.accent }, fit: fmt(s.pushes), children: jsx(CountUp, { value: s.pushes }) }),
      jsx(Line, { c, ms: 260, style: { fontSize: u(5) }, children: s.pushes === 1 ? 'push to git. Just the one.' : 'pushes to git. Main never stood a chance.' }),
      jsxs('div', {
        style: { marginTop: 'auto', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: u(2.4) },
        children: [
          jsx(StatTile, { c, label: 'Commits', value: fmt(s.commits), tint: c.chips[1], ms: 400 }),
          jsx(StatTile, { c, label: 'PRs opened', value: fmt(s.prs), tint: c.chips[2], ms: 480 }),
          jsx(StatTile, { c, label: 'Test runs', value: fmt(s.tests), tint: c.chips[3], ms: 560 }),
          jsx(StatTile, { c, label: 'Installs', value: fmt(s.installs), tint: c.chips[4], ms: 640 }),
          jsx(StatTile, { c, label: 'rm -rf survived', value: fmt(s.rm_rf), ms: 720 }),
          jsx(StatTile, { c, label: 'Commands', value: compact(s.commands), sub: s.sudo ? `${fmt(s.sudo)} with sudo` : undefined, ms: 800 })
        ]
      })
    ]
  })
}

function AgenticSlide({ c, data }) {
  const a = data.agentic
  const tiles = [
    ['Agents delegated', a.delegations],
    ['Skills written', a.skills_written],
    ['Skills used', a.skills_used],
    ['Memories saved', a.memories],
    ['Web searches', a.searches],
    ['Browser actions', a.browser],
    ['Images made', a.images],
    ['Code runs', a.code_runs]
  ].filter(([, value]) => value > 0).slice(0, 6)
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Eyebrow, { c, children: 'The agent grew' }),
      jsx(Big, { c, size: 12.5, ms: 120, style: { marginTop: u(8) }, children: 'The agent that grows with you' }),
      jsx(Line, { c, ms: 300, soft: true, style: { marginTop: u(3) }, children: 'Hermes learned, remembered and sent out help on its own.' }),
      jsx('div', {
        style: { marginTop: 'auto', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: u(2.4) },
        children: tiles.map(([label, value], i) => jsx(StatTile, { c, label, value: compact(value), tint: c.chips[i % c.chips.length], ms: 420 + i * 90 }, label))
      })
    ]
  })
}

function moodLead(mood) {
  const mad = mood.mad || 0
  const thanks = mood.thanks || 0
  if (thanks && !(mad >= 3 && mad >= thanks)) {
    return { tone: 'kind', label: 'You thanked Hermes', value: thanks, note: mad ? `and lost your cool ${plural(mad, 'time', 'times')}` : 'and never once lost your cool' }
  }
  return { tone: 'mad', label: 'You got mad at Hermes', value: mad, note: thanks ? `and thanked it ${plural(thanks, 'time', 'times')}` : 'and never once said thanks' }
}

function MoodSide({ c, label, value, phrase, empty, tint, ms }) {
  return jsxs('div', {
    style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: u(1.2), padding: u(3), borderRadius: u(3), background: rgba(c.ink, 0.05), boxShadow: `inset 0 0 0 1px ${rgba(tint, 0.35)}` },
    children: [
      jsx('div', { className: 'hw-eyebrow hw-fade', style: { color: c.soft, fontSize: u(2.4), ...delay(ms) }, children: label }),
      jsx(Big, { c, size: 15, ms: ms + 80, room: 36, style: { color: tint }, fit: `${fmt(value)}×`, children: jsxs('span', { children: [jsx(CountUp, { value }), '×'] }) }),
      jsx('div', {
        className: 'hw-body hw-fade',
        style: { fontSize: u(3), color: phrase ? c.ink : c.soft, overflowWrap: 'anywhere', ...delay(ms + 220) },
        children: phrase ? `“${phrase}”` : empty
      }),
      phrase ? jsx('div', { className: 'hw-mono hw-fade', style: { fontSize: u(2.1), color: c.soft, ...delay(ms + 280) }, children: 'your go-to' }) : null
    ]
  })
}

function MoodSlide({ c, data }) {
  const m = data.mood
  const user = Math.max(1, data.totals.user_messages)
  const fury = Math.min(1, (m.mad / user) / 0.08)
  const lead = moodLead(m)
  const heat = c.chips[3] === c.ink ? c.accent : c.chips[3]
  const kind = c.chips[0] === c.ink ? c.accent : c.chips[0]
  const line = lead.tone === 'kind'
    ? (m.mad ? 'More thank yous than meltdowns. Hermes noticed.' : 'Not one meltdown all year. Saint-like patience.')
    : (m.mad_peak_day ? `Peak fury: ${niceDate(m.mad_peak_day)}. It kept working anyway.` : 'It kept working anyway.')
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Eyebrow, { c, children: 'Feelings' }),
      jsxs('div', {
        style: { flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: u(4), padding: `${u(3)} 0` },
        children: [
          jsx(Line, { c, ms: 120, style: { fontSize: u(4.6) }, children: 'How you talked to Hermes' }),
          jsxs('div', {
            style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: u(2.4) },
            children: [
              jsx(MoodSide, { c, label: 'Thanked it', value: m.thanks || 0, phrase: m.thanks_phrase, empty: 'Not once. Ouch.', tint: kind, ms: 240 }),
              jsx(MoodSide, { c, label: 'Got mad at it', value: m.mad || 0, phrase: m.mad_phrase, empty: m.mad ? 'All caps, no words.' : 'Zen all year.', tint: heat, ms: 360 })
            ]
          }),
          jsx(Line, { c, ms: 480, soft: true, children: line }),
          jsxs('div', {
            className: 'hw-rise',
            style: { display: 'flex', flexDirection: 'column', gap: u(1.6), ...delay(560) },
            children: [
              jsxs('div', { className: 'hw-mono', style: { display: 'flex', justifyContent: 'space-between', fontSize: u(2.4), color: c.soft }, children: [jsx('span', { children: 'Zen' }), jsx('span', { children: 'Fury meter' }), jsx('span', { children: 'Storm' })] }),
              jsx(Bar, { c, share: fury || 0.02, tint: heat, ms: 600 })
            ]
          })
        ]
      }),
      jsxs('div', {
        style: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: u(2.4) },
        children: [
          jsx(StatTile, { c, label: 'Pleases', value: fmt(m.please), tint: c.chips[1], ms: 680 }),
          jsx(StatTile, { c, label: 'Compliments', value: fmt(m.love), tint: c.chips[2], ms: 760 }),
          jsx(StatTile, { c, label: m.top_emoji ? 'Top emoji' : 'Apologies', value: m.top_emoji || fmt(m.sorry), ms: 840 })
        ]
      })
    ]
  })
}

function WordsSlide({ c, data }) {
  const w = data.words
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Watermark, { c, text: 'PROMPTS', top: '40%' }),
      jsx(Eyebrow, { c, children: 'In your words' }),
      jsxs(Stage, {
        children: [
          jsx(Line, { c, ms: 120, style: { fontSize: u(4.6) }, children: 'You wrote' }),
          jsx(Big, { c, size: 26, ms: 240, style: { marginTop: u(2), color: c.accent }, fit: fmt(w.total), children: jsx(CountUp, { value: w.total }) }),
          jsx(Line, { c, ms: 360, style: { fontSize: u(4.6) }, children: 'words to Hermes.' }),
          jsx(Line, { c, ms: 480, soft: true, style: { marginTop: u(2) }, children: w.novels >= 1 ? `That is ${w.novels} novels' worth.` : `That is ${Math.max(1, Math.round(w.novels * 100))}% of a novel.` }),
        ]
      }),
      jsxs('div', {
        style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: u(2.4) },
        children: [
          jsx(StatTile, { c, label: 'Questions asked', value: fmt(data.mood.questions), tint: c.chips[1], ms: 600 }),
          jsx(StatTile, { c, label: 'Longest message', value: `${fmt(w.longest_message)}`, sub: 'words', tint: c.chips[2], ms: 680 }),
          jsx(StatTile, { c, label: '"Keep going"', value: fmt(data.mood.keep_going), tint: c.chips[3], ms: 760 }),
          jsx(StatTile, { c, label: 'Said "Hermes"', value: fmt(data.mood.hermes), tint: c.chips[4], ms: 840 })
        ]
      })
    ]
  })
}

function ProjectsSlide({ c, data }) {
  const [lead, ...rest] = data.projects.top
  const most = Math.max(1, lead.messages)
  const hero = fitOrWrap(lead.name, 11, 5.5, 79)
  const share = data.totals.messages ? Math.round((lead.messages / data.totals.messages) * 100) : 0
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Eyebrow, { c, children: 'Where you built' }),
      jsx(Line, { c, ms: 120, style: { marginTop: u(8), fontSize: u(4.6) }, children: `${plural(data.projects.distinct, 'repository', 'repositories')} this year.` }),
      jsx(Line, { c, ms: 200, soft: true, style: { fontSize: u(3.2) }, children: 'Ranked by how much you and Hermes talked.' }),
      jsxs('div', {
        style: { flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: u(9), paddingTop: u(4) },
        children: [
      jsxs('div', {
        className: 'hw-rise',
        style: {
          background: c.tile, border: `1px solid ${c.faint}`, borderRadius: u(2.4), padding: `${u(5)} ${u(3.4)}`,
          display: 'flex', flexDirection: 'column', gap: u(2.4), containerType: 'inline-size', ...delay(280)
        },
        children: [
          jsx('div', { className: 'hw-eyebrow', style: { color: c.accent, fontSize: u(2.2) }, children: '#1 · Home base' }),
          jsx('div', { className: 'hw-display hw-pop', style: { color: c.ink, lineHeight: 1, ...hero.style, ...delay(360) }, children: hero.text }),
          jsx(Bar, { c, share: 1, tint: c.accent, ms: 420 }),
          jsx('div', { className: 'hw-mono', style: { color: c.soft, fontSize: u(2.5) }, children: [plural(lead.messages, 'message'), plural(lead.sessions, 'chat'), share ? `${share}% of your year` : ''].filter(Boolean).join(' · ') })
        ]
      }),
      rest.length ? jsx('div', {
        style: { display: 'flex', flexDirection: 'column', gap: u(5) },
        children: rest.map((row, i) => jsxs('div', {
          className: 'hw-rise',
          style: { display: 'flex', flexDirection: 'column', gap: u(1.2), ...delay(520 + i * 120) },
          children: [
            jsxs('div', {
              style: { display: 'flex', alignItems: 'baseline', gap: u(2.4) },
              children: [
                jsx('span', { className: 'hw-mono', style: { color: c.chips[(i + 1) % c.chips.length], fontSize: u(2.6), flex: 'none' }, children: `#${i + 2}` }),
                jsx('span', { style: { fontFamily: SANS_FONT, fontWeight: 600, color: c.ink, fontSize: u(4.8), lineHeight: 1.2, flex: 1, minWidth: 0, overflowWrap: 'anywhere' }, children: breakable(row.name) }),
                jsx('span', { className: 'hw-mono', style: { color: c.soft, fontSize: u(2.4), flex: 'none', whiteSpace: 'nowrap' }, children: `${compact(row.messages)} msgs` })
              ]
            }),
            jsx(Bar, { c, share: row.messages / most, tint: c.chips[(i + 1) % c.chips.length], ms: 600 + i * 120 })
          ]
        }, row.name))
      }) : null
        ]
      })
    ]
  })
}

function MomentsSlide({ c, data }) {
  const m = data.moments
  const stretch = m.longest_stretch
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Eyebrow, { c, children: 'Moments' }),
      jsx(Line, { c, ms: 120, style: { marginTop: u(8), fontSize: u(4.6) }, children: 'Your longest stretch without a break' }),
      jsx(Big, { c, size: 22, ms: 240, style: { marginTop: u(2), color: c.accent }, fit: stretch ? stretch.label : '—', children: stretch ? stretch.label : '—' }),
      stretch ? jsx(Line, { c, ms: 360, soft: true, children: `${niceDate(stretch.date)}${stretch.title ? `, on “${stretch.title}”` : ''}.` }) : null,
      jsxs('div', {
        style: { marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: u(2.4) },
        children: [
          m.first ? jsx(StatTile, { c, label: `First chat of ${data.year}`, value: niceDate(m.first.date), sub: m.first.title || undefined, tint: c.chips[1], ms: 500 }) : null,
          m.busiest_session ? jsx(StatTile, { c, label: 'Biggest single chat', value: plural(m.busiest_session.messages, 'message'), sub: m.busiest_session.title || undefined, tint: c.chips[2], ms: 600 }) : null,
          m.rewinds ? jsx(StatTile, { c, label: 'Times you rewound Hermes', value: fmt(m.rewinds), sub: 'second chances given', tint: c.chips[3], ms: 700 }) : null
        ]
      })
    ]
  })
}

function ArchetypeSlide({ c, data }) {
  const a = data.archetype
  return jsxs('div', {
    className: 'hw-slide',
    style: { justifyContent: 'center', textAlign: 'center', alignItems: 'center' },
    children: [
      jsx(Rays, { c, y: 50, opacity: 0.28, count: 64 }),
      jsx(Rings, { c, opacity: 0.18 }),
      jsx('div', { style: { position: 'absolute', top: `calc(var(--u) * 7 + 58px)`, left: 0, right: 0, display: 'flex', justifyContent: 'center' }, children: jsx(Eyebrow, { c, children: 'Your archetype' }) }),
      jsx(Line, { c, ms: 200, soft: true, style: { fontSize: u(4.4) }, children: 'This year you were' }),
      jsx(Big, { c, size: a.name.length > 14 ? 13 : 16, ms: 450, style: { marginTop: u(3), color: c.accent }, children: a.name }),
      jsx(Line, { c, ms: 800, style: { marginTop: u(4), maxWidth: u(70), fontSize: u(4.2) }, children: a.tagline }),
      a.runners_up && a.runners_up.length ? jsx(Line, { c, ms: 1100, soft: true, style: { marginTop: u(6), fontSize: u(3) }, children: `With a streak of ${a.runners_up.join(' and ')}.` }) : null
    ]
  })
}

const PEAK = { width: 120, height: 130, summit: [60, 10], base: 120, rise: 104, spread: 56 }
const PEAK_RIDGE = '0,130 22,84 30,92 60,10 86,70 96,62 120,130'
const PEAK_RANGE = '0,130 0,98 14,80 26,90 44,52 54,64 60,58 78,34 92,58 104,48 120,72 120,130'
const PEAK_SNOW = '60,10 68.7,30 65.4,27.2 62.2,31 58.4,27.6 55.4,30.6 52.7,30'
const PEAK_STARS = [[47, 8, 1.3, 2600], [76, 4, 1, 3000], [86, 18, 0.8, 3400], [36, 22, 0.9, 3800]]

function ascentPoints(count) {
  const [sx, sy] = PEAK.summit
  return Array.from({ length: count }, (_, i) => {
    const last = i === count - 1
    const y = last ? sy + 6 : PEAK.base - (i / (count - 1)) * PEAK.rise
    const half = (PEAK.spread * (y - sy)) / (PEAK.base + 8 - sy)
    const side = last ? 0 : i % 2 === 0 ? -1 : 1
    return [sx + side * half * 0.5, y, side]
  })
}

function smoothTrail(points) {
  if (points.length < 2) return ''
  const at = i => points[Math.max(0, Math.min(points.length - 1, i))]
  const parts = [`M${at(0)[0].toFixed(2)} ${at(0)[1].toFixed(2)}`]
  for (let i = 0; i < points.length - 1; i += 1) {
    const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)]
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6]
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6]
    parts.push(`C${c1[0].toFixed(2)} ${c1[1].toFixed(2)} ${c2[0].toFixed(2)} ${c2[1].toFixed(2)} ${p2[0].toFixed(2)} ${p2[1].toFixed(2)}`)
  }
  return parts.join('')
}

function trailSamples(points, per = 14) {
  if (points.length < 2) return points.map(([x, y]) => [x, y])
  const at = i => points[Math.max(0, Math.min(points.length - 1, i))]
  const out = [[at(0)[0], at(0)[1]]]
  for (let i = 0; i < points.length - 1; i += 1) {
    const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)]
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6]
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6]
    for (let step = 1; step <= per; step += 1) {
      const t = step / per
      const m = 1 - t
      out.push([0, 1].map(d => m * m * m * p1[d] + 3 * m * m * t * c1[d] + 3 * m * t * t * c2[d] + t * t * t * p2[d]))
    }
  }
  return out
}

function Star({ x, y, r, fill, ms }) {
  const d = `M${x} ${y - r * 2}Q${x} ${y} ${x + r * 2} ${y}Q${x} ${y} ${x} ${y + r * 2}Q${x} ${y} ${x - r * 2} ${y}Q${x} ${y} ${x} ${y - r * 2}Z`
  return jsx('path', { d, fill, className: 'hw-twinkle', style: { transformBox: 'fill-box', transformOrigin: 'center', animationDelay: `${ms}ms` } })
}

function Peak({ c, tiers, reached }) {
  const points = ascentPoints(tiers.length)
  const climbed = points.slice(0, reached + 1)
  const here = points[reached]
  const climbMs = 500 + reached * 260
  const flagAt = climbMs + 700
  const id = `hw-peak-${c.key}`
  return jsxs('svg', {
    viewBox: `0 0 ${PEAK.width} ${PEAK.height}`,
    preserveAspectRatio: 'xMidYMax meet',
    style: { width: '100%', height: '100%', overflow: 'visible', display: 'block' },
    children: [
      jsxs('defs', { children: [
        jsxs('linearGradient', { id, x1: 0, y1: 0, x2: 0, y2: 1, children: [
          jsx('stop', { offset: '0%', stopColor: c.accent, stopOpacity: 0.32 }),
          jsx('stop', { offset: '100%', stopColor: c.accent, stopOpacity: 0 })
        ] }),
        jsxs('radialGradient', { id: `${id}-glow`, children: [
          jsx('stop', { offset: '0%', stopColor: c.accent, stopOpacity: 0.45 }),
          jsx('stop', { offset: '100%', stopColor: c.accent, stopOpacity: 0 })
        ] })
      ] }),
      jsx('polygon', { points: PEAK_RANGE, fill: c.ink, fillOpacity: 0.06, className: 'hw-fade' }),
      jsx('circle', { cx: PEAK.summit[0], cy: PEAK.summit[1], r: 22, fill: `url(#${id}-glow)`, className: 'hw-pulse' }),
      jsx('polygon', { points: PEAK_RIDGE, fill: `url(#${id})`, stroke: c.accent, strokeOpacity: 0.4, strokeWidth: 0.4, strokeLinejoin: 'round', className: 'hw-rise', style: { transformBox: 'fill-box', transformOrigin: 'center bottom' } }),
      jsx('polygon', { points: PEAK_SNOW, fill: c.ink, fillOpacity: 0.5, strokeLinejoin: 'round', className: 'hw-fade', style: delay(700) }),
      ...PEAK_STARS.map(([x, y, r, ms]) => jsx(Star, { x, y, r, fill: c.accent, ms }, `${x}-${y}`)),
      jsx('path', { d: smoothTrail(points), fill: 'none', stroke: c.ink, strokeOpacity: 0.22, strokeWidth: 0.7, strokeDasharray: '1.4 2.2', strokeLinecap: 'round' }),
      climbed.length > 1 ? jsx('path', {
        d: smoothTrail(climbed), fill: 'none', stroke: c.accent, strokeWidth: 1.5, strokeLinecap: 'round', pathLength: 1,
        className: 'hw-draw', style: { animationDuration: `${climbMs}ms`, animationDelay: '300ms', filter: `drop-shadow(0 0 1.4px ${c.accent})` }
      }) : null,
      climbed.length > 1 ? jsx('circle', {
        r: 1.1, fill: c.ink, className: 'hw-spark',
        style: { offsetPath: `path('${smoothTrail(climbed)}')`, animationDelay: `${climbMs + 600}ms`, filter: `drop-shadow(0 0 1.6px ${c.accent})` }
      }) : null,
      ...points.map(([x, y, side], i) => {
        const current = i === reached
        const done = i < reached
        const label = tiers[i]
        const anchor = side < 0 ? 'end' : 'start'
        const lx = side < 0 ? x - 4.2 : x + 4.2
        const ly = side === 0 ? y + 1.3 : y + 1.3
        return jsxs('g', {
          className: 'hw-fade',
          style: { animationDelay: `${300 + Math.min(i, reached + 1) * 260}ms` },
          children: [
            current ? jsx('circle', { cx: x, cy: y, r: 5, fill: c.accent, fillOpacity: 0.18 }) : null,
            current ? jsx('circle', { cx: x, cy: y, r: 3.4, fill: 'none', stroke: c.accent, strokeWidth: 0.4, className: 'hw-ping', style: { transformBox: 'fill-box', transformOrigin: 'center' } }) : null,
            jsx('circle', {
              cx: x, cy: y, r: current ? 2.3 : 1.5,
              fill: current ? c.accent : done ? c.soft : c.bg,
              stroke: current || done ? 'none' : c.soft, strokeOpacity: 0.5, strokeWidth: 0.45
            }),
            jsx('text', {
              x: side === 0 ? x + 4.2 : lx, y: ly, textAnchor: side === 0 ? 'start' : anchor,
              fontFamily: MONO_FONT, fontSize: current ? 4.1 : 3.5, fontWeight: current ? 700 : 500, letterSpacing: 0.35,
              fill: current ? c.ink : done ? c.soft : c.ink, fillOpacity: current || done ? 1 : 0.3,
              children: label.toUpperCase()
            })
          ]
        }, label)
      }),
      jsxs('g', {
        className: 'hw-pop',
        style: { animationDelay: `${flagAt}ms`, transformBox: 'fill-box', transformOrigin: 'left bottom' },
        children: [
          jsx('line', { x1: here[0], y1: here[1] - 2, x2: here[0], y2: here[1] - 11, stroke: c.ink, strokeWidth: 0.55, strokeLinecap: 'round' }),
          jsx('path', { d: `M${here[0]} ${here[1] - 11}L${here[0] + 7} ${here[1] - 8.6}L${here[0]} ${here[1] - 6.2}Z`, fill: c.accent })
        ]
      })
    ]
  })
}

function AscentSlide({ c, data }) {
  const p = data.ascent
  const summit = !p.next_tier
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Eyebrow, { c, children: 'Your ascent' }),
      jsx(Line, { c, ms: 200, soft: true, style: { marginTop: u(4) }, children: summit ? 'You reached the summit.' : 'You climbed all the way to' }),
      jsx('div', {
        className: 'hw-display hw-pop hw-chroma',
        style: { color: c.accent, fontSize: fitSize(p.tier, 13), marginTop: u(1.4), ...delay(400) },
        children: p.tier
      }),
      jsx('div', {
        style: { flex: 1, minHeight: u(44), marginTop: u(4), position: 'relative', display: 'flex', flexDirection: 'column', justifyContent: 'center' },
        children: jsx('div', { style: { width: '100%', aspectRatio: `${PEAK.width} / ${PEAK.height}`, maxHeight: '100%' }, children: jsx(Peak, { c, tiers: p.tiers, reached: p.tier_index }) })
      }),
      jsxs('div', {
        style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: u(3), marginTop: u(3) },
        children: [
          jsx(Line, { c, ms: 1500, soft: true, style: { fontSize: u(3.2) }, children: summit ? 'Few ever get this high.' : `${p.next_at - p.score} more to ${p.next_tier}.` }),
          jsx('div', { className: 'hw-mono hw-rise', style: { color: c.soft, fontSize: u(2.4), letterSpacing: '.12em', whiteSpace: 'nowrap', ...delay(1600) }, children: `${p.score} / 100` })
        ]
      })
    ]
  })
}

function agentCount(data) {
  return (data.agents || []).length
}

function agentNote(data) {
  if (data.scope === 'agent' && data.agent) return data.agent
  const count = agentCount(data)
  return count > 1 ? `${count} agents` : ''
}

const SUPERLATIVES = [
  ['messages', 'Main character'],
  ['pushes', 'The shipper'],
  ['mad', 'Took the heat'],
  ['tokens', 'Deep thinker'],
  ['active_days', 'Most loyal'],
  ['tool_calls', 'Busiest hands']
]

function superlatives(agents) {
  const badges = {}
  for (const [field, label] of SUPERLATIVES) {
    const ranked = agents.filter(agent => (agent[field] || 0) > 0 && !badges[agent.name])
      .sort((a, b) => (b[field] || 0) - (a[field] || 0))
    if (ranked.length) badges[ranked[0].name] = label
  }
  return badges
}

function PantheonSlide({ c, data }) {
  const agents = data.agents || []
  const shown = agents.slice(0, 5)
  const badges = superlatives(agents)
  const lead = Math.max(1, ...agents.map(agent => agent.messages))
  return jsxs('div', {
    className: 'hw-slide',
    children: [
      jsx(Rings, { c, opacity: 0.12 }),
      jsx(Eyebrow, { c, children: 'Your pantheon' }),
      jsxs(Stage, {
        children: [
          jsx(Big, { c, size: 15, ms: 150, style: { marginTop: u(8) }, fit: `${agents.length} agents.`, children: `${agents.length} agents.` }),
          jsx(Line, { c, ms: 350, soft: true, style: { fontSize: u(4.2) }, children: 'One year. Every number here counts them all.' }),
        ]
      }),
      jsx('div', {
        style: { display: 'flex', flexDirection: 'column', gap: u(3.2) },
        children: shown.map((agent, i) => jsxs('div', {
          className: 'hw-rise',
          style: { display: 'flex', flexDirection: 'column', gap: u(1.1), ...delay(500 + i * 140) },
          children: [
            jsxs('div', {
              style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: u(2) },
              children: [
                jsxs('div', {
                  style: { display: 'flex', alignItems: 'baseline', gap: u(2), flex: 1, minWidth: 0, containerType: 'inline-size' },
                  children: [
                    jsx('span', { className: 'hw-mono', style: { color: c.accent, fontSize: u(2.6) }, children: String(i + 1).padStart(2, '0') }),
                    jsx('span', { className: 'hw-display', style: { fontSize: fitSize(agent.name, i ? 6.4 : 8, 84), color: i ? c.ink : c.accent, whiteSpace: 'nowrap' }, children: agent.name })
                  ]
                }),
                badges[agent.name] ? jsx('span', { className: 'hw-chip', style: { border: `1px solid ${c.faint}`, color: c.soft, fontSize: u(1.9), padding: `${u(0.6)} ${u(1.8)}`, whiteSpace: 'nowrap' }, children: badges[agent.name] }) : null
              ]
            }),
            jsx(Bar, { c, share: agent.messages / lead, tint: c.chips[i % c.chips.length], ms: 600 + i * 140 }),
            jsx('div', {
              className: 'hw-mono',
              style: { color: c.soft, fontSize: u(2.3), whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
              children: [
                `${fmt(agent.messages)} msgs`,
                `${Math.round((agent.share || 0) * 100)}%`,
                agent.pushes ? `${fmt(agent.pushes)} pushes` : `${fmt(agent.active_days)} days`,
                agent.top_model || ''
              ].filter(Boolean).join(' · ')
            })
          ]
        }, agent.name))
      }),
      agents.length > shown.length ? jsx(Line, { c, ms: 1300, soft: true, style: { marginTop: u(2.4), fontSize: u(2.8) }, children: `And ${agents.length - shown.length} more.` }) : null
    ]
  })
}

function SigilSlide({ c, data, pointer }) {
  const hour = data.peaks.hour
  const source = useAsciiSource(() => sigilSource(data), data)
  return jsxs('div', {
    className: 'hw-slide',
    style: { alignItems: 'center', textAlign: 'center' },
    children: [
      jsx(Rays, { c, y: 46, opacity: 0.14, count: 24 }),
      jsx('div', { style: { alignSelf: 'stretch' }, children: jsx(Eyebrow, { c, children: 'Your sigil' }) }),
      jsxs('div', {
        style: { position: 'relative', width: u(76), height: u(76), marginTop: u(6) },
        children: [
          textured(c) ? jsx('div', { style: { position: 'absolute', inset: u(-5), opacity: 0.7 }, children: jsx(AsciiArt, { c, source, cols: 64, aspect: 1, pointer, reveal: 1800, style: { height: '100%' } }) }) : null,
          jsx('div', { style: { position: 'relative', width: '100%', height: '100%' }, children: jsx(Sigil, { c, data, ms: 200 }) })
        ]
      }),
      jsx(Line, { c, ms: 1400, style: { marginTop: u(5), fontSize: u(4.6) }, children: 'Drawn from every hour you spent with Hermes.' }),
      jsx(Line, { c, ms: 1700, soft: true, style: { marginTop: u(1.6), fontSize: u(3.1), maxWidth: u(76) }, children: `24 petals for the hours of the day, 12 dots for the months, a ${sigilShape(data).skip === 2 ? 'star for a weekend' : 'ring for a weekday'} habit.${hour ? ` Your longest petal is ${hour.label}.` : ''} No one else has this one.` })
    ]
  })
}

function buildSlides(data) {
  const slides = [['intro', IntroSlide], ['messages', MessagesSlide], ['calendar', CalendarSlide], ['rhythm', RhythmSlide], ['streak', StreakSlide]]
  if (data.models.top.length) slides.push(['models', ModelsSlide])
  if (data.tools.calls) slides.push(['tools', ToolsSlide])
  if (data.shipping.pushes || data.shipping.commits) slides.push(['shipping', ShippingSlide])
  const a = data.agentic
  if (a.delegations + a.skills_written + a.memories + a.searches + a.browser + a.images > 0) slides.push(['agentic', AgenticSlide])
  if (data.totals.user_messages) slides.push(['mood', MoodSlide])
  if (data.words.total) slides.push(['words', WordsSlide])
  if (data.projects.top.length) slides.push(['projects', ProjectsSlide])
  if (data.moments.longest_stretch || data.moments.first) slides.push(['moments', MomentsSlide])
  if (agentCount(data) > 1) slides.push(['pantheon', PantheonSlide])
  slides.push(['sigil', SigilSlide], ['archetype', ArchetypeSlide], ['ascent', AscentSlide], ['share', ShareSlide])
  return slides
}

function fitFont(ctx, text, maxWidth, size, family, weight = 700) {
  let current = size
  ctx.font = `${weight} ${current}px ${family}`
  while (current > 8 && ctx.measureText(text).width > maxWidth) {
    current -= Math.max(1, current * 0.05)
    ctx.font = `${weight} ${current}px ${family}`
  }
  return current
}

function wrapLines(ctx, text, maxWidth) {
  const words = String(text).split(/\s+/)
  const lines = []
  let line = ''
  for (const word of words) {
    const next = line ? `${line} ${word}` : word
    if (ctx.measureText(next).width > maxWidth && line) {
      lines.push(line)
      line = word
    } else {
      line = next
    }
  }
  if (line) lines.push(line)
  return lines
}

function roundedRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

function paintRays(ctx, c, cx, cy, radius, count, alpha) {
  ctx.save()
  ctx.strokeStyle = rgba(c.ink, alpha)
  for (let i = 0; i < count; i += 1) {
    const angle = (Math.PI * 2 * i) / count
    ctx.lineWidth = i % 4 === 0 ? 2 : 1
    ctx.beginPath()
    ctx.moveTo(cx, cy)
    ctx.lineTo(cx + Math.cos(angle) * radius, cy + Math.sin(angle) * radius)
    ctx.stroke()
  }
  ctx.restore()
}

function paintGrain(ctx, c, W, H) {
  ctx.save()
  ctx.fillStyle = rgba(c.ink, c.light ? 0.05 : 0.06)
  const step = Math.max(6, Math.round(Math.min(W, H) / 150))
  for (let y = step / 2; y < H; y += step) {
    for (let x = ((y / step) % 2) * (step / 2); x < W; x += step) {
      ctx.fillRect(x, y, 1.2, 1.2)
    }
  }
  ctx.restore()
}

function paintCardTexture(ctx, c, W, H, texture, layout) {
  if (texture !== 'dither' && texture !== 'ascii') return
  const mode = layout === 'poster' ? DITHER_MODES.orb : DITHER_MODES.rays
  const still = { ...createPointer(), power: 0 }
  const ramp = ditherRamp(c)
  ctx.save()
  if (texture === 'dither') {
    const cell = Math.max(4, Math.round(Math.min(W, H) / 220))
    const w = Math.ceil(W / cell)
    const h = Math.ceil(H / cell)
    const tile = document.createElement('canvas')
    tile.width = w
    tile.height = h
    const tctx = tile.getContext('2d')
    if (tctx) {
      const image = tctx.createImageData(w, h)
      const colors = ramp.map(hex => rgb01(hex).map(v => Math.round(v * 255)))
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const value = fieldAt(still, mode, 0.75, x / w, y / h, w / h, 7.4)
          const rgb = colors[Math.max(0, Math.min(3, Math.floor(value * 3 + bayerAt(x, y))))]
          const i = (y * w + x) * 4
          image.data[i] = rgb[0]
          image.data[i + 1] = rgb[1]
          image.data[i + 2] = rgb[2]
          image.data[i + 3] = 255
        }
      }
      tctx.putImageData(image, 0, 0)
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(tile, 0, 0, w * cell, h * cell)
    }
  } else {
    const cols = 64
    const cw = W / cols
    const ch = cw * 1.6
    const rows = Math.ceil(H / ch)
    ctx.font = `600 ${ch * 0.86}px ${MONO_FONT}`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    const tones = [rgba(c.ink, 0.1), rgba(c.ink, 0.2), rgba(c.accent, 0.36), rgba(c.accent, 0.6)]
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < cols; x += 1) {
        const value = fieldAt(still, mode, 0.8, x / cols, (y * ch) / H, W / H, 7.4)
        const glyph = ASCII_FIELD_RAMP[Math.min(ASCII_FIELD_RAMP.length - 1, Math.floor(value * ASCII_FIELD_RAMP.length))]
        if (glyph === ' ') continue
        ctx.fillStyle = tones[value > 0.7 ? 3 : value > 0.45 ? 2 : value > 0.22 ? 1 : 0]
        ctx.fillText(glyph, (x + 0.5) * cw, (y + 0.5) * ch)
      }
    }
  }
  ctx.restore()
}

function tileLabel(ctx, c, text, x, y, size) {
  ctx.font = `500 ${size}px ${MONO_FONT}`
  ctx.fillStyle = c.soft
  ctx.textBaseline = 'top'
  const label = String(text).toUpperCase().split('').join(String.fromCharCode(8202))
  ctx.fillText(label, x, y)
}

function fringeText(ctx, c, text, x, y, size) {
  if (!c || !c.chroma) return
  const shift = Math.max(1, size * 0.025)
  const tint = ctx.fillStyle
  ctx.save()
  ctx.globalAlpha *= 0.6
  ctx.fillStyle = WING_RED
  ctx.fillText(text, x - shift, y)
  ctx.fillStyle = WING_GREEN
  ctx.fillText(text, x + shift, y)
  ctx.restore()
  ctx.fillStyle = tint
}

function displayText(ctx, text, x, top, size, tint, c) {
  ctx.font = `700 ${size}px ${DISPLAY_FONT}`
  ctx.fillStyle = tint
  ctx.textBaseline = 'alphabetic'
  const metrics = ctx.measureText(text)
  const ascent = metrics.actualBoundingBoxAscent || size * 0.76
  const descent = Math.max(metrics.actualBoundingBoxDescent || 0, size * 0.04)
  fringeText(ctx, c, text, x, top + ascent, size)
  ctx.fillText(text, x, top + ascent)
  return top + ascent + descent
}

function subText(ctx, c, text, x, top, size, maxWidth, lines = 1) {
  ctx.font = `400 ${size}px ${SANS_FONT}`
  ctx.fillStyle = c.soft
  ctx.textBaseline = 'top'
  const rows = wrapLines(ctx, text, maxWidth).slice(0, lines)
  rows.forEach((line, i) => ctx.fillText(line, x, top + i * size * 1.3))
  return top + rows.length * size * 1.3
}

function tileFrame(ctx, c, r, s, label) {
  const pad = s * 0.6
  const labelSize = s * 0.42
  tileLabel(ctx, c, label, r.x + pad, r.y + pad, labelSize)
  return { pad, top: r.y + pad + labelSize * 1.6, bottom: r.y + r.h - pad, width: r.w - pad * 2 }
}

function cardTiles(data, c) {
  const spark = sparkStat(data)
  const lead = data.models.top[0]
  const month = data.peaks.month
  return {
    hero(ctx, r, s) {
      const f = tileFrame(ctx, c, r, s, 'Messages')
      const text = fmt(data.totals.messages)
      const subSize = s * 0.5
      const barRoom = Math.max(s * 1.2, r.h * 0.3)
      const room = (f.bottom - f.top - subSize * 1.3 - barRoom - s * 0.6) / 0.8
      const size = fitFont(ctx, text, f.width, Math.max(s, Math.min(r.h * 0.38, room)), DISPLAY_FONT)
      const spare = f.width - ctx.measureText(text).width
      const ring = Math.min(r.h * 0.26, spare / 2.5)
      if (ring > s * 1.3) paintSigil(ctx, c, data, r.x + r.w - f.pad - ring * 1.05, r.y + f.pad + ring * 1.05, ring)
      let y = displayText(ctx, text, r.x + f.pad, f.top, size, c.accent, c)
      y = subText(ctx, c, `${fmt(data.totals.sessions)} sessions · ${fmt(data.totals.active_days)} active days`, r.x + f.pad, y + s * 0.2, subSize, f.width)
      const monthly = data.calendar.monthly
      const max = Math.max(1, ...monthly)
      const top = y + s * 0.4
      const height = f.bottom - top
      const gap = s * 0.18
      const w = (f.width - gap * 11) / 12
      monthly.forEach((value, i) => {
        const h = Math.max(s * 0.12, (value / max) * height)
        ctx.fillStyle = month && i === month.index ? c.accent : rgba(c.ink, 0.28)
        roundedRect(ctx, r.x + f.pad + i * (w + gap), top + height - h, w, h, s * 0.12)
        ctx.fill()
      })
    },
    streak(ctx, r, s) {
      const f = tileFrame(ctx, c, r, s, 'Streak')
      const text = String(data.streak.longest)
      const subSize = s * 0.46
      const room = (f.bottom - f.top - subSize * 1.3 - s * 0.2) / 0.8
      const size = fitFont(ctx, text, f.width * 0.45, Math.max(s * 0.8, Math.min(r.h * 0.42, room)), DISPLAY_FONT)
      const numberWidth = ctx.measureText(text).width
      const y = displayText(ctx, text, r.x + f.pad, f.top, size, c.chips[0], c)
      subText(ctx, c, data.streak.longest === 1 ? 'day in a row' : 'days in a row', r.x + f.pad, y + s * 0.15, subSize, f.width)
      const dots = Math.min(data.streak.longest, 12)
      const left = r.x + f.pad + numberWidth + s * 0.5
      const dot = Math.min(s * 0.42, size * 0.3, (r.x + r.w - f.pad - left) / 13.5)
      if (dot < s * 0.12) return
      for (let i = 0; i < dots; i += 1) {
        ctx.fillStyle = c.chips[0]
        ctx.globalAlpha = 0.45 + (0.55 * (i + 1)) / dots
        ctx.beginPath()
        ctx.arc(left + dot / 2 + i * dot * 1.12, y - dot / 2 - size * 0.04, dot / 2.4, 0, Math.PI * 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1
    },
    ascent(ctx, r, s) {
      const f = tileFrame(ctx, c, r, s, 'Ascent')
      const text = data.ascent.tier.toUpperCase()
      const scoreSize = s * 0.42
      const scoreTop = f.bottom - scoreSize * 1.2
      const room = scoreTop - f.top - s * 0.3
      const size = fitFont(ctx, text, f.width - s * 1.2, Math.max(s * 0.6, Math.min(s * 1.25, room - s * 0.6)), DISPLAY_FONT)
      ctx.font = `700 ${size}px ${DISPLAY_FONT}`
      const width = ctx.measureText(text).width + s * 1.1
      const height = size + s * 0.6
      const y = f.top + (room - height) / 2
      ctx.strokeStyle = c.chips[1]
      ctx.lineWidth = Math.max(2, s * 0.08)
      roundedRect(ctx, r.x + f.pad, y, width, height, height / 2)
      ctx.stroke()
      ctx.fillStyle = c.chips[1]
      ctx.textBaseline = 'middle'
      ctx.fillText(text, r.x + f.pad + s * 0.55, y + height / 2 + size * 0.04)
      ctx.font = `500 ${scoreSize}px ${MONO_FONT}`
      ctx.fillStyle = c.soft
      ctx.textBaseline = 'top'
      ctx.fillText(`${data.ascent.score} / 100`, r.x + f.pad, scoreTop)
    },
    month(ctx, r, s) {
      bigTile(ctx, c, r, s, 'Best month', month ? MONTH_SHORT[month.index].toUpperCase() : '—', month ? `${fmt(month.messages)} messages` : '', c.chips[2])
    },
    hour(ctx, r, s) {
      bigTile(ctx, c, r, s, 'Peak hour', data.peaks.hour ? data.peaks.hour.label : '—', data.peaks.chronotype.label, c.chips[3])
    },
    model(ctx, r, s) {
      bigTile(ctx, c, r, s, 'Top model', lead ? lead.model.toUpperCase() : '—', lead ? `${Math.round(lead.share * 100)}% of tokens · ${data.models.distinct} models` : '', c.chips[4])
    },
    spark(ctx, r, s) {
      bigTile(ctx, c, r, s, spark.label, fmt(spark.value), spark.sub, c.chips[1])
    },
    mood(ctx, r, s) {
      const lead = moodLead(data.mood)
      bigTile(ctx, c, r, s, lead.label.replace(/^You /, ''), `${fmt(lead.value)}×`, lead.note, lead.tone === 'kind' ? c.chips[0] : c.chips[3])
    },
    archetype(ctx, r, s) {
      const f = tileFrame(ctx, c, r, s, 'Archetype')
      const sigilSize = Math.min(r.h - s * 0.8, r.w * 0.4)
      if (r.w > r.h * 1.7 && sigilSize > s * 2.4) {
        paintSigil(ctx, c, data, r.x + r.w - f.pad - sigilSize / 2, r.y + r.h / 2, sigilSize / 2.15)
        f.width -= sigilSize + s * 0.4
      }
      const name = data.archetype.name.toUpperCase()
      const subSize = s * 0.44
      const room = (f.bottom - f.top - subSize * 2.6 - s * 0.2) / 0.8
      const size = fitFont(ctx, name, f.width, Math.max(s * 0.7, Math.min(r.h * 0.34, s * 2.2, room)), DISPLAY_FONT)
      const y = displayText(ctx, name, r.x + f.pad, f.top, size, c.accent, c)
      subText(ctx, c, data.archetype.tagline, r.x + f.pad, y + s * 0.2, subSize, f.width, 2)
    },
    activity(ctx, r, s) {
      const f = tileFrame(ctx, c, r, s, `${data.year} activity`)
      const daily = data.calendar.daily
      const start = new Date(`${data.calendar.start}T00:00:00`)
      const offset = (start.getDay() + 6) % 7
      const weeks = Math.ceil((daily.length + offset) / 7)
      const availH = f.bottom - f.top - s * 0.1
      const cellH = availH / 7
      const cellW = Math.min(f.width / weeks, cellH * 2.2)
      const gap = Math.min(cellW, cellH) * 0.2
      const max = Math.max(1, ...daily)
      const left = r.x + f.pad + (f.width - cellW * weeks) / 2
      const top = f.top + s * 0.1
      daily.forEach((value, i) => {
        const slot = i + offset
        const step = value ? Math.min(4, 1 + Math.floor((value / max) * 4)) : 0
        ctx.fillStyle = step ? rgba(c.accent, [0, 0.32, 0.55, 0.78, 1][step]) : rgba(c.ink, 0.08)
        ctx.fillRect(left + Math.floor(slot / 7) * cellW, top + (slot % 7) * cellH, cellW - gap, cellH - gap)
      })
    }
  }
}

function bigTile(ctx, c, r, s, label, value, sub, tint) {
  const f = tileFrame(ctx, c, r, s, label)
  const subSize = s * 0.42
  const subTop = sub ? f.bottom - subSize * 1.25 : f.bottom
  const room = subTop - f.top - s * 0.3
  let size = fitFont(ctx, value, f.width, Math.max(s * 0.6, Math.min(s * 2.6, room / 0.8)), DISPLAY_FONT)
  ctx.textBaseline = 'alphabetic'
  const metrics = ctx.measureText(value)
  const tall = (metrics.actualBoundingBoxAscent || size * 0.76) + (metrics.actualBoundingBoxDescent || 0)
  if (tall > room) size *= room / tall
  ctx.font = `700 ${size}px ${DISPLAY_FONT}`
  const fitted = ctx.measureText(value)
  const height = (fitted.actualBoundingBoxAscent || size * 0.76) + (fitted.actualBoundingBoxDescent || 0)
  displayText(ctx, value, r.x + f.pad, f.top + Math.max(0, (room - height) / 2), size, tint, c)
  if (sub) subText(ctx, c, sub, r.x + f.pad, subTop, subSize, f.width)
}

const BENTO = {
  wide: { cols: 4, rows: 3, tiles: [['hero', 0, 0, 2, 2], ['streak', 2, 0, 1, 1], ['ascent', 3, 0, 1, 1], ['archetype', 2, 1, 2, 1], ['model', 0, 2, 1, 1], ['spark', 1, 2, 1, 1], ['activity', 2, 2, 2, 1]] },
  square: { cols: 3, rows: 4, tiles: [['hero', 0, 0, 2, 2], ['streak', 2, 0, 1, 1], ['ascent', 2, 1, 1, 1], ['month', 0, 2, 1, 1], ['spark', 1, 2, 1, 1], ['model', 2, 2, 1, 1], ['archetype', 0, 3, 1, 1], ['activity', 1, 3, 2, 1]] },
  portrait: { cols: 3, rows: 5, tiles: [['hero', 0, 0, 2, 2], ['streak', 2, 0, 1, 1], ['ascent', 2, 1, 1, 1], ['month', 0, 2, 1, 1], ['hour', 1, 2, 1, 1], ['model', 2, 2, 1, 1], ['spark', 0, 3, 1, 1], ['mood', 1, 3, 1, 1], ['archetype', 2, 3, 1, 1], ['activity', 0, 4, 3, 1]] },
  story: { cols: 2, rows: 8, tiles: [['hero', 0, 0, 2, 2], ['streak', 0, 2, 1, 1], ['ascent', 1, 2, 1, 1], ['month', 0, 3, 1, 1], ['hour', 1, 3, 1, 1], ['model', 0, 4, 2, 1], ['spark', 0, 5, 1, 1], ['mood', 1, 5, 1, 1], ['archetype', 0, 6, 2, 1], ['activity', 0, 7, 2, 1]] }
}

function shapeOf(W, H) {
  const ratio = W / H
  if (ratio >= 1.5) return 'wide'
  if (ratio >= 0.9) return 'square'
  if (ratio >= 0.7) return 'portrait'
  return 'story'
}

function paintHeader(ctx, c, data, W, H, s, handle, m) {
  const pill = data.archetype.name.toUpperCase()
  const pillSize = fitFont(ctx, pill, W * 0.3, s * 0.62, MONO_FONT, 600)
  const pw = ctx.measureText(pill).width + s * 1.2
  const ph = pillSize + s * 0.6
  const title = `MY ${data.year} WITH HERMES`
  const size = fitFont(ctx, title, W - m * 2 - pw - s * 0.8, s * 1.9, DISPLAY_FONT)
  ctx.fillStyle = c.ink
  ctx.textBaseline = 'top'
  ctx.fillText(title, m, m)
  ctx.font = `500 ${s * 0.48}px ${MONO_FONT}`
  ctx.fillStyle = c.soft
  ctx.fillText(handle ? `@${handle.replace(/^@/, '')}` : 'HERMES AGENT · NOUS RESEARCH', m, m + size * 1.02)
  ctx.font = `600 ${pillSize}px ${MONO_FONT}`
  ctx.fillStyle = c.accent
  roundedRect(ctx, W - m - pw, m + s * 0.1, pw, ph, ph / 2)
  ctx.fill()
  ctx.fillStyle = c.light ? c.bg : c.deep
  ctx.textBaseline = 'middle'
  ctx.fillText(pill, W - m - pw + s * 0.6, m + s * 0.1 + ph / 2)
  return m + size * 1.02 + s * 0.48 + s * 0.8
}

const FOOTER_BRAND = 'CADENCE'

function footerParts(data) {
  const note = agentNote(data).toUpperCase()
  return { brand: FOOTER_BRAND, edition: `WRAPPED ${data.year}`, right: note ? `${note} · HERMES AGENT` : 'HERMES AGENT' }
}

function paintFooter(ctx, c, data, W, H, s, m) {
  const parts = footerParts(data)
  const glyph = s * 0.3
  const room = W - m * 2
  const measure = size => {
    ctx.font = `700 ${size}px ${MONO_FONT}`
    const brand = ctx.measureText(parts.brand).width
    ctx.font = `600 ${size}px ${MONO_FONT}`
    return { brand, edition: ctx.measureText(parts.edition).width, right: ctx.measureText(parts.right).width }
  }
  let size = s * 0.5
  let w = measure(size)
  const span = (x, keepRight) => glyph * 1.9 + x.brand + size * 0.9 + x.edition + (keepRight ? size * 1.6 + x.right : 0)
  let keepRight = true
  if (span(w, true) > room) {
    size *= room / span(w, true)
    if (size < s * 0.36) {
      keepRight = false
      size = Math.min(s * 0.5, (s * 0.5 * room) / span(measure(s * 0.5), false))
    }
    w = measure(size)
  }
  const base = H - m
  ctx.textBaseline = 'bottom'
  ctx.fillStyle = c.accent
  ctx.beginPath()
  ctx.arc(m + glyph * 0.5, base - size * 0.56, glyph * 0.5, 0, Math.PI * 2)
  ctx.fill()
  ctx.font = `700 ${size}px ${MONO_FONT}`
  ctx.fillStyle = c.ink
  ctx.fillText(parts.brand, m + glyph * 1.9, base)
  ctx.font = `600 ${size}px ${MONO_FONT}`
  ctx.fillStyle = c.soft
  ctx.fillText(parts.edition, m + glyph * 1.9 + w.brand + size * 0.9, base)
  if (keepRight) ctx.fillText(parts.right, W - m - w.right, base)
  return H - m - s * 0.9
}

function paintBento(ctx, c, data, W, H, handle) {
  const s = Math.min(W, H) / 22
  const m = s * 1.4
  const top = paintHeader(ctx, c, data, W, H, s, handle, m)
  const bottom = paintFooter(ctx, c, data, W, H, s, m)
  const spec = BENTO[shapeOf(W, H)]
  const gap = s * 0.45
  const cellW = (W - m * 2 - gap * (spec.cols - 1)) / spec.cols
  const cellH = (bottom - top - gap * (spec.rows - 1)) / spec.rows
  const tiles = cardTiles(data, c)
  for (const [key, col, row, cs, rs] of spec.tiles) {
    const r = { x: m + col * (cellW + gap), y: top + row * (cellH + gap), w: cellW * cs + gap * (cs - 1), h: cellH * rs + gap * (rs - 1) }
    ctx.fillStyle = rgba(c.ink, c.light ? 0.055 : 0.06)
    roundedRect(ctx, r.x, r.y, r.w, r.h, s * 0.55)
    ctx.fill()
    ctx.strokeStyle = rgba(c.ink, 0.14)
    ctx.lineWidth = Math.max(1, s * 0.04)
    ctx.stroke()
    ctx.save()
    roundedRect(ctx, r.x, r.y, r.w, r.h, s * 0.55)
    ctx.clip()
    tiles[key](ctx, r, Math.min(s, Math.max(s * 0.6, Math.min(r.w, r.h) / 4)))
    ctx.restore()
  }
}

function posterStats(data, c) {
  const spark = sparkStat(data)
  const ship = data.shipping || {}
  const list = [
    { value: fmt(data.totals.messages), label: 'messages' },
    { value: `${data.streak.longest}d`, label: 'longest streak' },
    { value: compact(spark.value), label: spark.label.toLowerCase() }
  ]
  if (ship.pushes && ship.commits) list.push({ value: compact(ship.commits), label: 'commits' })
  else list.push({ value: fmt(data.totals.active_days), label: 'active days' })
  const lead = moodLead(data.mood)
  list.push({ value: `${compact(lead.value)}×`, label: lead.label.replace(/^You /, '').toLowerCase() })
  list.push({ value: data.peaks.hour ? data.peaks.hour.label : '—', label: 'peak hour' })
  return list.map((item, i) => ({ ...item, tint: c.chips[i % c.chips.length] }))
}

function paintStatGrid(ctx, c, stats, box, cols, s) {
  const rows = Math.ceil(stats.length / cols)
  const cellW = box.w / cols
  const cellH = box.h / rows
  const labelSize = Math.min(s * 0.5, cellH * 0.16)
  const sizes = stats.map(item => fitFont(ctx, item.value, cellW - s * 0.9, Math.min(s * 3, (cellH - labelSize * 2.4) * 1.05), DISPLAY_FONT))
  stats.forEach((item, i) => {
    const col = i % cols
    const row = Math.floor(i / cols)
    const x = box.x + col * cellW
    const y = box.y + row * cellH
    const size = Math.min(...sizes.slice(row * cols, row * cols + cols))
    const ascent = size * 0.74
    const baseline = y + (cellH - labelSize * 1.9 - ascent) / 2 + ascent
    ctx.font = `700 ${size}px ${DISPLAY_FONT}`
    ctx.textBaseline = 'alphabetic'
    ctx.fillStyle = item.tint
    fringeText(ctx, c, item.value, x + s * 0.45, baseline, size)
    ctx.fillText(item.value, x + s * 0.45, baseline)
    tileLabel(ctx, c, item.label, x + s * 0.45, baseline + labelSize * 0.7, labelSize)
    ctx.fillStyle = rgba(c.ink, 0.14)
    if (col) ctx.fillRect(x, y + cellH * 0.14, Math.max(1, s * 0.04), cellH * 0.72)
    if (row) ctx.fillRect(x + s * 0.45, y, cellW - s * 0.9, Math.max(1, s * 0.04))
  })
}

function paintHalo(ctx, c, cx, cy, radius) {
  const glow = ctx.createRadialGradient(cx, cy, radius * 0.1, cx, cy, radius * 1.35)
  glow.addColorStop(0, rgba(c.glow || c.accent, 0.34))
  glow.addColorStop(0.55, rgba(c.glow || c.accent, 0.1))
  glow.addColorStop(1, rgba(c.glow || c.accent, 0))
  ctx.fillStyle = glow
  ctx.fillRect(cx - radius * 1.4, cy - radius * 1.4, radius * 2.8, radius * 2.8)
}

function paintIdentity(ctx, c, data, box, s, align) {
  const centre = align === 'center'
  const at = width => (centre ? box.x + (box.w - width) / 2 : box.x)
  const leadSize = Math.max(s * 0.5, Math.min(s * 0.62, box.w / 26))
  ctx.font = `600 ${leadSize}px ${MONO_FONT}`
  const lead = 'THIS YEAR I WAS'.split('').join(String.fromCharCode(8202))
  ctx.fillStyle = c.soft
  ctx.textBaseline = 'top'
  ctx.fillText(lead, at(ctx.measureText(lead).width), box.y)
  let y = box.y + leadSize * 1.9
  const name = data.archetype.name.toUpperCase()
  const size = fitFont(ctx, name, box.w, box.max, DISPLAY_FONT)
  const width = ctx.measureText(name).width
  y = displayText(ctx, name, at(width), y, size, c.accent, c)
  const tagSize = Math.max(s * 0.56, Math.min(s * 0.78, size * 0.22))
  ctx.font = `400 ${tagSize}px ${SANS_FONT}`
  ctx.fillStyle = c.ink
  ctx.textBaseline = 'top'
  const lines = wrapLines(ctx, data.archetype.tagline, box.w).slice(0, 2)
  y += s * 0.5
  lines.forEach(line => {
    ctx.fillText(line, at(ctx.measureText(line).width), y)
    y += tagSize * 1.32
  })
  const tier = `ASCENT · ${data.ascent.tier.toUpperCase()}`
  const tierSize = fitFont(ctx, tier, box.w - s * 1.6, s * 0.62, MONO_FONT, 600)
  const tw = ctx.measureText(tier).width + s * 1.4
  const th = tierSize + s * 0.75
  y += s * 0.55
  const tx = at(tw)
  ctx.fillStyle = c.accent
  roundedRect(ctx, tx, y, tw, th, th / 2)
  ctx.fill()
  ctx.fillStyle = c.light ? c.bg : c.deep
  ctx.textBaseline = 'middle'
  ctx.fillText(tier, tx + s * 0.7, y + th / 2 + tierSize * 0.04)
  return y + th
}

function paintPoster(ctx, c, data, W, H, handle) {
  const s = Math.min(W, H) / 22
  const m = s * 1.6
  const ratio = W / H
  const shape = ratio >= 1.3 ? 'wide' : ratio >= 0.9 ? 'square' : ratio >= 0.7 ? 'portrait' : 'story'
  paintRays(ctx, c, W / 2, H * 1.05, Math.hypot(W, H), 72, 0.1)
  ctx.font = `600 ${s * 0.55}px ${MONO_FONT}`
  ctx.fillStyle = c.soft
  ctx.textBaseline = 'top'
  ctx.fillText(`HERMES WRAPPED ${data.year}`, m, m)
  if (handle) {
    const tag = `@${handle.replace(/^@/, '')}`
    ctx.fillText(tag, W - m - ctx.measureText(tag).width, m)
  }
  const top = m + s * 1.4
  const bottom = paintFooter(ctx, c, data, W, H, s, m) - s * 0.6
  const stats = posterStats(data, c)
  if (shape === 'wide') {
    const radius = Math.min(H * 0.33, W * 0.2)
    const cx = m + radius * 1.12
    const cy = (top + bottom) / 2
    ctx.save()
    const mark = 'HERMES'
    const markSize = fitFont(ctx, mark, W * 0.9, H * 0.5, DISPLAY_FONT)
    ctx.strokeStyle = rgba(c.ink, 0.08)
    ctx.lineWidth = Math.max(1.5, s * 0.05)
    ctx.textBaseline = 'alphabetic'
    ctx.strokeText(mark, W - m - ctx.measureText(mark).width + s, bottom + markSize * 0.08)
    ctx.restore()
    paintHalo(ctx, c, cx, cy, radius)
    paintSigil(ctx, c, data, cx, cy, radius)
    const x = cx + radius * 1.2
    const w = W - m - x
    const end = paintIdentity(ctx, c, data, { x, y: top + s * 0.2, w, max: s * 3.4 }, s, 'left')
    paintStatGrid(ctx, c, stats.slice(0, 3), { x: x - s * 0.45, y: end + s * 0.9, w: w + s * 0.45, h: bottom - end - s * 0.9 }, 3, s)
    return
  }
  if (shape === 'square') {
    const end = paintIdentity(ctx, c, data, { x: m, y: top + s * 0.2, w: W - m * 2, max: s * 3 }, s, 'left')
    const areaTop = end + s * 0.8
    const radius = Math.min(W * 0.23, (bottom - areaTop) / 2.25)
    const cx = W - m - radius * 1.1
    const cy = areaTop + (bottom - areaTop) / 2
    ctx.save()
    const mark = 'HERMES'
    fitFont(ctx, mark, W * 1.05, H * 0.4, DISPLAY_FONT)
    ctx.strokeStyle = rgba(c.ink, 0.07)
    ctx.lineWidth = Math.max(1.5, s * 0.05)
    ctx.textBaseline = 'middle'
    ctx.strokeText(mark, (W - ctx.measureText(mark).width) / 2, cy)
    ctx.restore()
    paintHalo(ctx, c, cx, cy, radius)
    paintSigil(ctx, c, data, cx, cy, radius)
    paintStatGrid(ctx, c, stats.slice(0, 3), { x: m - s * 0.45, y: areaTop, w: cx - radius * 1.2 - m, h: bottom - areaTop }, 1, s)
    return
  }
  const story = shape === 'story'
  const nameMax = s * (story ? 4.2 : shape === 'portrait' ? 3 : 2.6)
  const sixUp = story || shape === 'portrait'
  const gridH = story ? s * 8.4 : sixUp ? s * 6.4 : s * 3.6
  const idH = s * (1.2 + 0.5 + 1.1 + 0.55 + 1.4) + nameMax * 0.82
  const room = bottom - gridH - s * 1.2 - top - idH
  const radius = Math.max(s * 1.6, Math.min(W * (story ? 0.33 : 0.2), room / 2.5))
  const cy = top + Math.max(radius * 1.18, (room - radius * 0.1) / 2)
  ctx.save()
  const mark = 'HERMES'
  fitFont(ctx, mark, W * 1.05, H * 0.4, DISPLAY_FONT)
  ctx.strokeStyle = rgba(c.ink, 0.07)
  ctx.lineWidth = Math.max(1.5, s * 0.05)
  ctx.textBaseline = 'middle'
  ctx.strokeText(mark, (W - ctx.measureText(mark).width) / 2, cy)
  ctx.restore()
  paintHalo(ctx, c, W / 2, cy, radius)
  paintSigil(ctx, c, data, W / 2, cy, radius)
  const idTop = cy + radius * 1.22
  const end = paintIdentity(ctx, c, data, { x: m, y: idTop, w: W - m * 2, max: nameMax }, s, 'center')
  const gridTop = end + s * (story ? 1.4 : 0.9)
  const cols = story ? 2 : 3
  const count = sixUp && bottom - gridTop > s * 5.6 ? 6 : 3
  paintStatGrid(ctx, c, stats.slice(0, count), { x: m - s * 0.45, y: gridTop, w: W - m * 2 + s * 0.9, h: bottom - gridTop }, cols, s)
}

let displayFace = null

function ensureDisplayFont() {
  if (!displayFace) {
    try {
      if (typeof FontFace !== 'function' || typeof document === 'undefined' || !document.fonts) return Promise.resolve()
      displayFace = new FontFace(DISPLAY_FAMILY, `url(data:font/woff2;base64,${DISPLAY_WOFF2}) format('woff2')`, { weight: '700', style: 'normal', display: 'swap' })
      document.fonts.add(displayFace)
      displayFace.load().catch(() => undefined)
    } catch {
      return Promise.resolve()
    }
  }
  return displayFace.loaded.catch(() => undefined)
}

async function loadCardFonts() {
  try {
    await ensureDisplayFont()
    if (!document.fonts || typeof document.fonts.load !== 'function') return
    await Promise.all([
      document.fonts.load(`700 64px ${DISPLAY_FONT}`),
      document.fonts.load(`500 24px ${MONO_FONT}`),
      document.fonts.load(`600 24px ${MONO_FONT}`)
    ])
  } catch {
    return
  }
}

function paintCard(canvas, { data, colorway, layout, size, handle, texture = 'clean' }) {
  const spec = CARD_SIZES[size] || CARD_SIZES.square
  const c = palette(colorway)
  canvas.width = spec.w
  canvas.height = spec.h
  const ctx = canvas.getContext && canvas.getContext('2d')
  if (!ctx) return false
  ctx.save()
  const gradient = ctx.createLinearGradient(0, 0, spec.w, spec.h)
  gradient.addColorStop(0, c.bg)
  gradient.addColorStop(1, c.deep)
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, spec.w, spec.h)
  if (texture === 'dither' || texture === 'ascii') paintCardTexture(ctx, c, spec.w, spec.h, texture, layout)
  else paintGrain(ctx, c, spec.w, spec.h)
  if (layout === 'poster') paintPoster(ctx, c, data, spec.w, spec.h, handle)
  else paintBento(ctx, c, data, spec.w, spec.h, handle)
  ctx.restore()
  return true
}

function cardFileName(data, size, layout) {
  return `hermes-wrapped-${data.year}-${layout}-${size}.png`
}

function canvasBlob(canvas) {
  return new Promise((resolve, reject) => {
    if (typeof canvas.toBlob !== 'function') {
      reject(new Error('This browser cannot export images'))
      return
    }
    canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('The card could not be exported'))), 'image/png')
  })
}

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

async function copyText(text) {
  if (typeof sdk.writeClipboardText === 'function') {
    await sdk.writeClipboardText(text)
    return
  }
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    await navigator.clipboard.writeText(text)
    return
  }
  throw new Error('Clipboard is not available here')
}

function SectionHead({ c, label, aside }) {
  return jsxs('div', {
    className: 'hw-mono',
    style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, fontSize: 10, letterSpacing: '.14em', textTransform: 'uppercase', color: c.soft },
    children: [jsx('span', { children: label }), aside ? jsx('span', { style: { color: c.ink }, children: aside }) : null]
  })
}

function Picker({ c, options, value, onChange, label, aside }) {
  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 8 },
    children: [
      jsx(SectionHead, { c, label, aside }),
      jsx('div', {
        role: 'radiogroup',
        'aria-label': label,
        style: { display: 'flex', flexWrap: 'wrap', gap: 6 },
        children: options.map(([id, text]) => jsx('button', {
          type: 'button',
          role: 'radio',
          'aria-checked': id === value,
          className: 'hw-pill',
          style: {
            border: `1px solid ${id === value ? c.accent : c.faint}`,
            background: id === value ? c.accent : 'transparent',
            color: id === value ? (c.light ? c.bg : c.deep) : c.ink
          },
          onClick: event => { event.stopPropagation(); onChange(id) },
          children: text
        }, id))
      })
    ]
  })
}

function ColorChip({ option, width, height, radius, bare = false }) {
  const look = palette(option.key || option)
  return jsxs('span', {
    'aria-hidden': true,
    style: {
      position: 'relative', display: 'flex', flexDirection: 'column', justifyContent: 'space-between',
      width, height, borderRadius: radius, flexShrink: 0,
      background: `radial-gradient(130% 110% at 30% 0%, ${look.bg} 0%, ${look.deep} 100%)`,
      boxShadow: `inset 0 0 0 1px ${look.faint}`
    },
    children: [
      jsx('span', {
        style: { flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' },
        children: bare ? null : jsx('span', { className: 'hw-display hw-cap', style: { color: look.ink, fontSize: height * 0.4, lineHeight: 1 }, children: 'Aa' })
      }),
      jsx('span', {
        style: { display: 'flex', flex: 'none', height: Math.max(3, Math.round(height * 0.16)), borderRadius: `0 0 ${radius}px ${radius}px`, overflow: 'hidden' },
        children: [look.accent, ...look.chips.filter(chip => chip !== look.accent)].slice(0, 4).map((chip, i) => jsx('span', { style: { flex: i ? 1 : 2, background: chip } }, `${chip}${i}`))
      })
    ]
  })
}

function Swatches({ c, value, onChange }) {
  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 8 },
    children: [
      jsx(SectionHead, { c, label: 'Color', aside: palette(value).label }),
      jsx('div', {
        role: 'radiogroup',
        'aria-label': 'Color',
        style: { display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: 8 },
        children: COLORWAY_ORDER.map(key => {
          const option = COLORWAYS[key]
          const chosen = key === value
          return jsx('button', {
            type: 'button',
            role: 'radio',
            'aria-checked': chosen,
            'aria-label': option.label,
            title: option.label,
            className: 'hw-btn hw-swatch',
            style: {
              width: '100%', padding: 0, borderRadius: 9, minHeight: 0, minWidth: 0, display: 'block',
              outline: `2px solid ${chosen ? c.accent : 'transparent'}`, outlineOffset: -2
            },
            onClick: event => { event.stopPropagation(); onChange(key) },
            children: jsx(ColorChip, { option: key, width: '100%', height: 34, radius: 8 })
          }, key)
        })
      })
    ]
  })
}

const VIDEO_MOODS = {
  night: { bpm: 92, root: 45, scale: [0, 2, 3, 5, 7, 8, 10], feel: 'lofi', lead: 'triangle', label: 'late-night lo-fi' },
  dawn: { bpm: 108, root: 50, scale: [0, 2, 4, 5, 7, 9, 11], feel: 'bright', lead: 'triangle', label: 'sunrise pop' },
  shipper: { bpm: 124, root: 48, scale: [0, 2, 3, 5, 7, 9, 10], feel: 'house', lead: 'sawtooth', label: 'deploy-day house' },
  conductor: { bpm: 118, root: 45, scale: [0, 2, 3, 5, 7, 8, 10], feel: 'arp', lead: 'square', label: 'orchestral arpeggios' },
  polyglot: { bpm: 112, root: 52, scale: [0, 2, 4, 6, 7, 9, 11], feel: 'arp', lead: 'triangle', label: 'dreamy arpeggios' },
  marathoner: { bpm: 128, root: 43, scale: [0, 2, 3, 5, 7, 8, 10], feel: 'house', lead: 'sawtooth', label: 'endless-run techno' },
  inventor: { bpm: 120, root: 47, scale: [0, 2, 3, 5, 7, 9, 10], feel: 'arp', lead: 'square', label: 'workshop electro' },
  diplomat: { bpm: 100, root: 50, scale: [0, 2, 4, 5, 7, 9, 11], feel: 'bright', lead: 'triangle', label: 'warm and bright' },
  storm: { bpm: 140, root: 40, scale: [0, 1, 3, 5, 7, 8, 10], feel: 'heavy', lead: 'sawtooth', label: 'thunder drums' },
  seeker: { bpm: 104, root: 49, scale: [0, 2, 3, 5, 7, 9, 10], feel: 'lofi', lead: 'triangle', label: 'curious lo-fi' },
  orator: { bpm: 96, root: 46, scale: [0, 2, 3, 5, 7, 8, 10], feel: 'lofi', lead: 'triangle', label: 'spoken-word lo-fi' },
  teacher: { bpm: 110, root: 48, scale: [0, 2, 4, 5, 7, 9, 11], feel: 'bright', lead: 'square', label: 'bright and clever' }
}

const VIDEO_TRANSITIONS = ['punch', 'wipe', 'glitch', 'iris']

function videoMood(data) {
  return VIDEO_MOODS[data.archetype && data.archetype.key] || VIDEO_MOODS.shipper
}

function videoPlan(data) {
  const mood = videoMood(data)
  const beat = 60 / mood.bpm
  const long = mood.bpm >= 104 ? 8 : 6
  const quick = 4
  const ship = data.shipping || {}
  const keys = [
    ['intro', long],
    ['messages', quick],
    ['calendar', quick],
    ['hour', quick],
    ship.pushes || ship.commits ? ['shipping', quick] : null,
    data.mood && moodLead(data.mood).value ? ['mood', quick] : null,
    data.models && data.models.top && data.models.top.length ? ['model', quick] : null,
    agentCount(data) > 1 ? ['pantheon', quick] : null,
    ['sigil', long],
    ['archetype', long],
    ['ascent', quick],
    ['outro', long]
  ].filter(Boolean)
  let at = 0
  const scenes = keys.map(([key, beats], index) => {
    const scene = { key, start: at * beat, beats, length: beats * beat, transition: index ? VIDEO_TRANSITIONS[(index - 1) % VIDEO_TRANSITIONS.length] : 'none' }
    at += beats
    return scene
  })
  return { mood, beat, beats: at, scenes, duration: at * beat + 0.6 }
}

function ease(p) {
  return 1 - Math.pow(1 - Math.min(1, Math.max(0, p)), 3)
}

function easeBack(p) {
  const x = Math.min(1, Math.max(0, p))
  return 1 + 2.4 * Math.pow(x - 1, 3) + 1.4 * Math.pow(x - 1, 2)
}

const TEXTURE_ASIDE = { dither: 'Pixel dither, moves in video', ascii: 'Text art, moves in video', clean: 'Plain grain' }

const VIDEO_FIELD = {
  intro: ['rays', 0.8], messages: ['rings', 0.7], calendar: ['waves', 0.55], hour: ['orbit', 0.55], shipping: ['ridge', 0.55], mood: ['bloom', 0.6],
  model: ['flow', 0.5], pantheon: ['orbit', 0.5], sigil: ['rings', 0.45], archetype: ['bloom', 0.8], ascent: ['ridge', 0.75], outro: ['rays', 0.55]
}

function videoTexture(c, W, H, texture) {
  if (texture !== 'dither' && texture !== 'ascii') return null
  const layer = document.createElement('canvas')
  layer.width = W
  layer.height = H
  const lctx = layer.getContext('2d')
  if (!lctx) return null
  const pointer = { ...createPointer(), power: 0 }
  const fx = { texture, layer, pointer, stamp: '' }
  const field = (key, t, u, v, aspect) => {
    const [mode, amount] = VIDEO_FIELD[key] || VIDEO_FIELD.model
    return fieldAt(pointer, DITHER_MODES[mode], amount, u, v, aspect, t)
  }
  if (texture === 'dither') {
    const cell = Math.max(4, Math.round(Math.min(W, H) / 200))
    const w = Math.ceil(W / cell)
    const h = Math.ceil(H / cell)
    const tile = document.createElement('canvas')
    tile.width = w
    tile.height = h
    const tctx = tile.getContext('2d')
    if (!tctx) return null
    const image = tctx.createImageData(w, h)
    const colors = ditherRamp(c).map(hex => rgb01(hex).map(v => Math.round(v * 255)))
    fx.cell = cell
    fx.draw = (key, t) => {
      for (let y = 0; y < h; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const rgb = colors[Math.max(0, Math.min(3, Math.floor(field(key, t, x / w, y / h, w / h) * 3 + bayerAt(x, y))))]
          const i = (y * w + x) * 4
          image.data[i] = rgb[0]
          image.data[i + 1] = rgb[1]
          image.data[i + 2] = rgb[2]
          image.data[i + 3] = 255
        }
      }
      tctx.putImageData(image, 0, 0)
      lctx.imageSmoothingEnabled = false
      lctx.drawImage(tile, 0, 0, w * cell, h * cell)
    }
    fx.rate = 30
    return fx
  }
  const cols = 72
  const cw = W / cols
  const ch = cw * 1.6
  const rows = Math.ceil(H / ch)
  const glyphs = [...new Set(ASCII_FIELD_RAMP.replace(/ /g, ''))]
  const tones = [rgba(c.ink, 0.12), rgba(c.ink, 0.24), rgba(c.accent, 0.42), rgba(c.accent, 0.7)]
  const atlas = document.createElement('canvas')
  atlas.width = Math.ceil(cw * glyphs.length)
  atlas.height = Math.ceil(ch * tones.length)
  const actx = atlas.getContext('2d')
  if (!actx) return null
  actx.font = `600 ${ch * 0.86}px ${MONO_FONT}`
  actx.textAlign = 'center'
  actx.textBaseline = 'middle'
  tones.forEach((tone, row) => {
    actx.fillStyle = tone
    glyphs.forEach((glyph, col) => actx.fillText(glyph, (col + 0.5) * cw, (row + 0.5) * ch))
  })
  fx.cell = Math.max(4, Math.round(Math.min(W, H) / 200))
  fx.draw = (key, t) => {
    lctx.clearRect(0, 0, W, H)
    for (let y = 0; y < rows; y += 1) {
      for (let x = 0; x < cols; x += 1) {
        const value = field(key, t, x / cols, (y * ch) / H, W / H)
        const glyph = ASCII_FIELD_RAMP[Math.min(ASCII_FIELD_RAMP.length - 1, Math.floor(value * ASCII_FIELD_RAMP.length))]
        if (glyph === ' ') continue
        const tone = value > 0.7 ? 3 : value > 0.45 ? 2 : value > 0.22 ? 1 : 0
        lctx.drawImage(atlas, glyphs.indexOf(glyph) * cw, tone * ch, cw, ch, x * cw, y * ch, cw, ch)
      }
    }
  }
  fx.rate = 15
  return fx
}

function paintVideoTexture(ctx, fx, key, t, scene, pulse) {
  const stamp = `${key}:${Math.floor(t * fx.rate)}`
  if (fx.stamp !== stamp) {
    fx.stamp = stamp
    fx.pointer.power = pulse * 0.35
    fx.pointer.ripples = scene.start > 0 ? [{ x: 0.5, y: 0.5, at: scene.start - 3.7, power: 0.9 }] : []
    fx.draw(key, t)
  }
  ctx.drawImage(fx.layer, 0, 0)
}

function ditherDissolve(ctx, fx, p, W, H, c, drawNew) {
  const cell = fx.cell
  const w = Math.ceil(W / cell)
  const h = Math.ceil(H / cell)
  if (!fx.old) {
    fx.old = document.createElement('canvas')
    fx.mask = document.createElement('canvas')
  }
  if (fx.old.width !== W || fx.old.height !== H) {
    fx.old.width = W
    fx.old.height = H
  }
  if (fx.mask.width !== w || fx.mask.height !== h) {
    fx.mask.width = w
    fx.mask.height = h
  }
  const oldCtx = fx.old.getContext('2d')
  const maskCtx = fx.mask.getContext('2d')
  if (!oldCtx || !maskCtx || !ctx.canvas) {
    drawNew()
    return
  }
  oldCtx.globalCompositeOperation = 'copy'
  oldCtx.drawImage(ctx.canvas, 0, 0)
  drawNew()
  const image = maskCtx.createImageData(w, h)
  const edge = rgb01(c.accent).map(v => Math.round(v * 255))
  const reach = p * 1.5
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const dist = Math.hypot((x / w - 0.5) * (w / h), y / h - 0.5) / 0.6
      const gap = reach - dist - bayerAt(x, y) * 0.5
      const i = (y * w + x) * 4
      if (gap < 0) image.data[i + 3] = 255
      else if (gap < 0.08) {
        image.data[i] = edge[0]
        image.data[i + 1] = edge[1]
        image.data[i + 2] = edge[2]
        image.data[i + 3] = 254
      }
    }
  }
  maskCtx.putImageData(image, 0, 0)
  oldCtx.globalCompositeOperation = 'destination-in'
  oldCtx.imageSmoothingEnabled = false
  oldCtx.drawImage(fx.mask, 0, 0, w * cell, h * cell)
  oldCtx.globalCompositeOperation = 'source-over'
  ctx.drawImage(fx.old, 0, 0)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4
      if (image.data[i + 3] === 254) {
        ctx.fillStyle = c.accent
        ctx.fillRect(x * cell, y * cell, cell, cell)
      }
    }
  }
}

function videoBackdrop(c, W, H, grain = true) {
  const layer = document.createElement('canvas')
  layer.width = W
  layer.height = H
  const ctx = layer.getContext('2d')
  const gradient = ctx.createLinearGradient(0, 0, W, H)
  gradient.addColorStop(0, c.bg)
  gradient.addColorStop(1, c.deep)
  ctx.fillStyle = gradient
  ctx.fillRect(0, 0, W, H)
  if (grain) paintGrain(ctx, c, W, H)
  return layer
}

function centreText(ctx, text, W, y, size, tint, c, family = DISPLAY_FONT, weight = 700) {
  ctx.font = `${weight} ${size}px ${family}`
  ctx.fillStyle = tint
  ctx.textBaseline = 'alphabetic'
  const x = (W - ctx.measureText(text).width) / 2
  if (family === DISPLAY_FONT) fringeText(ctx, c, text, x, y, size)
  ctx.fillText(text, x, y)
}

function centreLabel(ctx, c, text, W, y, size) {
  ctx.font = `600 ${size}px ${MONO_FONT}`
  ctx.fillStyle = c.soft
  ctx.textBaseline = 'alphabetic'
  const spaced = String(text).toUpperCase().split('').join(String.fromCharCode(8202))
  ctx.fillText(spaced, (W - ctx.measureText(spaced).width) / 2, y)
}

function centreBody(ctx, c, text, W, y, size) {
  ctx.font = `400 ${size}px ${SANS_FONT}`
  ctx.fillStyle = c.ink
  ctx.textBaseline = 'alphabetic'
  ctx.fillText(text, (W - ctx.measureText(text).width) / 2, y)
}

function bigNumber(ctx, c, text, W, y, maxSize, tint) {
  const size = fitFont(ctx, text, W * 0.86, maxSize, DISPLAY_FONT)
  centreText(ctx, text, W, y, size, tint, c)
  return size
}

function countUp(value, p) {
  return Math.round(value * ease(p * 1.25))
}

const VIDEO_SCENES = {
  intro(ctx, c, data, W, H, s, p, pulse) {
    const m = H / 2
    paintRays(ctx, c, W / 2, m, Math.hypot(W, H) * (0.3 + ease(p) * 0.7), 48, 0.08 + pulse * 0.06)
    centreLabel(ctx, c, 'Hermes Wrapped', W, m - s * 4.2, s * 0.75)
    bigNumber(ctx, c, String(data.year), W, m + s * 2.4, s * 7.5 * (0.6 + easeBack(p * 1.6) * 0.4), c.ink)
    if (p > 0.35) centreBody(ctx, c, 'Your year with Hermes Agent', W, m + s * 4.4, s * 0.95)
    if (p > 0.55) centreLabel(ctx, c, agentCount(data) > 1 ? `across all ${agentCount(data)} of your agents` : 'one agent, one whole year', W, m + s * 5.7, s * 0.55)
  },
  messages(ctx, c, data, W, H, s, p) {
    const m = H / 2
    centreLabel(ctx, c, 'You sent Hermes', W, m - s * 3.6, s * 0.7)
    bigNumber(ctx, c, fmt(countUp(data.totals.messages, p)), W, m + s * 2, s * 6, c.accent)
    centreLabel(ctx, c, 'messages', W, m + s * 3.5, s * 0.7)
    if (p > 0.5) centreBody(ctx, c, `${fmt(data.totals.sessions)} sessions · ${fmt(data.totals.active_days)} active days`, W, m + s * 5.1, s * 0.85)
  },
  calendar(ctx, c, data, W, H, s, p) {
    const m = H / 2
    const daily = data.calendar.daily
    const start = new Date(`${data.calendar.start}T00:00:00`)
    const offset = (start.getDay() + 6) % 7
    const weeks = Math.ceil((daily.length + offset) / 7)
    const rows = H > W * 1.2 ? 2 : 1
    const across = Math.ceil(weeks / rows)
    const cell = Math.min((W * 0.86) / across, s * 0.9)
    const bandH = cell * 7
    const blockH = rows * bandH + (rows - 1) * cell * 1.4
    const left = (W - cell * across) / 2
    const top = m - blockH / 2 + s * 0.8
    const max = Math.max(1, ...daily)
    const shown = Math.floor(daily.length * ease(p * 1.3))
    for (let i = 0; i < daily.length; i += 1) {
      const slot = i + offset
      const week = Math.floor(slot / 7)
      const band = Math.min(rows - 1, Math.floor(week / across))
      const value = i < shown ? daily[i] : 0
      const step = value ? Math.min(4, 1 + Math.floor((value / max) * 4)) : 0
      ctx.fillStyle = step ? rgba(c.accent, [0, 0.32, 0.55, 0.78, 1][step]) : rgba(c.ink, 0.07)
      ctx.fillRect(left + (week - band * across) * cell, top + band * (bandH + cell * 1.4) + (slot % 7) * cell, cell * 0.82, cell * 0.82)
    }
    centreLabel(ctx, c, `Your ${data.year} in Hermes`, W, top - s * 3.9, s * 0.7)
    bigNumber(ctx, c, `${fmt(countUp(data.totals.active_days, p))} days`, W, top - s * 1.1, s * 2.6, c.ink)
    const month = data.peaks.month
    if (p > 0.5 && month) centreBody(ctx, c, `Busiest month: ${month.name}`, W, top + blockH + s * 1.7, s * 0.9)
  },
  hour(ctx, c, data, W, H, s, p, pulse) {
    const hourly = data.calendar.hourly || []
    const tall = H > W * 1.2
    const radius = s * (tall ? 6.4 : 4.4)
    const cx = W / 2
    const cy = H / 2 - s * (tall ? 3.6 : 2.8)
    const k = radius / CLOCK.tick
    const peak = data.peaks.hour ? data.peaks.hour.hour : -1
    const window = CHRONO_WINDOWS[data.peaks.chronotype.key] || CHRONO_WINDOWS.day
    const grow = ease(Math.min(1, p * 1.6))
    const map = ([x, y]) => [cx + (x - 50) * k * grow, cy + (y - 50) * k * grow]
    ctx.lineCap = 'round'
    ctx.strokeStyle = rgba(c.ink, 0.18)
    ctx.lineWidth = Math.max(1, s * 0.05)
    ctx.beginPath()
    ctx.arc(cx, cy, radius, 0, Math.PI * 2)
    ctx.stroke()
    for (let hour = 0; hour < 24; hour += 1) {
      const lit = hour >= window[0] && hour < window[1]
      const major = hour % 6 === 0
      const angle = hourAngle(hour)
      ctx.strokeStyle = lit ? c.accent : rgba(c.ink, major ? 0.7 : 0.3)
      ctx.lineWidth = Math.max(1.5, s * (major ? 0.13 : 0.08))
      ctx.beginPath()
      ctx.moveTo(cx + Math.cos(angle) * (radius - s * (major ? 0.28 : 0.1)), cy + Math.sin(angle) * (radius - s * (major ? 0.28 : 0.1)))
      ctx.lineTo(cx + Math.cos(angle) * (radius + s * 0.15), cy + Math.sin(angle) * (radius + s * 0.15))
      ctx.stroke()
    }
    ctx.strokeStyle = c.accent
    ctx.lineWidth = Math.max(3, s * 0.28)
    ctx.beginPath()
    ctx.arc(cx, cy, CLOCK.band * k, hourAngle(window[0]), hourAngle(window[0]) + (hourAngle(window[1]) - hourAngle(window[0])) * ease(Math.min(1, p * 1.3)))
    ctx.stroke()
    if (hourly.length === 24) {
      const points = clockPoints(hourly).map(map)
      const n = points.length
      const at = i => points[(i + n) % n]
      ctx.beginPath()
      ctx.moveTo(at(0)[0], at(0)[1])
      for (let i = 0; i < n; i += 1) {
        const [p0, p1, p2, p3] = [at(i - 1), at(i), at(i + 1), at(i + 2)]
        ctx.bezierCurveTo(p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6, p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6, p2[0], p2[1])
      }
      ctx.closePath()
      ctx.fillStyle = rgba(c.accent, 0.2)
      ctx.fill()
      ctx.strokeStyle = c.accent
      ctx.lineWidth = Math.max(2, s * 0.12)
      ctx.stroke()
      if (peak >= 0) {
        const turn = ease(Math.min(1, Math.max(0, (p - 0.15) * 1.8)))
        const angle = hourAngle((peak + 0.5) * turn)
        const reach = Math.hypot(points[peak][0] - cx, points[peak][1] - cy)
        ctx.strokeStyle = c.ink
        ctx.lineWidth = Math.max(2, s * 0.12)
        ctx.beginPath()
        ctx.moveTo(cx, cy)
        ctx.lineTo(cx + Math.cos(angle) * reach, cy + Math.sin(angle) * reach)
        ctx.stroke()
        ctx.fillStyle = c.accent
        ctx.beginPath()
        ctx.arc(cx + Math.cos(angle) * reach, cy + Math.sin(angle) * reach, s * 0.32 * (1 + pulse * 0.15), 0, Math.PI * 2)
        ctx.fill()
      }
    }
    ctx.fillStyle = c.deep
    ctx.strokeStyle = c.ink
    ctx.lineWidth = Math.max(2, s * 0.1)
    ctx.beginPath()
    ctx.arc(cx, cy, s * 0.42 * grow, 0, Math.PI * 2)
    ctx.fill()
    ctx.stroke()
    ctx.lineCap = 'butt'
    const below = cy + radius * 1.2 + s * (tall ? 1.8 : 1.4)
    centreLabel(ctx, c, 'Your peak hour', W, below, s * 0.7)
    bigNumber(ctx, c, data.peaks.hour ? data.peaks.hour.label : '—', W, below + s * 3.2, s * 3.4 * (1 + pulse * 0.03), c.accent)
    if (p > 0.4) centreBody(ctx, c, data.peaks.chronotype.label, W, below + s * 4.7, s * 0.95)
  },
  shipping(ctx, c, data, W, H, s, p) {
    const m = H / 2
    const ship = data.shipping
    const lead = ship.pushes ? ['git pushes', ship.pushes] : ['commits', ship.commits]
    centreLabel(ctx, c, 'Shipped with Hermes', W, m - s * 3.6, s * 0.7)
    bigNumber(ctx, c, fmt(countUp(lead[1], p)), W, m + s * 2, s * 6, c.chips[1] || c.accent)
    centreLabel(ctx, c, lead[0], W, m + s * 3.5, s * 0.7)
    const rest = []
    if (ship.pushes && ship.commits) rest.push(`${fmt(ship.commits)} commits`)
    if (ship.prs) rest.push(`${fmt(ship.prs)} PRs`)
    if (ship.tests) rest.push(`${fmt(ship.tests)} test runs`)
    if (p > 0.45 && rest.length) centreBody(ctx, c, rest.slice(0, 2).join(' · '), W, m + s * 5.1, s * 0.9)
  },
  mood(ctx, c, data, W, H, s, p) {
    const m = H / 2
    const lead = moodLead(data.mood)
    const shake = lead.tone === 'mad' && p < 0.5
    ctx.save()
    ctx.translate(shake ? Math.sin(p * 90) * s * 0.25 * (1 - p * 2) : 0, 0)
    centreLabel(ctx, c, lead.label, W, m - s * 3.6, s * 0.7)
    bigNumber(ctx, c, `${fmt(countUp(lead.value, p))}×`, W, m + s * 2.2, s * 6.5, (lead.tone === 'kind' ? c.chips[0] : c.chips[2]) || c.accent)
    ctx.restore()
    if (p > 0.5) centreBody(ctx, c, lead.note, W, m + s * 4, s * 0.95)
  },
  model(ctx, c, data, W, H, s, p) {
    const m = H / 2
    const lead = data.models.top[0]
    const name = lead.model.toUpperCase()
    centreLabel(ctx, c, 'Your most-used model', W, m - s * 3, s * 0.7)
    bigNumber(ctx, c, name.slice(0, Math.ceil(name.length * ease(p * 1.8))), W, m + s * 0.6, s * 3.6, c.chips[4] || c.ink)
    const barW = Math.min(W * 0.7, s * 16)
    const x = (W - barW) / 2
    ctx.fillStyle = rgba(c.ink, 0.12)
    roundedRect(ctx, x, m + s * 1.6, barW, s * 0.5, s * 0.25)
    ctx.fill()
    ctx.fillStyle = c.accent
    roundedRect(ctx, x, m + s * 1.6, Math.max(s * 0.5, barW * lead.share * ease(p * 1.4)), s * 0.5, s * 0.25)
    ctx.fill()
    if (p > 0.4) centreBody(ctx, c, `${Math.round(lead.share * 100)}% of your tokens · ${data.models.distinct} models in all`, W, m + s * 3.6, s * 0.85)
  },
  pantheon(ctx, c, data, W, H, s, p) {
    const rows = (data.agents || []).slice(0, 5)
    const badges = superlatives(data.agents || [])
    const width = Math.min(W * 0.84, s * 18)
    const x = (W - width) / 2
    const rowH = Math.min(s * 2.4, (H * 0.5) / rows.length)
    const blockH = s * 4.4 + rows.length * rowH
    const head = H / 2 - blockH / 2
    centreLabel(ctx, c, 'Your pantheon', W, head + s * 0.7, s * 0.7)
    bigNumber(ctx, c, `${agentCount(data)} agents`, W, head + s * 3.4, s * 2.8, c.ink)
    const top = head + s * 4.4
    const max = Math.max(1, ...rows.map(row => row.messages))
    rows.forEach((row, i) => {
      const local = ease((p - i * 0.08) * 2.2)
      if (local <= 0) return
      const y = top + i * rowH
      ctx.globalAlpha = local
      ctx.font = `700 ${rowH * 0.42}px ${DISPLAY_FONT}`
      ctx.fillStyle = c.ink
      ctx.textBaseline = 'alphabetic'
      ctx.fillText(row.name.toUpperCase(), x + (1 - local) * s * 2, y + rowH * 0.42)
      const badge = badges[row.name]
      if (badge) {
        ctx.font = `600 ${rowH * 0.2}px ${MONO_FONT}`
        ctx.fillStyle = c.chips[i % c.chips.length]
        const text = badge.toUpperCase()
        ctx.fillText(text, x + width - ctx.measureText(text).width, y + rowH * 0.38)
      }
      ctx.fillStyle = rgba(c.ink, 0.1)
      ctx.fillRect(x, y + rowH * 0.55, width, rowH * 0.14)
      ctx.fillStyle = c.chips[i % c.chips.length]
      ctx.fillRect(x, y + rowH * 0.55, width * (row.messages / max) * local, rowH * 0.14)
      ctx.globalAlpha = 1
    })
  },
  sigil(ctx, c, data, W, H, s, p, pulse) {
    const radius = s * 6
    const cx = W / 2
    const cy = H / 2 - s * 1.6
    const glow = ctx.createRadialGradient(cx, cy, radius * 0.1, cx, cy, radius * 1.4)
    glow.addColorStop(0, rgba(c.glow || c.accent, 0.3 + pulse * 0.1))
    glow.addColorStop(1, rgba(c.glow || c.accent, 0))
    ctx.fillStyle = glow
    ctx.fillRect(cx - radius * 1.5, cy - radius * 1.5, radius * 3, radius * 3)
    ctx.save()
    ctx.beginPath()
    ctx.moveTo(cx, cy)
    ctx.arc(cx, cy, radius * 1.4, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ease(p * 1.4))
    ctx.closePath()
    ctx.clip()
    ctx.translate(cx, cy)
    ctx.rotate((1 - ease(p)) * -0.6)
    paintSigil(ctx, c, data, 0, 0, radius)
    ctx.restore()
    centreLabel(ctx, c, 'Your sigil', W, cy + radius * 1.4, s * 0.7)
    if (p > 0.4) centreBody(ctx, c, 'Drawn from your hours and days. Nobody else has this one.', W, cy + radius * 1.4 + s * 1.5, Math.min(s * 0.9, W / 34))
  },
  archetype(ctx, c, data, W, H, s, p, pulse) {
    const m = H / 2
    paintRays(ctx, c, W / 2, m, Math.hypot(W, H), 64, 0.06 + pulse * 0.08)
    centreLabel(ctx, c, 'This year you were', W, m - s * 3.2, s * 0.75)
    if (p > 0.12) {
      const name = data.archetype.name.toUpperCase()
      const size = fitFont(ctx, name, W * 0.88, s * 5.4, DISPLAY_FONT) * (1.5 - easeBack((p - 0.12) * 3) * 0.5)
      ctx.save()
      ctx.globalAlpha = Math.min(1, (p - 0.12) * 6)
      centreText(ctx, name, W, m + s * 1.6, size, c.accent, { ...c, chroma: true })
      ctx.restore()
    }
    if (p > 0.45) {
      ctx.font = `400 ${s * 0.9}px ${SANS_FONT}`
      wrapLines(ctx, data.archetype.tagline, W * 0.8).slice(0, 2).forEach((line, i) => centreBody(ctx, c, line, W, m + s * 3.5 + i * s * 1.25, s * 0.9))
    }
  },
  ascent(ctx, c, data, W, H, s, p) {
    const a = data.ascent
    const tall = H > W * 1.2
    const tiers = a.tiers
    const reached = a.tier_index
    const points = ascentPoints(tiers.length)
    const boxW = Math.min(W * 0.84, s * (tall ? 19 : 12), ((H * (tall ? 0.56 : 0.5)) * PEAK.width) / PEAK.height)
    const k = boxW / PEAK.width
    const boxH = PEAK.height * k
    const ox = (W - boxW) / 2
    const top = H / 2 - boxH / 2 + s * (tall ? 2.4 : 1.9)
    const map = ([x, y]) => [ox + x * k, top + y * k]
    const appear = ease(Math.min(1, p * 2.2))
    const climb = ease(Math.max(0, Math.min(1, (p - 0.14) / 0.56)))
    const along = climb * reached
    const shown = tiers[Math.min(reached, Math.floor(along + 1e-6))]
    centreLabel(ctx, c, 'Your ascent', W, top - s * (tall ? 4.4 : 3.6), s * 0.75)
    bigNumber(ctx, c, shown.toUpperCase(), W, top - s * (tall ? 1.1 : 0.9), s * (tall ? 2.8 : 2.2), along >= reached - 1e-6 ? c.accent : c.ink)
    const polygon = (spec, fill, stroke) => {
      const pairs = spec.split(' ').map(pair => map(pair.split(',').map(Number)))
      ctx.beginPath()
      pairs.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)))
      ctx.closePath()
      ctx.fillStyle = fill
      ctx.fill()
      if (stroke) {
        ctx.strokeStyle = stroke
        ctx.lineWidth = Math.max(1, 0.4 * k)
        ctx.lineJoin = 'round'
        ctx.stroke()
      }
    }
    ctx.save()
    ctx.globalAlpha = appear
    polygon(PEAK_RANGE, rgba(c.ink, 0.06))
    const [sx, sy] = map(PEAK.summit)
    const glow = ctx.createRadialGradient(sx, sy, 0, sx, sy, 22 * k)
    glow.addColorStop(0, rgba(c.accent, 0.45 * (0.8 + 0.2 * Math.sin(p * 18))))
    glow.addColorStop(1, rgba(c.accent, 0))
    ctx.fillStyle = glow
    ctx.fillRect(sx - 22 * k, sy - 22 * k, 44 * k, 44 * k)
    const fade = ctx.createLinearGradient(0, top + PEAK.summit[1] * k, 0, top + boxH)
    fade.addColorStop(0, rgba(c.accent, 0.32))
    fade.addColorStop(1, rgba(c.accent, 0))
    polygon(PEAK_RIDGE, fade, rgba(c.accent, 0.4))
    PEAK_STARS.forEach(([x, y, r, ms], i) => {
      const twinkle = Math.max(0, Math.sin(p * 9 + ms / 400 + i))
      const [px, py] = map([x, y])
      const size = r * 2 * k * (0.4 + 0.6 * twinkle)
      ctx.globalAlpha = appear * twinkle
      ctx.fillStyle = c.accent
      ctx.beginPath()
      ctx.moveTo(px, py - size)
      ctx.quadraticCurveTo(px, py, px + size, py)
      ctx.quadraticCurveTo(px, py, px, py + size)
      ctx.quadraticCurveTo(px, py, px - size, py)
      ctx.quadraticCurveTo(px, py, px, py - size)
      ctx.fill()
    })
    ctx.globalAlpha = appear
    const all = trailSamples(points).map(map)
    ctx.setLineDash([1.4 * k, 2.2 * k])
    ctx.strokeStyle = rgba(c.ink, 0.22)
    ctx.lineWidth = Math.max(1, 0.7 * k)
    ctx.lineCap = 'round'
    ctx.beginPath()
    all.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)))
    ctx.stroke()
    ctx.setLineDash([])
    const path = trailSamples(points.slice(0, reached + 1)).map(map)
    const upto = Math.max(1, Math.round(climb * (path.length - 1)))
    if (reached > 0) {
      ctx.strokeStyle = c.accent
      ctx.lineWidth = 1.5 * k
      ctx.shadowColor = c.accent
      ctx.shadowBlur = 2.4 * k
      ctx.beginPath()
      path.slice(0, upto + 1).forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)))
      ctx.stroke()
      ctx.shadowBlur = 0
    }
    points.forEach((point, i) => {
      const [x, y] = map(point)
      const side = point[2]
      const lit = i <= along + 1e-6
      const current = i === reached && lit
      if (current) {
        ctx.fillStyle = rgba(c.accent, 0.18)
        ctx.beginPath()
        ctx.arc(x, y, 5 * k, 0, Math.PI * 2)
        ctx.fill()
        const ring = (p * 2.4) % 1
        ctx.strokeStyle = rgba(c.accent, 0.9 * (1 - ring))
        ctx.lineWidth = Math.max(1, 0.4 * k)
        ctx.beginPath()
        ctx.arc(x, y, (2.4 + ring * 4.2) * k, 0, Math.PI * 2)
        ctx.stroke()
      }
      ctx.beginPath()
      ctx.arc(x, y, (current ? 2.3 : 1.5) * k, 0, Math.PI * 2)
      ctx.fillStyle = current ? c.accent : lit ? c.soft : c.bg
      ctx.fill()
      if (!lit) {
        ctx.strokeStyle = rgba(c.ink, 0.35)
        ctx.lineWidth = Math.max(1, 0.45 * k)
        ctx.stroke()
      }
      ctx.font = `${current ? 700 : 500} ${(current ? 4.1 : 3.5) * k}px ${MONO_FONT}`
      ctx.fillStyle = current ? c.ink : lit ? c.soft : rgba(c.ink, 0.3)
      ctx.textBaseline = 'middle'
      const label = tiers[i].toUpperCase()
      const width = ctx.measureText(label).width
      ctx.fillText(label, side < 0 ? x - 4.2 * k - width : x + 4.2 * k, y + 0.2 * k)
    })
    const flag = easeBack(Math.max(0, Math.min(1, (p - 0.72) / 0.14)))
    if (flag > 0) {
      const [hx, hy] = map(points[reached])
      ctx.save()
      ctx.translate(hx, hy - 2 * k)
      ctx.scale(flag, flag)
      ctx.strokeStyle = c.ink
      ctx.lineWidth = Math.max(1, 0.55 * k)
      ctx.beginPath()
      ctx.moveTo(0, 0)
      ctx.lineTo(0, -9 * k)
      ctx.stroke()
      ctx.fillStyle = c.accent
      ctx.beginPath()
      ctx.moveTo(0, -9 * k)
      ctx.lineTo(7 * k, -6.6 * k)
      ctx.lineTo(0, -4.2 * k)
      ctx.closePath()
      ctx.fill()
      ctx.restore()
    }
    ctx.restore()
    const tail = a.next_tier ? `${a.next_at - a.score} more to ${a.next_tier}` : 'The summit'
    ctx.font = `600 ${s}px ${MONO_FONT}`
    const spaced = tail.toUpperCase().split('').join(String.fromCharCode(8202))
    centreLabel(ctx, c, tail, W, top + boxH + s * (tall ? 1.8 : 1.2), Math.min(s * 0.62, (W * 0.84 * s) / ctx.measureText(spaced).width))
  },
  outro(ctx, c, data, W, H, s, p, pulse, card) {
    const a = p > 0.55 ? Math.min(1, (p - 0.55) * 5) : 0
    const barH = s * 2.4
    const room = H - barH * ease(a)
    const zoom = (1.08 - ease(p * 1.5) * 0.08) * (room / H)
    ctx.fillStyle = c.deep
    ctx.fillRect(0, 0, W, H)
    ctx.save()
    ctx.translate(W / 2, room / 2)
    ctx.scale(zoom, zoom)
    ctx.drawImage(card, -W / 2, -H / 2, W, H)
    ctx.restore()
    if (a > 0) {
      ctx.globalAlpha = a
      ctx.fillStyle = c.accent
      ctx.fillRect(0, H - barH, W, barH)
      ctx.font = `700 ${s * 0.95}px ${DISPLAY_FONT}`
      ctx.fillStyle = c.light ? c.bg : c.deep
      ctx.textBaseline = 'middle'
      const text = 'GET YOURS · CADENCE FOR HERMES AGENT'
      const size = fitFont(ctx, text, W * 0.9, s * 0.95, DISPLAY_FONT)
      ctx.font = `700 ${size}px ${DISPLAY_FONT}`
      ctx.fillText(text, (W - ctx.measureText(text).width) / 2, H - barH / 2)
      ctx.globalAlpha = 1
    }
  }
}

function paintTransition(ctx, kind, p, W, H, c, drawNew) {
  const k = ease(p)
  if (kind === 'punch') {
    ctx.save()
    ctx.globalAlpha = k
    ctx.translate(W / 2, H / 2)
    ctx.scale(1.25 - k * 0.25, 1.25 - k * 0.25)
    ctx.translate(-W / 2, -H / 2)
    drawNew()
    ctx.restore()
  } else if (kind === 'wipe') {
    ctx.save()
    ctx.beginPath()
    const edge = -W * 0.4 + (W * 1.8) * k
    ctx.moveTo(0, 0)
    ctx.lineTo(edge, 0)
    ctx.lineTo(edge - W * 0.4, H)
    ctx.lineTo(0, H)
    ctx.closePath()
    ctx.clip()
    drawNew()
    ctx.restore()
    ctx.fillStyle = c.accent
    ctx.beginPath()
    ctx.moveTo(edge, 0)
    ctx.lineTo(edge + W * 0.03, 0)
    ctx.lineTo(edge - W * 0.37, H)
    ctx.lineTo(edge - W * 0.4, H)
    ctx.closePath()
    ctx.fill()
  } else if (kind === 'iris') {
    ctx.save()
    ctx.beginPath()
    ctx.arc(W / 2, H / 2, Math.hypot(W, H) * 0.55 * k, 0, Math.PI * 2)
    ctx.clip()
    drawNew()
    ctx.restore()
  } else {
    drawNew()
    const slices = 9
    for (let i = 0; i < slices; i += 1) {
      const y = ((i * 7919) % 97) / 97 * H
      const h = H * (0.015 + ((i * 31) % 7) / 200)
      const shift = (1 - k) * W * (((i * 13) % 5) - 2) * 0.03
      ctx.drawImage(ctx.canvas, 0, y, W, h, shift, y, W, h)
    }
    ctx.fillStyle = rgba(WING_RED, 0.18 * (1 - k))
    ctx.fillRect(0, 0, W, H)
  }
}

function paintVideoChrome(ctx, c, data, W, H, s) {
  ctx.save()
  ctx.globalAlpha = 0.75
  tileLabel(ctx, c, `Hermes Wrapped ${data.year}`, s * 1.1, s * 1.1, s * 0.5)
  ctx.globalAlpha = 0.5
  centreLabel(ctx, c, 'Cadence for Hermes Agent', W, H - s * 1.1, s * 0.45)
  ctx.restore()
}

function paintVideoFrame(ctx, run, t) {
  const { plan, data, c, W, H, backdrop, card, fx } = run
  const s = Math.min(W, H) / 22
  const index = Math.max(0, plan.scenes.findIndex((scene, i) => t >= scene.start && (i === plan.scenes.length - 1 || t < plan.scenes[i + 1].start)))
  const scene = plan.scenes[index]
  const local = Math.min(1, (t - scene.start) / scene.length)
  const beatPhase = (t / plan.beat) % 1
  const pulse = Math.pow(1 - beatPhase, 4)
  const draw = (target, at) => {
    ctx.drawImage(backdrop, 0, 0)
    if (fx) paintVideoTexture(ctx, fx, scene.key, t, scene, pulse)
    VIDEO_SCENES[target.key](ctx, c, data, W, H, s, at, pulse, card)
  }
  const swap = Math.min(0.42, plan.beat * 0.9)
  if (index > 0 && t - scene.start < swap) {
    const previous = plan.scenes[index - 1]
    draw(previous, 1)
    if (fx && index % 2 === 1) ditherDissolve(ctx, fx, (t - scene.start) / swap, W, H, c, () => draw(scene, local))
    else paintTransition(ctx, scene.transition, (t - scene.start) / swap, W, H, c, () => draw(scene, local))
  } else {
    draw(scene, local)
  }
  if (scene.key !== 'outro') paintVideoChrome(ctx, c, data, W, H, s)
  const progress = Math.min(1, t / plan.duration)
  ctx.fillStyle = rgba(c.ink, 0.16)
  ctx.fillRect(0, 0, W, Math.max(3, s * 0.1))
  ctx.fillStyle = c.accent
  ctx.fillRect(0, 0, W * progress, Math.max(3, s * 0.1))
}

function midiHz(note) {
  return 440 * Math.pow(2, (note - 69) / 12)
}

function noiseBuffer(audio) {
  const buffer = audio.createBuffer(1, audio.sampleRate, audio.sampleRate)
  const channel = buffer.getChannelData(0)
  let seed = 7
  for (let i = 0; i < channel.length; i += 1) {
    seed = (seed * 16807) % 2147483647
    channel[i] = (seed / 2147483647) * 2 - 1
  }
  return buffer
}

function scoreChance(b, i) {
  const x = Math.sin(b * 12.9898 + i * 78.233) * 43758.5453
  return x - Math.floor(x)
}

function roomBuffer(audio, seconds) {
  const length = Math.floor(audio.sampleRate * seconds)
  const buffer = audio.createBuffer(2, length, audio.sampleRate)
  let seed = 11
  for (let side = 0; side < 2; side += 1) {
    const channel = buffer.getChannelData(side)
    for (let i = 0; i < length; i += 1) {
      seed = (seed * 16807) % 2147483647
      channel[i] = ((seed / 2147483647) * 2 - 1) * Math.pow(1 - i / length, 3)
    }
  }
  return buffer
}

function scoreKit(audio, out, mood) {
  const noise = noiseBuffer(audio)
  const bus = audio.createGain()
  bus.gain.value = 0.9
  const squash = audio.createDynamicsCompressor()
  squash.threshold.value = -14
  squash.ratio.value = 4
  bus.connect(squash)
  squash.connect(out)
  const room = audio.createConvolver()
  room.buffer = roomBuffer(audio, 3.2)
  const roomLevel = audio.createGain()
  roomLevel.gain.value = 0.55
  room.connect(roomLevel)
  roomLevel.connect(bus)
  const echo = audio.createDelay(2)
  echo.delayTime.value = (60 / mood.bpm) * 0.75
  const echoBack = audio.createGain()
  echoBack.gain.value = 0.38
  echo.connect(echoBack)
  echoBack.connect(echo)
  echo.connect(room)
  const wet = (node, level, delayed) => {
    const send = audio.createGain()
    send.gain.value = level
    node.connect(send)
    send.connect(delayed ? echo : room)
  }
  const envelope = (amp, at, rise, level, length, release) => {
    amp.gain.setValueAtTime(0.0001, at)
    amp.gain.exponentialRampToValueAtTime(level, at + rise)
    amp.gain.setValueAtTime(level, at + Math.max(rise, length - release))
    amp.gain.exponentialRampToValueAtTime(0.0001, at + length)
  }
  const tone = (type, freq, at, length, level, cutoff) => {
    const osc = audio.createOscillator()
    const amp = audio.createGain()
    const filter = audio.createBiquadFilter()
    osc.type = type
    osc.frequency.setValueAtTime(freq, at)
    filter.type = 'lowpass'
    filter.frequency.setValueAtTime(cutoff || 4000, at)
    amp.gain.setValueAtTime(0.0001, at)
    amp.gain.exponentialRampToValueAtTime(level, at + 0.012)
    amp.gain.exponentialRampToValueAtTime(0.0001, at + length)
    osc.connect(filter)
    filter.connect(amp)
    amp.connect(bus)
    osc.start(at)
    osc.stop(at + length + 0.05)
  }
  const hiss = (at, length, level, type, from, to) => {
    const src = audio.createBufferSource()
    const filter = audio.createBiquadFilter()
    const amp = audio.createGain()
    src.buffer = noise
    filter.type = type
    filter.frequency.setValueAtTime(from, at)
    if (to) filter.frequency.exponentialRampToValueAtTime(to, at + length)
    amp.gain.setValueAtTime(0.0001, at)
    amp.gain.exponentialRampToValueAtTime(level, at + Math.min(0.01, length / 4))
    amp.gain.exponentialRampToValueAtTime(0.0001, at + length)
    src.connect(filter)
    filter.connect(amp)
    amp.connect(bus)
    src.start(at)
    src.stop(at + length + 0.05)
    return amp
  }
  const choir = (notes, at, length, level, open) => {
    const amp = audio.createGain()
    const vowels = [[open ? 780 : 520, 0.9], [open ? 1180 : 880, 0.55], [2600, 0.12]].map(([freq, gain]) => {
      const filter = audio.createBiquadFilter()
      const share = audio.createGain()
      filter.type = 'bandpass'
      filter.frequency.setValueAtTime(freq, at)
      filter.Q.value = 5
      share.gain.value = gain
      filter.connect(share)
      share.connect(amp)
      return filter
    })
    const end = at + length + 1.6
    notes.forEach(n => [-9, 0, 9].forEach(cents => {
      const osc = audio.createOscillator()
      osc.type = 'sawtooth'
      osc.frequency.setValueAtTime(midiHz(n), at)
      osc.detune.setValueAtTime(cents, at)
      vowels.forEach(filter => osc.connect(filter))
      osc.start(at)
      osc.stop(end + 0.05)
    }))
    envelope(amp, at, Math.min(0.5, length * 0.25), level, length + 1.6, 1.8)
    amp.connect(bus)
    wet(amp, 0.9)
  }
  const drop = (n, at, level, side) => {
    const osc = audio.createOscillator()
    const amp = audio.createGain()
    const pan = audio.createStereoPanner()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(midiHz(n), at)
    amp.gain.setValueAtTime(0.0001, at)
    amp.gain.exponentialRampToValueAtTime(level, at + 0.004)
    amp.gain.exponentialRampToValueAtTime(0.0001, at + 0.7)
    pan.pan.setValueAtTime(side, at)
    osc.connect(amp)
    amp.connect(pan)
    pan.connect(bus)
    wet(pan, 0.6, true)
    osc.start(at)
    osc.stop(at + 0.75)
  }
  const thump = (at, level = 0.6) => {
    const osc = audio.createOscillator()
    const amp = audio.createGain()
    osc.frequency.setValueAtTime(mood.feel === 'heavy' ? 110 : 90, at)
    osc.frequency.exponentialRampToValueAtTime(42, at + 0.22)
    amp.gain.setValueAtTime(level, at)
    amp.gain.exponentialRampToValueAtTime(0.0001, at + 0.6)
    osc.connect(amp)
    amp.connect(bus)
    wet(amp, 0.3)
    osc.start(at)
    osc.stop(at + 0.65)
    wet(hiss(at, 0.12, level * 0.25, 'lowpass', 500), 0.4)
  }
  const kick = (at, level = 0.9) => thump(at, level)
  const snare = (at, level = 0.32) => hiss(at, 0.18, level, 'bandpass', 1800)
  const hat = (at, level = 0.1) => hiss(at, 0.05, level, 'highpass', 7000)
  const impact = at => {
    thump(at, 1)
    wet(hiss(at, 1.4, 0.2, 'lowpass', 2400, 120), 0.7)
    tone('sine', midiHz(mood.root - 12), at, 1.6, 0.45, 300)
  }
  const whoosh = at => wet(hiss(at - 0.25, 0.4, 0.1, 'bandpass', 600, 5000), 0.5)
  const riser = (at, length) => hiss(at - length, length, 0.14, 'bandpass', 300, 9000)
  const note = degree => {
    const octave = Math.floor(degree / mood.scale.length)
    const step = ((degree % mood.scale.length) + mood.scale.length) % mood.scale.length
    return mood.root + 12 * octave + mood.scale[step]
  }
  const bloom = at => {
    ;[9, 7, 4, 2, 0, -3].forEach((degree, i) => drop(note(degree) + 24, at + i * 0.06, 0.09 - i * 0.008, i % 2 ? 0.5 : -0.5))
  }
  return { bus, tone, hiss, kick, snare, hat, impact, whoosh, riser, note, choir, drop, thump, bloom }
}

const SCORE_SHAPES = { minor: [0, 5, 3, 6], major: [0, 5, 1, 4] }
const SCORE_SPAN = 8
const SCORE_RAIN = [0, 2, 4, 7, 9]

function scoreBeat(kit, mood, b, at, beat, part) {
  const { tone, hat, note, choir, drop, thump } = kit
  const shape = mood.scale[2] === 3 ? SCORE_SHAPES.minor : SCORE_SHAPES.major
  const chord = shape[Math.floor(b / SCORE_SPAN) % shape.length]
  const pos = b % SCORE_SPAN
  const drive = mood.feel === 'house' || mood.feel === 'heavy'
  if (pos === 0) {
    const voices = [note(chord), note(chord + 2), note(chord + 4)].map(n => n + 12)
    if (part === 'finale') voices.push(note(chord) + 24)
    choir(voices, at, beat * SCORE_SPAN, part === 'intro' ? 0.05 : 0.065, part !== 'intro')
    tone('sine', midiHz(note(chord) - 12), at, beat * SCORE_SPAN, 0.16, 300)
  }
  const density = part === 'groove' ? 0.34 : part === 'intro' ? 0.24 : 0.14
  for (let i = 0; i < 4; i += 1) {
    if (scoreChance(b, i) >= density) continue
    const pick = SCORE_RAIN[Math.floor(scoreChance(b, i + 9) * SCORE_RAIN.length)]
    drop(note(chord + pick) + 24, at + (i * beat) / 4, 0.04 + 0.04 * scoreChance(b, i + 3), scoreChance(b, i + 5) * 1.4 - 0.7)
  }
  if (part !== 'groove') return
  if (drive) {
    thump(at, 0.55)
    hat(at + beat / 2, 0.04)
    tone('sawtooth', midiHz(note(chord)), at, beat * 0.3, 0.045, 900)
  } else {
    if (pos % 4 === 0) thump(at, 0.55)
    if (pos % 4 === 2) thump(at, 0.28)
    hat(at + beat / 2, 0.025)
    if (pos % 2 === 0) tone('sawtooth', midiHz(note(chord)), at, beat * 0.35, 0.04, 800)
  }
}

function scoreVideo(audio, out, plan, t0) {
  const { mood, beat } = plan
  const kit = scoreKit(audio, out, mood)
  const { whoosh, riser, impact } = kit
  const sceneAt = key => plan.scenes.find(scene => scene.key === key)
  const intro = plan.scenes[0]
  const finale = plan.scenes[plan.scenes.length - 1]
  const reveal = sceneAt('archetype')
  for (let b = 0; b < plan.beats; b += 1) {
    const time = b * beat
    const part = time < intro.length - 0.01 ? 'intro' : time >= finale.start - 0.01 ? 'finale' : 'groove'
    scoreBeat(kit, mood, b, t0 + time, beat, part)
  }
  plan.scenes.forEach((scene, i) => {
    if (i) whoosh(t0 + scene.start)
  })
  if (reveal) {
    riser(t0 + reveal.start, Math.min(reveal.start, beat * 4))
    impact(t0 + reveal.start + reveal.length * 0.12)
  }
  impact(t0 + plan.scenes[1].start)
  impact(t0 + finale.start)
}

const MUSIC_LEVEL = 0.32
const MUSIC_AHEAD = 0.6
const liveMusic = { current: null }

function audioContextClass() {
  if (typeof AudioContext === 'function') return AudioContext
  if (typeof webkitAudioContext === 'function') return webkitAudioContext
  return null
}

function quietly(promise) {
  if (promise && typeof promise.catch === 'function') promise.catch(() => undefined)
}

function createStoryMusic(initialMood) {
  const Audio = audioContextClass()
  if (!Audio) return null
  let mood = initialMood
  let audio = null
  let master = null
  let kit = null
  let timer = null
  let next = 0
  let beatIndex = 0
  let part = 'intro'
  let muted = false
  let held = false
  let away = false
  const beat = () => 60 / mood.bpm
  const live = () => Boolean(audio) && !muted && !held && !away
  const fade = seconds => {
    if (!master) return
    const now = audio.currentTime
    const target = live() ? MUSIC_LEVEL : 0.0001
    master.gain.cancelScheduledValues(now)
    master.gain.setValueAtTime(Math.max(0.0001, master.gain.value || 0.0001), now)
    master.gain.exponentialRampToValueAtTime(target, now + seconds)
  }
  const pump = () => {
    if (!audio || audio.state !== 'running' || muted || away) return
    if (next < audio.currentTime) next = audio.currentTime + 0.05
    while (next < audio.currentTime + MUSIC_AHEAD) {
      scoreBeat(kit, mood, beatIndex, next, beat(), part)
      beatIndex += 1
      next += beat()
    }
  }
  const settle = () => {
    if (!audio) return
    if (live()) {
      quietly(audio.resume())
      fade(0.8)
      pump()
    } else {
      fade(0.25)
      setTimeout(() => {
        if (audio && !live() && audio.state === 'running' && (muted || away)) quietly(audio.suspend())
      }, 320)
    }
  }
  return {
    get started() { return Boolean(audio) },
    get playing() { return Boolean(audio) && audio.state === 'running' && live() },
    get mood() { return mood },
    start() {
      muted = false
      if (!audio) {
        audio = new Audio()
        master = audio.createGain()
        master.gain.value = 0.0001
        master.connect(audio.destination)
        kit = scoreKit(audio, master, mood)
        timer = setInterval(pump, 120)
        quietly(audio.resume())
        fade(0.3)
        kit.bloom(audio.currentTime + 0.05)
        pump()
        return
      }
      settle()
    },
    setMuted(value) {
      muted = Boolean(value)
      settle()
    },
    hold(value) {
      held = Boolean(value)
      settle()
    },
    setAway(value) {
      away = Boolean(value)
      settle()
    },
    setPart(value) {
      part = value
    },
    setMood(value) {
      if (!value || value === mood) return
      mood = value
      if (!audio) return
      const old = kit
      kit = scoreKit(audio, master, mood)
      setTimeout(() => old.bus.disconnect(), 2000)
    },
    cue(kind) {
      if (!audio || !live() || audio.state !== 'running') return
      const at = audio.currentTime + 0.03
      if (kind === 'impact') kit.impact(at + 0.05)
      else kit.whoosh(at + 0.25)
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
      if (audio) quietly(audio.close())
      audio = null
      master = null
    }
  }
}

function musicPart(key) {
  return key === 'intro' || key === 'share' ? 'intro' : 'groove'
}

function nextFrame(callback) {
  if (typeof document !== 'undefined' && document.hidden) setTimeout(callback, 33)
  else requestAnimationFrame(callback)
}

function pickVideoType(Recorder = typeof MediaRecorder === 'function' ? MediaRecorder : null) {
  if (!Recorder || typeof Recorder.isTypeSupported !== 'function') return null
  const options = [
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1.4D401F,mp4a.40.2',
    'video/mp4;codecs=avc1.42E01F,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a',
    'video/mp4;codecs=avc1,opus',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4'
  ]
  const type = options.find(option => Recorder.isTypeSupported(option))
  if (!type) return null
  return { type, ext: type.startsWith('video/mp4') ? 'mp4' : 'webm', postable: type.includes('avc1') && type.includes('mp4a') }
}

function videoSize(size) {
  const spec = CARD_SIZES[size] || CARD_SIZES.story
  const scale = Math.min(1, 1080 / Math.min(spec.w, spec.h))
  return { w: Math.round((spec.w * scale) / 2) * 2, h: Math.round((spec.h * scale) / 2) * 2 }
}

function videoFileName(data, size, ext) {
  return `hermes-wrapped-${data.year}-${size}.${ext}`
}

async function recordWrappedVideo(options) {
  const music = liveMusic.current
  if (music) music.hold(true)
  try {
    return await recordVideoTake(options)
  } finally {
    if (music) music.hold(false)
  }
}

async function recordVideoTake({ canvas, data, colorway, size, handle, texture, onTick, cancelled }) {
  const kind = pickVideoType()
  const Audio = typeof AudioContext === 'function' ? AudioContext : typeof webkitAudioContext === 'function' ? webkitAudioContext : null
  if (!kind || !Audio || typeof canvas.captureStream !== 'function') throw new Error('Video needs a newer version of Hermes on this device')
  await loadCardFonts()
  const { w: W, h: H } = videoSize(size)
  canvas.width = W
  canvas.height = H
  const c = palette(colorway)
  const card = document.createElement('canvas')
  paintCard(card, { data, colorway, layout: 'poster', size, handle, texture })
  const fx = videoTexture(c, W, H, texture)
  const run = { plan: videoPlan(data), data, c, W, H, backdrop: videoBackdrop(c, W, H, !fx), card, fx }
  const ctx = canvas.getContext('2d')
  paintVideoFrame(ctx, run, 0)
  const audio = new Audio()
  await audio.resume()
  const tape = audio.createMediaStreamDestination()
  const out = audio.createGain()
  out.gain.value = 0.9
  out.connect(tape)
  out.connect(audio.destination)
  const stream = new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...tape.stream.getAudioTracks()])
  const recorder = new MediaRecorder(stream, { mimeType: kind.type, videoBitsPerSecond: 9000000, audioBitsPerSecond: 192000 })
  const chunks = []
  recorder.ondataavailable = event => { if (event.data && event.data.size) chunks.push(event.data) }
  const done = new Promise(resolve => { recorder.onstop = resolve })
  const t0 = audio.currentTime + 0.2
  scoreVideo(audio, out, run.plan, t0)
  recorder.start(500)
  await new Promise(resolve => {
    const frame = () => {
      const t = audio.currentTime - t0
      if (cancelled()) {
        resolve()
        return
      }
      paintVideoFrame(ctx, run, Math.max(0, t))
      onTick(Math.min(1, Math.max(0, t) / run.plan.duration))
      if (t >= run.plan.duration) resolve()
      else nextFrame(frame)
    }
    nextFrame(frame)
  })
  recorder.stop()
  await done
  stream.getTracks().forEach(track => track.stop())
  audio.close().catch(() => undefined)
  if (cancelled()) return null
  return { blob: new Blob(chunks, { type: kind.type.split(';')[0] }), name: videoFileName(data, size, kind.ext), postable: kind.postable, mood: run.plan.mood.label }
}

function VideoMaker({ c, data, colorway, size, handle, texture, onClose }) {
  const canvasRef = useRef(null)
  const stopRef = useRef(false)
  const [state, setState] = useState({ phase: 'recording', progress: 0, note: '' })
  useEffect(() => {
    let live = true
    stopRef.current = false
    recordWrappedVideo({
      canvas: canvasRef.current,
      data,
      colorway,
      size,
      handle,
      texture,
      onTick: progress => { if (live) setState(current => (current.phase === 'recording' ? { ...current, progress } : current)) },
      cancelled: () => stopRef.current
    }).then(result => {
      if (!live || !result) return
      saveBlob(result.blob, result.name)
      setState({ phase: 'done', progress: 1, note: `Saved ${result.name} with a ${result.mood} soundtrack.${result.postable ? '' : ' If X turns it down, convert it to an MP4 with H.264 video and AAC audio first.'}`, result })
    }).catch(error => {
      if (live) setState({ phase: 'error', progress: 0, note: error.message })
    })
    return () => {
      live = false
      stopRef.current = true
    }
  }, [])
  const share = async () => {
    try {
      const file = new File([state.result.blob], state.result.name, { type: state.result.blob.type })
      await navigator.share({ files: [file], text: caption(data) })
    } catch (error) {
      if (error && error.name !== 'AbortError') setState(current => ({ ...current, note: error.message }))
    }
  }
  const canShare = (() => {
    try {
      return state.phase === 'done' && navigator.canShare && navigator.canShare({ files: [new File([state.result.blob], state.result.name, { type: state.result.blob.type })] })
    } catch {
      return false
    }
  })()
  const seconds = Math.ceil(videoPlan(data).duration * (1 - state.progress))
  const pill = primary => ({ border: `1px solid ${primary ? c.accent : c.faint}`, background: primary ? c.accent : 'transparent', color: primary ? (c.light ? c.bg : c.deep) : c.ink, minHeight: 40 })
  return jsxs('div', {
    className: 'hw-video',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': 'Making your Wrapped video',
    style: { background: rgba(c.deep, 0.94), color: c.ink },
    onClick: event => event.stopPropagation(),
    onPointerDown: event => event.stopPropagation(),
    onKeyDown: event => {
      event.stopPropagation()
      if (event.key === 'Escape') onClose()
    },
    children: [
      jsx('canvas', { ref: canvasRef, 'aria-hidden': true, style: { maxWidth: '100%', maxHeight: '72%', width: 'auto', height: 'auto', borderRadius: 10, border: `1px solid ${c.faint}`, boxShadow: '0 18px 50px rgba(0,0,0,.4)' } }),
      jsx('div', { className: 'hw-mono', role: 'status', 'aria-live': 'polite', style: { fontSize: 11, letterSpacing: '.12em', textTransform: 'uppercase', color: c.soft, textAlign: 'center', maxWidth: 520 }, children: state.phase === 'recording' ? `Recording your video · ${seconds}s left · sound on` : state.note }),
      jsxs('div', {
        style: { display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' },
        children: [
          canShare ? jsx('button', { type: 'button', className: 'hw-pill', style: pill(true), onClick: share, children: 'Share video' }) : null,
          state.phase === 'done' ? jsx('button', { type: 'button', className: 'hw-pill', style: pill(!canShare), onClick: () => saveBlob(state.result.blob, state.result.name), children: 'Save again' }) : null,
          jsx('button', { type: 'button', className: 'hw-pill', style: pill(false), onClick: onClose, autoFocus: true, children: state.phase === 'recording' ? 'Cancel' : 'Close' })
        ]
      })
    ]
  })
}

function ShareSlide({ c, data, colorway, setColorway, setTexture, wide }) {
  const canvasRef = useRef(null)
  const [layout, setLayout] = useState(() => (CARD_LAYOUTS[readKey(WRAPPED_KEYS.layout, 'bento')] ? readKey(WRAPPED_KEYS.layout, 'bento') : 'bento'))
  const [size, setSize] = useState(() => (CARD_SIZES[readKey(WRAPPED_KEYS.size, 'story')] ? readKey(WRAPPED_KEYS.size, 'story') : 'story'))
  const [handle, setHandle] = useState(() => readKey(WRAPPED_KEYS.handle, ''))
  const [note, setNote] = useState('')
  const [fontsReady, setFontsReady] = useState(false)
  const [canShare, setCanShare] = useState(false)
  const [filming, setFilming] = useState(false)
  useEffect(() => {
    let live = true
    loadCardFonts().then(() => { if (live) setFontsReady(true) })
    return () => { live = false }
  }, [])
  useEffect(() => {
    const node = canvasRef.current
    if (node && !reducedMotion() && node.animate) node.animate([{ opacity: 0.35, transform: 'scale(.965)', filter: 'blur(3px)' }, { opacity: 1, transform: 'none', filter: 'none' }], { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)' })
  }, [colorway, layout, size])
  useEffect(() => {
    if (canvasRef.current) paintCard(canvasRef.current, { data, colorway, layout, size, handle, texture: c.texture })
  }, [data, colorway, layout, size, handle, fontsReady, c.texture])
  useEffect(() => {
    try {
      const probe = typeof File === 'function' ? new File([''], 'probe.png', { type: 'image/png' }) : null
      setCanShare(Boolean(probe && navigator.canShare && navigator.share && navigator.canShare({ files: [probe] })))
    } catch {
      setCanShare(false)
    }
  }, [])
  const remember = (key, value, set) => {
    set(value)
    saveView(key, value)
  }
  const flash = text => {
    setNote(text)
    setTimeout(() => setNote(current => (current === text ? '' : current)), 2600)
  }
  const stop = event => event.stopPropagation()
  const tilt = event => {
    const node = canvasRef.current
    if (!node || reducedMotion() || event.pointerType === 'touch') return
    const rect = node.getBoundingClientRect()
    const x = (event.clientX - rect.left) / rect.width - 0.5
    const y = (event.clientY - rect.top) / rect.height - 0.5
    node.style.transform = `perspective(900px) rotateY(${(x * 10).toFixed(2)}deg) rotateX(${(-y * 10).toFixed(2)}deg) scale(1.02)`
    node.style.filter = c.chroma ? `drop-shadow(${(-x * 6).toFixed(1)}px 0 rgba(242,0,0,.45)) drop-shadow(${(x * 6).toFixed(1)}px 0 rgba(121,242,0,.45))` : ''
  }
  const settle = () => {
    const node = canvasRef.current
    if (!node) return
    node.style.transform = ''
    node.style.filter = ''
  }
  const download = async () => {
    try {
      saveBlob(await canvasBlob(canvasRef.current), cardFileName(data, size, layout))
      flash('Saved the card')
    } catch (error) {
      flash(error.message)
    }
  }
  const downloadAll = async () => {
    try {
      for (const key of Object.keys(CARD_SIZES)) {
        const canvas = document.createElement('canvas')
        paintCard(canvas, { data, colorway, layout, size: key, handle, texture: c.texture })
        saveBlob(await canvasBlob(canvas), cardFileName(data, key, layout))
      }
      flash('Saved all five sizes')
    } catch (error) {
      flash(error.message)
    }
  }
  const share = async () => {
    try {
      const blob = await canvasBlob(canvasRef.current)
      const file = new File([blob], cardFileName(data, size, layout), { type: 'image/png' })
      await navigator.share({ files: [file], text: caption(data) })
    } catch (error) {
      if (error && error.name !== 'AbortError') flash(error.message)
    }
  }
  const copy = async () => {
    try {
      await copyText(caption(data))
      flash('Caption copied')
    } catch (error) {
      flash(error.message)
    }
  }
  const spec = CARD_SIZES[size]
  const buttonStyle = primary => ({
    border: `1px solid ${primary ? c.accent : c.faint}`,
    background: primary ? c.accent : 'transparent',
    color: primary ? (c.light ? c.bg : c.deep) : c.ink,
    minHeight: 40
  })
  return jsxs('div', {
    className: 'hw-slide hw-studio',
    style: { gap: wide ? 32 : 12, flexDirection: wide ? 'row' : 'column', cursor: 'auto', paddingBottom: wide ? 32 : u(5) },
    onClick: stop,
    onPointerDown: stop,
    children: [
      jsxs('div', {
        className: 'hw-pop',
        style: wide
          ? { flex: '1 1 58%', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 }
          : { flex: 'none', height: '46%', display: 'flex', flexDirection: 'column', gap: 10 },
        children: [
          jsx(Eyebrow, { c, children: 'Share your year' }),
          jsx('div', {
            style: { flex: '1 1 auto', minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' },
            children: jsx('canvas', {
              ref: canvasRef,
              className: 'hw-holo',
              onPointerMove: tilt,
              onPointerLeave: settle,
              role: 'img',
              'aria-label': `Hermes Wrapped ${data.year} share card, ${spec.label} size`,
              style: {
                maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto',
                aspectRatio: `${spec.w} / ${spec.h}`, borderRadius: 10, boxShadow: '0 18px 50px rgba(0,0,0,.35)', border: `1px solid ${c.faint}`
              }
            })
          })
        ]
      }),
      jsxs('div', {
        className: 'hw-scroll',
        style: {
          ...(wide
            ? { flex: '1 1 42%', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 18, overflowY: 'auto', paddingRight: 10 }
            : { flex: '1 1 auto', minHeight: 0, display: 'flex', flexDirection: 'column', gap: 16, overflowY: 'auto', paddingRight: 6 }),
          '--hw-thumb': rgba(c.ink, 0.2),
          '--hw-thumb-hot': c.accent
        },
        children: [
          jsx(Swatches, { c, value: colorway, onChange: setColorway }),
          setTexture ? jsx(Picker, { c, label: 'Style', aside: TEXTURE_ASIDE[c.texture || 'clean'], value: c.texture || 'clean', onChange: setTexture, options: TEXTURES.map(id => [id, TEXTURE_LABEL[id]]) }) : null,
          jsx(Picker, { c, label: 'Layout', aside: CARD_LAYOUTS[layout], value: layout, onChange: value => remember(WRAPPED_KEYS.layout, value, setLayout), options: Object.entries(CARD_LAYOUTS) }),
          jsx(Picker, { c, label: 'Size', aside: spec.detail, value: size, onChange: value => remember(WRAPPED_KEYS.size, value, setSize), options: Object.entries(CARD_SIZES).map(([id, row]) => [id, row.label]) }),
          jsxs('label', {
            style: { display: 'flex', flexDirection: 'column', gap: 8 },
            children: [
              jsx(SectionHead, { c, label: 'Handle on the card', aside: 'Optional' }),
              jsx('input', {
                value: handle,
                maxLength: 32,
                placeholder: '@you',
                spellCheck: false,
                onChange: event => remember(WRAPPED_KEYS.handle, event.target.value.replace(/[^\w.@-]/g, ''), setHandle),
                style: { background: c.ghost, color: c.ink, border: `1px solid ${c.faint}`, borderRadius: 10, padding: '10px 12px', fontSize: 16 }
              })
            ]
          }),
          jsx('div', { className: 'hw-body', style: { fontSize: 12, color: c.soft }, children: 'Cards and videos are made on this device. Nothing leaves it unless you share it. Chat titles and project names never go on a card.' }),
          jsxs('div', {
            style: { marginTop: 'auto', paddingTop: 8, display: 'flex', flexDirection: 'column', gap: 10 },
            children: [
              jsxs('div', {
                style: { display: 'flex', gap: 8 },
                children: [
                  jsx('button', { type: 'button', className: 'hw-pill', style: { ...buttonStyle(true), flex: 1, minHeight: 44, justifyContent: 'center' }, onClick: download, children: 'Save image' }),
                  jsx('button', { type: 'button', className: 'hw-pill', style: { ...buttonStyle(false), borderColor: c.accent, background: c.deep, flex: 1, minHeight: 44, justifyContent: 'center' }, onClick: () => setFilming(true), children: 'Save video' }),
                  canShare ? jsx('button', { type: 'button', className: 'hw-pill', style: { ...buttonStyle(false), minHeight: 44 }, onClick: share, children: 'Share' }) : null
                ]
              }),
              jsxs('div', {
                style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
                children: [
                  jsx('button', { type: 'button', className: 'hw-pill hw-quiet', style: { border: 0, background: 'transparent', color: c.soft, paddingLeft: 0 }, onClick: downloadAll, children: 'Save all sizes' }),
                  jsx('span', { 'aria-hidden': 'true', style: { color: c.faint }, children: '·' }),
                  jsx('button', { type: 'button', className: 'hw-pill hw-quiet', style: { border: 0, background: 'transparent', color: c.soft }, onClick: copy, children: 'Copy caption' }),
                  jsx('span', { role: 'status', 'aria-live': 'polite', className: 'hw-mono', style: { marginLeft: 'auto', fontSize: 11, color: c.accent }, children: note })
                ]
              })
            ]
          })
        ]
      }),
      filming ? jsx(VideoMaker, { c, data, colorway, size, handle, texture: c.texture, onClose: () => setFilming(false) }) : null
    ]
  })
}

function useStageSize(ref) {
  const [box, setBox] = useState({ w: 0, h: 0 })
  useEffect(() => {
    const node = ref.current
    if (!node) return undefined
    const measure = () => setBox({ w: node.clientWidth, h: node.clientHeight })
    measure()
    if (typeof ResizeObserver !== 'function') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return box
}

const FIRST_YEAR = 2026

function defaultYear(now = new Date()) {
  return Math.max(FIRST_YEAR, now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear())
}

function otherYearOf(year, now = new Date()) {
  const latest = defaultYear(now)
  const other = year === latest ? year - 1 : latest
  return other >= FIRST_YEAR ? other : null
}

function progressStyle(c, i, current, last, paused) {
  const base = { background: c.ink }
  if (i < current || (i === current && current === last)) return { ...base, transform: 'scaleX(1)' }
  if (i > current) return { ...base, transform: 'scaleX(0)' }
  return { ...base, animationDuration: `${SLIDE_MS}ms`, animationPlayState: paused ? 'paused' : 'running' }
}

function AgentMenu({ c, data, agent, setAgent, onClose, onMachines, place }) {
  const menuRef = useRef(null)
  const names = data.available_agents || []
  useEffect(() => {
    const items = menuRef.current ? Array.from(menuRef.current.children) : []
    const target = items.find(item => item.getAttribute('aria-checked') === 'true') || items[0]
    if (target) target.focus()
  }, [])
  const step = (event, by) => {
    const items = Array.from(menuRef.current.children)
    const at = items.indexOf(event.target)
    const next = items[(at + by + items.length) % items.length]
    if (next) { event.preventDefault(); next.focus() }
  }
  const counts = Object.fromEntries((data.agents || []).map(item => [item.name, item.messages]))
  const choose = next => {
    onClose()
    if (next !== agent) setAgent(next)
  }
  const row = (value, label, detail) => jsxs('button', {
    type: 'button',
    role: 'menuitemradio',
    'aria-checked': value === agent,
    style: { background: value === agent ? c.ghost : 'transparent', color: value === agent ? c.accent : c.ink },
    onClick: () => choose(value),
    children: [jsx('span', { children: label }), jsx('span', { style: { color: c.soft }, children: detail })]
  }, value || 'all')
  return jsxs('div', {
    ref: menuRef,
    className: 'hw-menu hw-scroll',
    role: 'menu',
    'aria-label': 'Choose an agent',
    style: { top: 'calc(100% + 6px)', left: 0, ...place, background: c.light ? c.bg : c.deep, color: c.ink, border: `1px solid ${c.faint}`, '--hw-thumb': rgba(c.ink, 0.2), '--hw-thumb-hot': c.accent },
    onKeyDown: event => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose() }
      else if (event.key === 'ArrowDown') step(event, 1)
      else if (event.key === 'ArrowUp') step(event, -1)
    },
    children: [
      row('', 'All agents', `${names.length}`),
      ...names.map(name => row(name, name, counts[name] != null && !agent ? compact(counts[name]) : '')),
      jsxs('button', {
        type: 'button',
        role: 'menuitem',
        style: { background: 'transparent', color: c.ink, borderTop: `1px solid ${c.faint}`, marginTop: 4 },
        onClick: () => { onClose(); onMachines() },
        children: [jsx('span', { children: 'Combine machines' }), jsx('span', { style: { color: c.soft }, children: (data.machines || []).length ? `${data.machines.length + 1}` : '+' })]
      }, 'machines')
    ]
  })
}

function WrappedStory({ data, year, setYear, agent = '', setAgent = () => undefined, reload = () => undefined }) {
  const rootRef = useRef(null)
  const [menu, setMenu] = useState(false)
  const [machines, setMachines] = useState(false)
  const stageRef = useRef(null)
  const box = useStageSize(rootRef)
  const slides = buildSlides(data)
  const [index, setIndex] = useState(0)
  const [paused, setPaused] = useState(() => reducedMotion())
  const [colorway, setColorwayState] = useState(() => {
    const stored = readKey(WRAPPED_KEYS.colorway, '')
    if (COLORWAYS[stored]) return stored
    return COLORWAYS[data.archetype.colorway] ? data.archetype.colorway : 'blue'
  })
  const [texture, setTextureState] = useState(() => {
    const stored = readKey(WRAPPED_KEYS.texture, '')
    return TEXTURES.includes(stored) ? stored : 'dither'
  })
  const c = { ...palette(colorway), texture }
  const mood = videoMood(data)
  const musicRef = useRef(undefined)
  if (musicRef.current === undefined) musicRef.current = createStoryMusic(mood)
  const music = musicRef.current
  const [sound, setSoundState] = useState(() => readKey(WRAPPED_KEYS.sound, 'on') !== 'off')
  const soundRef = useRef(sound)
  const last = slides.length - 1
  const current = Math.min(index, last)
  const [key, Slide] = slides[current]
  const pointerRef = useRef(null)
  if (!pointerRef.current) pointerRef.current = createPointer()
  const pointer = pointerRef.current
  const tapRef = useRef(null)
  const wipeRef = useRef({ id: 0, at: current, dir: 1, origin: null })
  if (wipeRef.current.at !== current) {
    wipeRef.current = { id: wipeRef.current.id + 1, at: current, dir: current > wipeRef.current.at ? 1 : -1, origin: tapRef.current }
    tapRef.current = null
  }
  const setTexture = next => {
    setTextureState(next)
    saveView(WRAPPED_KEYS.texture, next)
  }
  const [field, fieldAmount] = SLIDE_FIELD[key] || SLIDE_FIELD.words
  const setColorway = next => {
    setColorwayState(next)
    saveView(WRAPPED_KEYS.colorway, next)
  }
  const go = step => setIndex(value => Math.max(0, Math.min(last, value + step)))
  const wake = () => {
    if (music && soundRef.current && !music.playing) music.start()
  }
  const toggleSound = () => {
    const next = !soundRef.current
    soundRef.current = next
    setSoundState(next)
    saveView(WRAPPED_KEYS.sound, next ? 'on' : 'off')
    if (!music) return
    if (next) music.start()
    else music.setMuted(true)
  }
  useEffect(() => {
    if (stageRef.current && typeof stageRef.current.focus === 'function') stageRef.current.focus({ preventScroll: true })
  }, [box.w > 0])
  useEffect(() => {
    if (!music) return undefined
    liveMusic.current = music
    if (soundRef.current) music.start()
    const onVisible = () => music.setAway(document.hidden)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      if (liveMusic.current === music) liveMusic.current = null
      music.stop()
    }
  }, [])
  useEffect(() => {
    if (music) music.setMood(mood)
  }, [mood])
  useEffect(() => {
    if (!music) return
    music.setPart(musicPart(key))
    music.cue(key === 'archetype' ? 'impact' : 'whoosh')
  }, [key])
  const onKeyDown = event => {
    const target = event.target
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    wake()
    if (event.key === 'ArrowRight' || event.key === 'PageDown') { event.preventDefault(); go(1) }
    else if (event.key === 'ArrowLeft' || event.key === 'PageUp') { event.preventDefault(); go(-1) }
    else if (event.key === ' ' && target === stageRef.current) { event.preventDefault(); setPaused(value => !value) }
    else if (event.key === 'Home') { event.preventDefault(); setIndex(0) }
    else if (event.key === 'End') { event.preventDefault(); setIndex(last) }
  }
  const full = box.w > 0 && box.w < 560
  const pad = full ? 0 : 24
  const availW = Math.max(0, box.w - pad * 2)
  const availH = Math.max(0, box.h - pad * 2)
  let stageW = full ? box.w : Math.min(availW, (availH * 9) / 16)
  let stageH = full ? box.h : (stageW * 16) / 9
  if (!full && stageH > availH) {
    stageH = availH
    stageW = (stageH * 9) / 16
  }
  const railed = !full && box.w - stageW >= RAIL_ROOM * 2
  const wide = key === 'share' && !full && availW - (railed ? RAIL_ROOM * 2 : 0) >= 900
  if (wide) {
    stageW = Math.min(availW - (railed ? RAIL_ROOM * 2 : 0), 1180)
    stageH = Math.min(availH, Math.max(stageH, 640))
  }
  const gutter = full ? 0 : (box.w - stageW) / 2
  const rightRoom = railed ? gutter - RAIL_ROOM : gutter
  const tap = event => {
    wake()
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width && rect.height) tapRef.current = [(event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height]
    if (event.clientX - rect.left < rect.width * 0.32) go(-1)
    else go(1)
  }
  const onPointerMove = event => {
    if (stageRef.current) trackPointer(pointer, event, stageRef.current)
  }
  const onPointerDown = event => {
    if (stageRef.current) dropRipple(pointer, event, stageRef.current)
  }
  const onPointerOut = event => {
    if (event.type === 'pointerleave' || event.pointerType !== 'mouse') leavePointer(pointer)
  }
  const otherYear = otherYearOf(year)
  const quiet = { fontSize: 11, padding: '0 8px', color: c.soft }
  const closeButton = jsx('button', { type: 'button', className: 'hw-btn', 'aria-label': 'Close Hermes Wrapped', style: { fontSize: 18, minWidth: 32 }, onClick: () => host.navigate(ROUTE), children: '×' })
  const openMachines = () => { setPaused(true); setMachines(true) }
  const railButton = (id, label, icon, props) => jsxs('button', {
    type: 'button',
    className: 'hw-btn hw-rail-btn',
    'data-rail': id,
    ...props,
    children: [icon, jsx('span', { className: 'hw-rail-label', children: label })]
  }, id)
  const rail = railed ? jsxs('div', {
    className: 'hw-rail',
    role: 'toolbar',
    'aria-label': 'Wrapped controls',
    'aria-orientation': 'vertical',
    style: { left: gutter + stageW + RAIL.gap, top: (box.h - stageH) / 2, width: RAIL.width, color: c.ink, background: rgba(c.ink, 0.04), border: `1px solid ${rgba(c.ink, 0.1)}`, '--hw-rail-hot': rgba(c.ink, 0.1) },
    onClick: wake,
    children: [
      jsxs('div', {
        style: { position: 'relative' },
        children: [
          railButton('agents', railAgentLabel(data, agent), jsx(PixelIcon, { name: 'agents' }), {
            'aria-haspopup': 'menu',
            'aria-expanded': menu,
            'aria-label': `Showing ${pickerLabel(data, agent)}. Change`,
            title: pickerLabel(data, agent),
            onClick: () => setMenu(value => !value)
          }),
          menu ? jsx(AgentMenu, { c, data, agent, setAgent, place: { top: 0, left: 'auto', right: 'calc(100% + 12px)' }, onClose: () => setMenu(false), onMachines: openMachines }) : null
        ]
      }, 'agents'),
      railButton('texture', TEXTURE_LABEL[texture], jsx(PixelIcon, { name: texture }), {
        className: 'hw-btn hw-rail-btn hw-texture',
        'aria-label': `Texture ${TEXTURE_LABEL[texture]}, change`,
        title: 'Switch between Dither, ASCII and Clean',
        onClick: () => setTexture(TEXTURES[(TEXTURES.indexOf(texture) + 1) % TEXTURES.length])
      }),
      railButton('colorway', 'Color', jsx(ColorChip, { option: colorway, width: 20, height: 15, radius: 3, bare: true }), {
        'aria-label': `Colorway ${c.label}, change`,
        title: c.label,
        onClick: () => setColorway(COLORWAY_ORDER[(COLORWAY_ORDER.indexOf(colorway) + 1) % COLORWAY_ORDER.length])
      }),
      music ? railButton('sound', sound ? 'Sound' : 'Muted', jsx(PixelIcon, { name: 'speaker', extra: sound ? 'waves' : 'muted', extraClass: sound && music.started ? 'hw-wave' : undefined }), {
        className: 'hw-btn hw-rail-btn hw-sound',
        'aria-label': sound ? 'Sound on, mute' : 'Sound off, play music',
        'aria-pressed': sound,
        title: sound ? `Mute the ${mood.label} soundtrack` : `Play the ${mood.label} soundtrack`,
        onClick: toggleSound
      }) : null,
      current < last ? railButton('play', paused ? 'Play' : 'Pause', jsx(PixelIcon, { name: paused ? 'play' : 'pause' }), {
        'aria-label': paused ? 'Play' : 'Pause',
        onClick: () => setPaused(value => !value)
      }) : null,
      current < last ? railButton('share', 'Share', jsx(PixelIcon, { name: 'share' }), {
        'aria-label': 'Go to Share',
        onClick: () => setIndex(last)
      }) : null,
      otherYear ? railButton('year', String(otherYear), jsx('span', { className: 'hw-mono', style: { fontSize: 11, lineHeight: '18px' }, children: '↺' }), {
        'aria-label': `Show ${otherYear}`,
        onClick: () => setYear(otherYear)
      }) : null
    ]
  }) : null
  return jsxs('div', {
    ref: rootRef,
    className: 'hw-root',
    'data-full': full ? '1' : '0',
    style: { background: `radial-gradient(120% 90% at 50% 0%, ${c.bg} 0%, ${c.deep} 70%)` },
    onKeyDown,
    children: [
      jsx('style', { children: WRAPPED_CSS }),
      box.w ? jsxs('div', {
        ref: stageRef,
        className: 'hw-stage',
        role: 'region',
        'aria-roledescription': 'story',
        'aria-label': `Hermes Wrapped ${data.year}, slide ${current + 1} of ${slides.length}`,
        tabIndex: 0,
        'data-slide': key,
        'data-chroma': c.chroma ? '1' : '0',
        style: {
          '--u': `${(wide ? (stageH * 9) / 16 : stageW) / 100}px`, width: stageW, height: stageH, transition: 'width .45s cubic-bezier(.2,.8,.2,1)',
          background: `linear-gradient(160deg, ${c.bg} 0%, ${c.deep} 100%)`, color: c.ink
        },
        onClick: key === 'share' ? undefined : tap,
        onPointerMove,
        onPointerDown,
        onPointerUp: onPointerOut,
        onPointerCancel: onPointerOut,
        onPointerLeave: onPointerOut,
        children: [
          texture === 'clean' ? jsx(Grain, { c }) : jsx(DitherField, { c, mode: field, amount: fieldAmount, pointer, texture }),
          jsx('div', { style: { position: 'absolute', inset: 0 }, children: jsx(Slide, { c, data, colorway, setColorway, setTexture, wide, pointer }) }, key === 'share' ? key : `${key}-${colorway}`),
          jsx(DitherWipe, { c, run: wipeRef.current }),
          jsxs('div', {
            style: { position: 'absolute', top: 0, left: 0, right: 0, padding: `${u(3)} ${u(4)} 0`, display: 'flex', flexDirection: 'column', gap: u(2), zIndex: 2 },
            onClick: event => { event.stopPropagation(); wake() },
            children: [
              jsx('div', {
                style: { display: 'flex', gap: u(0.8) },
                children: slides.map(([id], i) => jsx('button', {
                  type: 'button',
                  'aria-label': `Go to slide ${i + 1}`,
                  'aria-current': i === current ? 'step' : undefined,
                  style: { flex: 1, height: 18, padding: 0, border: 0, background: 'transparent', cursor: 'pointer', display: 'flex', alignItems: 'center' },
                  onClick: () => setIndex(i),
                  children: jsx('div', {
                    style: { position: 'relative', height: 3, width: '100%', borderRadius: 99, overflow: 'hidden', background: c.faint },
                    children: jsx('div', {
                      className: 'hw-progress',
                      'data-run': i === current && current < last ? '1' : '0',
                      style: progressStyle(c, i, current, last, paused),
                      onAnimationEnd: i === current ? () => go(1) : undefined
                    }, i === current ? `run-${current}` : 'idle')
                  })
                }, id))
              }),
              railed ? jsx('div', {
                style: { display: 'flex', justifyContent: 'flex-end', color: c.ink },
                children: closeButton
              }) : jsxs('div', {
                style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, color: c.ink },
                children: [
                  jsxs('div', {
                    style: { position: 'relative', minWidth: 0 },
                    children: [
                      jsx('button', {
                        type: 'button',
                        className: 'hw-btn hw-eyebrow',
                        'aria-haspopup': 'menu',
                        'aria-expanded': menu,
                        'aria-label': `Showing ${pickerLabel(data, agent)}. Change`,
                        style: { color: c.ink, border: `1px solid ${c.faint}`, padding: '0 10px', gap: 6, maxWidth: '100%', whiteSpace: 'nowrap', overflow: 'hidden', fontSize: 10.5, justifyContent: 'flex-start' },
                        onClick: () => setMenu(value => !value),
                        children: [
                          jsx('span', { key: 'label', style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }, children: pickerLabel(data, agent, true) }),
                          jsx('span', { key: 'more', 'aria-hidden': true, style: { flexShrink: 0 }, children: '▾' })
                        ]
                      }),
                      menu ? jsx(AgentMenu, { c, data, agent, setAgent, onClose: () => setMenu(false), onMachines: openMachines }) : null
                    ]
                  }),
                  jsxs('div', {
                    style: { display: 'flex', alignItems: 'center', gap: 4 },
                    children: [
                      otherYear ? jsx('button', { type: 'button', className: 'hw-btn hw-mono', 'aria-label': `Show ${otherYear}`, style: quiet, onClick: () => setYear(otherYear), children: String(otherYear) }) : null,
                      music ? jsx('button', {
                        type: 'button',
                        className: 'hw-btn hw-sound',
                        'aria-label': sound ? 'Sound on, mute' : 'Sound off, play music',
                        'aria-pressed': sound,
                        title: sound ? `Mute the ${mood.label} soundtrack` : `Play the ${mood.label} soundtrack`,
                        style: { color: sound ? c.ink : c.soft, minWidth: 32, padding: 0 },
                        onClick: toggleSound,
                        children: jsx(SoundIcon, { on: sound, playing: sound && music.started })
                      }) : null,
                      jsx('button', {
                        type: 'button',
                        className: 'hw-btn hw-mono hw-texture',
                        'aria-label': `Texture ${TEXTURE_LABEL[texture]}, change`,
                        style: { ...quiet, letterSpacing: '.08em', textTransform: 'uppercase', fontSize: 10.5, border: `1px solid ${c.faint}`, borderRadius: 999, padding: '0 9px', minHeight: 26 },
                        onClick: () => setTexture(TEXTURES[(TEXTURES.indexOf(texture) + 1) % TEXTURES.length]),
                        children: TEXTURE_LABEL[texture]
                      }),
                      jsx('button', {
                        type: 'button',
                        className: 'hw-btn',
                        'aria-label': `Colorway ${c.label}, change`,
                        style: { minWidth: 32 },
                        onClick: () => setColorway(COLORWAY_ORDER[(COLORWAY_ORDER.indexOf(colorway) + 1) % COLORWAY_ORDER.length]),
                        children: jsx(ColorChip, { option: colorway, width: 24, height: 18, radius: 5, bare: true })
                      }),
                      current < last ? jsx('button', {
                        type: 'button',
                        className: 'hw-btn hw-mono',
                        'aria-label': paused ? 'Play' : 'Pause',
                        style: { fontSize: 13, minWidth: 32 },
                        onClick: () => setPaused(value => !value),
                        children: paused ? '▶' : '❚❚'
                      }) : null,
                      current < last && stageW >= 400 ? jsx('button', { type: 'button', className: 'hw-btn hw-mono', style: quiet, onClick: () => setIndex(last), children: 'Share' }) : null,
                      closeButton
                    ]
                  })
                ]
              })
            ]
          }),
          machines ? jsx(MachinesSheet, { c, data, year, reload, onClose: () => setMachines(false) }) : null,
          menu && !railed ? jsx('div', {
            'aria-hidden': true,
            style: { position: 'absolute', inset: 0, zIndex: 1 },
            onClick: event => { event.stopPropagation(); setMenu(false) }
          }) : null,
        ]
      }) : null,
      menu && railed ? jsx('div', {
        'aria-hidden': true,
        style: { position: 'absolute', inset: 0, zIndex: 5 },
        onClick: () => setMenu(false)
      }) : null,
      rail,
      gutter >= SIDE_ARROW.room && current > 0 ? jsx(SideArrow, { c, side: 'left', offset: gutter, onClick: () => go(-1) }) : null,
      rightRoom >= SIDE_ARROW.room && current < last ? jsx(SideArrow, { c, side: 'right', offset: rightRoom, onClick: () => go(1) }) : null
    ]
  })
}

const PIXEL_ICONS = {
  agents: ['.........', '.##...##.', '.##...##.', '.........', '####.####', '####.####', '####.####', '.........', '.........'],
  ascii: ['...###...', '..#...#..', '..#...#..', '..#####..', '..#...#..', '..#...#..', '.........', '.#######.', '.........'],
  clean: ['.........', '..#####..', '.#######.', '.#######.', '.#######.', '.#######.', '.#######.', '..#####..', '.........'],
  play: ['..#......', '..##.....', '..###....', '..####...', '..#####..', '..####...', '..###....', '..##.....', '..#......'],
  pause: ['.........', '.##...##.', '.##...##.', '.##...##.', '.##...##.', '.##...##.', '.##...##.', '.##...##.', '.........'],
  share: ['....#....', '...###...', '..#.#.#..', '....#....', '....#....', '#...#...#', '#.......#', '#.......#', '#########'],
  speaker: ['.........', '...#.....', '..##.....', '####.....', '####.....', '####.....', '..##.....', '...#.....', '.........'],
  waves: ['.........', '.......#.', '.....#..#', '......#.#', '......#.#', '......#.#', '.....#..#', '.......#.', '.........'],
  muted: ['.........', '.........', '.........', '.....#.#.', '......#..', '.....#.#.', '.........', '.........', '.........']
}

PIXEL_ICONS.dither = Array.from({ length: 9 }, (_, y) => Array.from({ length: 9 }, (_, x) => (BAYER8[(y % 8) * 8 + (x % 8)] < 1 - x / 9 ? '#' : '.')).join(''))

function pixelRects(rows, className) {
  const rects = []
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) if (row[x] === '#') rects.push(jsx('rect', { x, y, width: 1, height: 1 }, `${x}-${y}`))
  })
  return jsx('g', { className, children: rects })
}

function PixelIcon({ name, size = 18, extra, extraClass }) {
  return jsxs('svg', {
    className: 'hw-pixel',
    width: size,
    height: size,
    viewBox: '0 0 9 9',
    fill: 'currentColor',
    'aria-hidden': true,
    children: [pixelRects(PIXEL_ICONS[name]), extra ? pixelRects(PIXEL_ICONS[extra], extraClass) : null]
  })
}

const RAIL = { width: 76, gap: 16 }
const RAIL_ROOM = RAIL.width + RAIL.gap * 2

function SoundIcon({ on, playing }) {
  return jsxs('svg', {
    width: 16,
    height: 16,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.6,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    children: [
      jsx('path', { d: 'M2.5 6h2.2L8 3.2v9.6L4.7 10H2.5z', fill: 'currentColor', stroke: 'none' }),
      on ? jsx('path', { className: playing ? 'hw-wave' : undefined, d: 'M10.6 5.6a3.4 3.4 0 0 1 0 4.8' }) : jsx('path', { d: 'M10.5 6l3.5 4m0-4l-3.5 4' }),
      on ? jsx('path', { className: playing ? 'hw-wave hw-wave-2' : undefined, d: 'M12.4 3.8a6 6 0 0 1 0 8.4' }) : null
    ]
  })
}

const SIDE_ARROW = { size: 44, room: 72 }

function SideArrow({ c, side, offset, onClick }) {
  const next = side === 'right'
  return jsx('button', {
    type: 'button',
    className: 'hw-btn hw-side',
    'aria-label': next ? 'Next slide' : 'Previous slide',
    style: {
      position: 'absolute', top: '50%', [side]: (offset - SIDE_ARROW.size) / 2, width: SIDE_ARROW.size, height: SIDE_ARROW.size,
      marginTop: -SIDE_ARROW.size / 2, borderRadius: 99, padding: 0, justifyContent: 'center',
      border: `1px solid ${rgba(c.ink, 0.16)}`, background: rgba(c.ink, 0.05), color: c.ink, '--hw-side-hot': c.accent
    },
    onClick,
    children: jsx('svg', {
      viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      children: jsx('path', { d: next ? 'M6 3l5 5-5 5' : 'M10 3 5 8l5 5' })
    })
  })
}

function railAgentLabel(data, agent) {
  if (agent) return agent
  const extra = (data.machines || []).length
  if (extra) return `${extra + 1} machines`
  const agents = (data.available_agents || []).length
  return agents > 1 ? `${agents} agents` : 'This machine'
}

function pickerLabel(data, agent, short = false) {
  if (agent) return agent
  const agents = (data.available_agents || []).length
  const extra = (data.machines || []).length
  const who = agents > 1 ? `${short ? '' : 'All '}${agents} agents` : 'This machine'
  return extra ? `${who} · ${extra + 1} machines` : who
}

function MachinesSheet({ c, data, year, reload, onClose }) {
  const [routes, setRoutes] = useState(null)
  const [busy, setBusy] = useState('')
  const [note, setNote] = useState('')
  const [fetched, setFetched] = useState(false)
  const sheetRef = useRef(null)
  useEffect(() => {
    let live = true
    remoteMachines().then(found => { if (live) setRoutes(found) }).catch(() => { if (live) setRoutes([]) })
    if (sheetRef.current) sheetRef.current.focus({ preventScroll: true })
    return () => { live = false }
  }, [])
  const run = async (label, job) => {
    setBusy(label)
    setNote('')
    try {
      setNote(await job())
      await reload()
    } catch (error) {
      setNote(error.message)
    } finally {
      setBusy('')
    }
  }
  const addAll = () => run('all', async () => {
    const done = []
    const failed = []
    for (const route of routes) {
      try {
        const result = await addRemoteMachine(route, year)
        done.push(result.added)
      } catch (error) {
        failed.push(`${route.profile}: ${error.message}`)
      }
    }
    if (done.length) setFetched(true)
    return [done.length ? `Added ${done.join(', ')}.` : '', failed.length ? `Could not add ${failed.join('; ')}` : ''].filter(Boolean).join(' ')
  })
  const remove = name => run(name, async () => {
    await activity(['wrapped', '--remove', name, '--year', String(year)])
    return `${name} is no longer counted.`
  })
  const copy = text => copyText(text).then(() => setNote('Copied')).catch(error => setNote(error.message))
  const exportCommand = `hermes cadence wrapped --export --year ${year} > hermes-${year}.json`
  const addCommand = `hermes cadence wrapped --add hermes-${year}.json`
  const pill = primary => ({ border: `1px solid ${primary ? c.accent : c.faint}`, background: primary ? c.accent : 'transparent', color: primary ? (c.light ? c.bg : c.deep) : c.ink, minHeight: 36 })
  const heading = text => jsx('div', { className: 'hw-mono', style: { fontSize: 10, letterSpacing: '.14em', textTransform: 'uppercase', color: c.soft }, children: text })
  const line = (name, detail, action) => jsxs('div', {
    style: { display: 'flex', alignItems: 'center', gap: 10, padding: '8px 0', borderTop: `1px solid ${c.faint}` },
    children: [
      jsx('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: name }),
      jsx('span', { className: 'hw-mono', style: { fontSize: 11, color: c.soft }, children: detail }),
      action || null
    ]
  }, name)
  const command = text => jsxs('div', {
    style: { display: 'flex', gap: 8, alignItems: 'center' },
    children: [
      jsx('code', { className: 'hw-mono', style: { flex: 1, minWidth: 0, fontSize: 11, lineHeight: 1.5, padding: '8px 10px', borderRadius: 8, background: c.ghost, overflowWrap: 'anywhere', userSelect: 'text' }, children: text }),
      jsx('button', { type: 'button', className: 'hw-pill', style: pill(false), onClick: () => copy(text), 'aria-label': `Copy ${text}`, children: 'Copy' })
    ]
  })
  return jsx('div', {
    className: 'hw-video hw-scroll',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': 'Combine machines',
    style: { background: rgba(c.deep, 0.985), color: c.ink, justifyContent: 'flex-start', overflowY: 'auto', zIndex: 9, '--hw-thumb': rgba(c.ink, 0.2), '--hw-thumb-hot': c.accent },
    onClick: event => event.stopPropagation(),
    onPointerDown: event => event.stopPropagation(),
    onKeyDown: event => {
      event.stopPropagation()
      if (event.key === 'Escape') onClose()
    },
    children: jsxs('div', {
      ref: sheetRef,
      tabIndex: -1,
      style: { width: '100%', maxWidth: 460, display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 36, outline: 'none' },
      children: [
        jsx('div', { className: 'hw-display', style: { fontSize: 30 }, children: 'Combine machines' }),
        jsx('div', { className: 'hw-body', style: { fontSize: 13, color: c.soft }, children: 'Count Hermes on your laptop, a VPS or any other computer in this Wrapped. Only totals come across: no chats, titles or project names.' }),
        jsxs('div', {
          children: [
            heading('Counted now'),
            line('This machine', compact((data.totals.messages || 0) - (data.machines || []).reduce((sum, row) => sum + row.messages, 0))),
            ...(data.machines || []).map(row => line(row.name, compact(row.messages), jsx('button', { type: 'button', className: 'hw-pill', style: pill(false), disabled: Boolean(busy), onClick: () => remove(row.name), children: busy === row.name ? 'Removing' : 'Remove' }))),
            ...(data.machines_skipped || []).map(row => line(row.file, 'skipped', jsx('span', { className: 'hw-mono', style: { fontSize: 10, color: c.soft, maxWidth: 160 }, children: row.reason })))
          ]
        }),
        jsxs('div', {
          style: { display: 'flex', flexDirection: 'column', gap: 8 },
          children: [
            heading('Connected in Hermes'),
            routes === null
              ? jsx('div', { className: 'hw-body', style: { fontSize: 13, color: c.soft }, children: 'Looking for your other machines…' })
              : routes.length
                ? jsxs('div', {
                    style: { display: 'flex', flexDirection: 'column', gap: 8 },
                    children: [
                      jsx('div', { className: 'hw-body', style: { fontSize: 13 }, children: `${routes.length} other ${routes.length === 1 ? 'machine is' : 'machines are'} connected: ${routes.map(route => route.profile).join(', ')}. Each needs Cadence installed.` }),
                      jsx('button', { type: 'button', className: 'hw-pill', style: { ...pill(true), alignSelf: 'flex-start' }, disabled: Boolean(busy), onClick: addAll, children: busy === 'all' ? 'Adding…' : fetched ? 'Refresh' : routes.length === 1 ? 'Add it' : `Add all ${routes.length}` })
                    ]
                  })
                : jsx('div', { className: 'hw-body', style: { fontSize: 13, color: c.soft }, children: 'No other machines are connected in Hermes. You can still add one by hand.' })
          ]
        }),
        jsxs('div', {
          style: { display: 'flex', flexDirection: 'column', gap: 8 },
          children: [
            heading('By hand'),
            jsx('div', { className: 'hw-body', style: { fontSize: 13 }, children: '1. On the other machine, run:' }),
            command(exportCommand),
            jsx('div', { className: 'hw-body', style: { fontSize: 13 }, children: '2. Copy the file to this machine and run:' }),
            command(addCommand)
          ]
        }),
        jsx('div', { role: 'status', 'aria-live': 'polite', className: 'hw-mono', style: { minHeight: 16, fontSize: 11, color: c.soft }, children: note }),
        jsx('button', { type: 'button', className: 'hw-pill', style: { ...pill(false), alignSelf: 'flex-start' }, onClick: onClose, children: 'Done' })
      ]
    })
  })
}

function ReadProgress({ c, value }) {
  const known = typeof value === 'number'
  const share = known ? Math.max(0.03, Math.min(value, 1)) : 0
  return jsxs('div', {
    role: 'progressbar',
    'aria-label': 'Reading your year',
    'aria-valuemin': 0,
    'aria-valuemax': 100,
    'aria-valuenow': known ? Math.round(share * 100) : undefined,
    style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 },
    children: [
      jsx('div', {
        className: known ? 'hw-read' : 'hw-read hw-read-wait',
        style: { '--read': `${share * 100}%`, '--ink': c.ink, '--track': rgba(c.ink, 0.16) }
      }),
      jsx('div', { className: 'hw-eyebrow', style: { color: c.soft }, children: known ? `${Math.round(share * 100)}% read · saved as it goes` : 'Counting' })
    ]
  })
}

function WrappedMessage({ title, body, action, progress }) {
  const c = palette('blue')
  return jsxs('div', {
    className: 'hw-root',
    style: { background: `radial-gradient(120% 90% at 50% 0%, ${c.bg} 0%, ${c.deep} 70%)`, color: c.ink },
    children: [
      jsx('style', { children: WRAPPED_CSS }),
      jsxs('div', {
        style: { '--u': '4px', maxWidth: 420, padding: 24, display: 'flex', flexDirection: 'column', gap: 12, position: 'relative' },
        children: [
          jsx('div', { className: 'hw-eyebrow hw-pulse', style: { color: c.soft }, children: 'Hermes Wrapped' }),
          jsx('div', { className: 'hw-display', style: { fontSize: 40 }, children: title }),
          body ? jsx('div', { className: 'hw-body', style: { fontSize: 14, color: c.soft }, children: body }) : null,
          progress !== undefined ? jsx(ReadProgress, { c, value: progress }) : null,
          action || null
        ]
      })
    ]
  })
}

function agentArgs(agent) {
  return agent ? ['--agent', agent] : []
}

function WrappedPage() {
  const thisYear = defaultYear()
  const [year, setYear] = useState(thisYear)
  const [agent, setAgentState] = useState(() => readKey(WRAPPED_KEYS.agent, ''))
  const setAgent = next => {
    setAgentState(next)
    saveView(WRAPPED_KEYS.agent, next)
  }
  useEffect(() => {
    void ensureDisplayFont()
  }, [])
  const [progress, setProgress] = useState(null)
  const report = useQuery({
    queryKey: ['cadence', 'wrapped', year, agent],
    queryFn: () => {
      setProgress(null)
      return readInSteps(extra => activity(['wrapped', '--year', String(year), ...agentArgs(agent), ...extra]), setProgress)
    },
    staleTime: 600000,
    retry: false
  })
  const c = palette('blue')
  const pill = (label, onClick) => jsx('button', {
    type: 'button',
    className: 'hw-pill',
    style: { border: `1px solid ${c.ink}`, color: c.ink, background: 'transparent', alignSelf: 'flex-start' },
    onClick,
    children: label
  })
  if (report.error) {
    return jsx(WrappedMessage, {
      title: 'Could not load',
      body: report.error.message,
      action: agent ? pill('Show all agents', () => setAgent('')) : pill('Try again', () => void report.refetch())
    })
  }
  if (report.isLoading || !report.data) {
    return jsx(WrappedMessage, {
      title: 'Reading your year',
      body: agent ? `Counting every chat ${agent} had on this machine. Nothing is uploaded.` : 'Counting every chat across all your agents on this machine. Nothing is uploaded.',
      progress
    })
  }
  const data = report.data
  if (data.empty) {
    return jsx(WrappedMessage, {
      title: `No chats in ${year} yet`,
      body: year === thisYear ? 'Talk to Hermes and come back. Your year fills in as you go.' : 'Hermes found nothing for that year on this machine.',
      action: agent ? pill('Show all agents', () => setAgent('')) : otherYearOf(year) ? pill(year === thisYear ? `See ${otherYearOf(year)}` : `Back to ${thisYear}`, () => setYear(otherYearOf(year))) : null
    })
  }
  return jsx(WrappedStory, { data, year, setYear, agent, setAgent, reload: () => report.refetch() }, `${year}-${agent}`)
}

const cadencePlugin = {
  id: ID,
  name: 'Cadence',
  register(ctx) {
    ctx.register({ id: 'page', area: ROUTES_AREA, data: { path: ROUTE }, render: () => jsx(ActivityPage, {}) })
    ctx.register({
      id: 'nav',
      area: SIDEBAR_NAV_AREA,
      order: 84,
      data: { path: ROUTE, label: 'Cadence', codicon: 'graph' }
    })
    ctx.register({
      id: 'open',
      area: PALETTE_AREA,
      data: {
        id: 'cadence.open',
        label: 'Open Cadence',
        keywords: ['streak', 'heatmap', 'usage', 'models'],
        run: () => host.navigate(ROUTE)
      }
    })
    ctx.register({ id: 'wrapped', area: ROUTES_AREA, title: 'Hermes Wrapped', data: { path: WRAPPED_ROUTE }, render: () => jsx(WrappedPage, {}) })
    ctx.register({
      id: 'wrapped-nav',
      area: SIDEBAR_NAV_AREA,
      order: 85,
      data: { path: WRAPPED_ROUTE, label: 'Hermes Wrapped', codicon: 'sparkle' }
    })
    ctx.register({
      id: 'wrapped-open',
      area: PALETTE_AREA,
      data: {
        id: 'cadence.wrapped',
        label: 'Open Hermes Wrapped',
        keywords: ['wrapped', 'year', 'recap', 'review', 'share', 'stats'],
        run: () => host.navigate(WRAPPED_ROUTE)
      }
    })
    ctx.register({ id: 'statusbar', area: STATUSBAR_AREAS.right, order: 120, render: () => jsx(StatusChip, {}) })
  }
}

export default cadencePlugin

const _harness =
  typeof process !== 'undefined' &&
  process.env &&
  process.env.CADENCE_TEST_HARNESS === '1'
export const __cadenceHarness = _harness
  ? {
      ActivityPage,
      StatusChip,
      SCOPE_KEY,
      WrappedBanner,
      DayDetail,
      BANNER_KEY,
      weekLine,
      longDay,
      wrappedSeason,
      storedScope,
      scopeArgs,
      WrappedPage,
      WrappedStory,
      agentArgs,
      sigilShape,
      sigilLoops,
      sigilSpoke,
      sigilNodeRadius,
      sigilPetal,
      moodLead,
      FIRST_YEAR,
      otherYearOf,
      growth,
      SIGIL,
      superlatives,
      buildSlides,
      paintCard,
      caption,
      palette,
      defaultYear,
      COLORWAYS,
      CARD_SIZES,
      WRAPPED_ROUTE,
      DISPLAY_WOFF2,
      VIDEO_MOODS,
      videoPlan,
      videoSize,
      pickVideoType,
      paintVideoFrame,
      videoBackdrop,
      videoTexture
    }
  : undefined
