/**
 * End-to-end checks for desktop/plugin.js scope behaviour (jsdom + React).
 * Run from repo: cd desktop/test-harness && npm install && npm test
 */
import { mkdir, readFile, writeFile, symlink, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { JSDOM } from 'jsdom'
import { createElement as h } from 'react'

const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost/',
  pretendToBeVisual: true
})
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.localStorage = dom.window.localStorage
globalThis.CustomEvent = dom.window.CustomEvent
globalThis.ResizeObserver =
  dom.window.ResizeObserver ||
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

const reactWarnings = []
const reportError = console.error
console.error = (...args) => {
  const text = args.map(String).join(' ')
  if (/unique "key" prop|Encountered two children with the same key/.test(text)) reactWarnings.push(text.split('\n')[0] + ' ' + (text.match(/render method of `\w+`/) || [''])[0])
  reportError(...args)
}

const { render, screen, waitFor, fireEvent } = await import('@testing-library/react')

const __dirname = dirname(fileURLToPath(import.meta.url))
const pluginPath = join(__dirname, '..', 'plugin.js')
const desktopNm = join(__dirname, '..', 'node_modules')
await mkdir(join(desktopNm, '@hermes'), { recursive: true })
async function linkForce(target, linkPath) {
  try {
    await rm(linkPath, { force: true })
  } catch {
    /* missing */
  }
  await symlink(target, linkPath)
}
await linkForce(join(__dirname, 'stubs', 'plugin-sdk'), join(desktopNm, '@hermes', 'plugin-sdk'))
await linkForce(join(__dirname, 'node_modules', 'react'), join(desktopNm, 'react'))
await linkForce(join(__dirname, 'node_modules', 'react-dom'), join(desktopNm, 'react-dom'))

process.env.CADENCE_TEST_HARNESS = '1'

function parseScope(argv) {
  const i = argv.indexOf('--scope')
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null
}

function minimalSummary(scope) {
  const base = {
    totals: { tokens: 1, sessions: 0, peak_tokens: 0, peak_day: null },
    cells: [],
    longest_stretch: null,
    weeks: null,
    models: [],
    sources: [],
    profiles: [],
    spans: {
      all: { tokens: 1, models: [], sources: [], rhythm: null, profiles: [] },
      30: { tokens: 1, models: [], sources: [], rhythm: null, profiles: [] },
      90: { tokens: 1, models: [], sources: [], rhythm: null, profiles: [] }
    },
    included_profiles: scope === 'all' ? ['a', 'b'] : []
  }
  if (scope === 'all') {
    return {
      scope: 'all',
      streaks: { current: 9, longest: 9, active_days: 2 },
      ...base
    }
  }
  return {
    scope: 'profile',
    streaks: { current: 2, longest: 2, active_days: 2 },
    ...base
  }
}

let activityCalls = []
let failAllUntilProfilePin = false

globalThis.__cadenceActivityImpl = async argv => {
  activityCalls.push([...argv])
  if (argv[0] !== 'summary') {
    return { sessions: [] }
  }
  const s = parseScope(argv)
  if (failAllUntilProfilePin && s !== 'profile') {
    throw new Error('no profile session stores found')
  }
  return minimalSummary(s === 'all' ? 'all' : 'profile')
}

const sdkUrl = pathToFileURL(join(__dirname, 'stubs', 'plugin-sdk', 'index.js')).href
const { clearQueryCache, host: sdkHost } = await import(sdkUrl)

const pluginUrl = pathToFileURL(pluginPath).href + '?t=' + Date.now()
const mod = await import(pluginUrl)
const harness = mod.__cadenceHarness
if (!harness) {
  throw new Error('CADENCE_TEST_HARNESS did not expose __cadenceHarness')
}
const { ActivityPage, StatusChip, SCOPE_KEY } = harness

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed')
}

// --- Test 1: null scope + failing all load shows fallback and recovers with --scope profile ---
document.body.innerHTML = '<div id="root"></div>'
localStorage.clear()
failAllUntilProfilePin = true
activityCalls = []
const t1 = render(h(ActivityPage), { container: document.getElementById('root') })
await waitFor(() => {
  screen.getByText('Activity could not load')
})
screen.getByText('Show this profile only')
fireEvent.click(screen.getByText('Show this profile only'))
await waitFor(() => {
  assert(!screen.queryByText('Activity could not load'), 'error view should clear after recovery')
})
screen.getByRole('heading', { name: 'Cadence' })
const profileCalls = activityCalls.filter(args => args[0] === 'summary' && parseScope(args) === 'profile')
assert(profileCalls.length >= 1, 'expected at least one summary with --scope profile after fallback')
t1.unmount()
failAllUntilProfilePin = false

// --- Test 2: chip streak tracks page scope switch ---
document.body.innerHTML = '<div id="p"></div><div id="c"></div>'
localStorage.clear()
activityCalls = []
render(h(ActivityPage), { container: document.getElementById('p') })
render(h(StatusChip), { container: document.getElementById('c') })
await waitFor(() => {
  screen.getByText('2 day streak')
})
const buttons = [...document.getElementById('p').querySelectorAll('button')]
const allProfilesBtn = buttons.find(b => b.textContent === 'All profiles')
assert(allProfilesBtn, 'All profiles control missing')
fireEvent.click(allProfilesBtn)
await waitFor(() => {
  screen.getByText('9 day streak')
})
assert(localStorage.getItem(SCOPE_KEY) === 'all', 'scope should persist as all')

// --- Test 3: chip stays mounted across scope bump; late page mount must not refetch ---
document.body.innerHTML = '<div id="c"></div><div id="p"></div>'
localStorage.clear()
activityCalls = []
clearQueryCache()
render(h(StatusChip), { container: document.getElementById('c') })
await waitFor(() => {
  screen.getByText('2 day streak')
})
const pageMount = render(h(ActivityPage), { container: document.getElementById('p') })
await waitFor(() => {
  screen.getByRole('heading', { name: 'Cadence' })
})
const beforeBump = activityCalls.filter(args => args[0] === 'summary').length
const allBtn = [...document.getElementById('p').querySelectorAll('button')].find(b => b.textContent === 'All profiles')
fireEvent.click(allBtn)
await waitFor(() => {
  screen.getByText('9 day streak')
})
const afterBump = activityCalls.filter(args => args[0] === 'summary').length
assert(afterBump > beforeBump, 'scope switch should have refreshed summary at least once')
pageMount.unmount()
const withChipOnly = activityCalls.filter(args => args[0] === 'summary').length
const latePage = document.createElement('div')
latePage.id = 'p-late'
document.body.appendChild(latePage)
render(h(ActivityPage), { container: latePage })
await waitFor(() => {
  screen.getByRole('heading', { name: 'Cadence' })
})
const afterLatePageMount = activityCalls.filter(args => args[0] === 'summary').length
assert(
  afterLatePageMount === withChipOnly,
  `late page mount should not refetch summary (got ${afterLatePageMount}, was ${withChipOnly})`
)

// --- Test 4: the page explains itself: pressed toggles, plain week line, day detail and the Wrapped banner ---
{
  const { WrappedBanner, DayDetail, BANNER_KEY, weekLine, longDay, wrappedSeason } = harness
  document.body.innerHTML = '<div id="p4"></div>'
  localStorage.clear()
  clearQueryCache()
  const page4 = render(h(ActivityPage), { container: document.getElementById('p4') })
  await waitFor(() => screen.getByRole('heading', { name: 'Cadence' }))
  const pressed = [...document.querySelectorAll('#p4 [aria-pressed="true"]')].map(node => node.textContent)
  assert(pressed.includes('This profile') && pressed.includes('All time') && pressed.includes('Daily'), `toggles must mark the current choice, got ${pressed}`)
  const range30 = [...document.querySelectorAll('#p4 button')].find(node => node.textContent === '30 days')
  fireEvent.click(range30)
  await waitFor(() => assert(range30.getAttribute('aria-pressed') === 'true', '30 days becomes pressed'))
  page4.unmount()

  const line = weekLine({ this: { tokens: 1200, days: 1 }, last: { tokens: 0, days: 0 } })
  assert(/across 1 day\./.test(line) && !/1 days/.test(line), `one day reads as singular, got ${line}`)
  assert(line.endsWith('Last week nothing yet.'), `an empty week says so, got ${line}`)
  assert(weekLine(null) === '', 'no week data, no line')
  assert(longDay('2026-09-30').startsWith('Wednesday, September 30'), `long day name, got ${longDay('2026-09-30')}`)

  document.body.innerHTML = '<div id="d4"></div><div id="d5"></div>'
  const closed = []
  const empty = render(h(DayDetail, { day: '2026-09-30', query: { isLoading: false, data: { sessions: [] } }, onClose: () => closed.push(1) }), { container: document.getElementById('d4') })
  screen.getByText('No chats on this day.')
  fireEvent.click(screen.getByText('Close'))
  assert(closed.length === 1, 'Close clears the chosen day')
  empty.unmount()
  const many = Array.from({ length: 14 }, (_, i) => ({ id: `s${i}`, title: `Chat ${i}`, tokens: 1000, started_at: 0, source: 'cli' }))
  const full = render(h(DayDetail, { day: '2026-09-30', query: { isLoading: false, data: { sessions: many } }, onClose: () => {} }), { container: document.getElementById('d5') })
  screen.getByText('and 2 more chats')
  screen.getByText(/14 chats/)
  full.unmount()

  assert(wrappedSeason(new Date(2026, 11, 2)) && wrappedSeason(new Date(2027, 0, 20)), 'Wrapped season is December and January')
  assert(!wrappedSeason(new Date(2026, 5, 1)), 'no banner in June')
  document.body.innerHTML = '<div id="b3"></div><div id="b4"></div>'
  localStorage.clear()
  const off = render(h(WrappedBanner, { now: new Date(2026, 5, 1) }), { container: document.getElementById('b3') })
  assert(!document.querySelector('#b3').textContent, 'the banner stays away outside the season')
  off.unmount()
  const on = render(h(WrappedBanner, { now: new Date(2026, 11, 2) }), { container: document.getElementById('b4') })
  screen.getByText('Your 2026 with Hermes is ready')
  fireEvent.click(screen.getByRole('button', { name: 'Hide this until next year' }))
  assert(localStorage.getItem(BANNER_KEY) === '2026', 'hiding remembers the year')
  assert(!document.querySelector('#b4').textContent, 'the banner hides at once')
  on.unmount()
  localStorage.clear()
}

const wrappedFixture = JSON.parse(await readFile(join(__dirname, 'fixtures', 'wrapped-2026.json'), 'utf8'))
const { WrappedPage, buildSlides, paintCard, caption, palette, defaultYear, FIRST_YEAR, otherYearOf, growth, COLORWAYS, CARD_SIZES, WRAPPED_ROUTE } = harness
const sdkStub = await import(sdkUrl)
const navigations = []
window.HTMLCanvasElement.prototype.getContext = () => null
sdkStub.host.navigate = path => navigations.push(path)
Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', {
  configurable: true,
  get() { return this.classList && this.classList.contains('hw-root') ? 1280 : 0 }
})
Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', {
  configurable: true,
  get() { return this.classList && this.classList.contains('hw-root') ? 900 : 0 }
})

function emptyWrapped(year) {
  return { ...wrappedFixture, year, empty: true }
}

let wrappedMode = 'ok'
let wrappedSteps = 0
let openGate = () => {}
let wrappedGate = Promise.resolve()
const baseImpl = globalThis.__cadenceActivityImpl
globalThis.__cadenceActivityImpl = async argv => {
  if (argv[0] !== 'wrapped') return baseImpl(argv)
  activityCalls.push([...argv])
  if (wrappedMode === 'error') throw new Error('session store is locked')
  if (wrappedMode === 'pending') {
    wrappedSteps += 1
    if (wrappedSteps === 2) await wrappedGate
    if (wrappedSteps < 3) return { pending: true, progress: wrappedSteps * 0.4, year: 2026 }
  }
  if (wrappedMode === 'timeout') {
    wrappedSteps += 1
    if (wrappedSteps < 2) throw new Error('cli.exec: timeout')
  }
  if (wrappedMode === 'old') {
    if (argv.includes('--budget')) throw new Error('error: unrecognized arguments: --budget 45')
  }
  const year = Number(argv[argv.indexOf('--year') + 1])
  if (wrappedMode === 'empty') return emptyWrapped(year)
  return { ...wrappedFixture, year }
}

// --- Test 4: Wrapped asks for the default year with the device scope ---
document.body.innerHTML = '<div id="w"></div>'
localStorage.clear()
clearQueryCache()
activityCalls = []
wrappedMode = 'ok'
const w = render(h(WrappedPage), { container: document.getElementById('w') })
await waitFor(() => {
  assert(document.querySelector('[data-slide="intro"]'), 'intro slide should render')
})
const wrappedCall = activityCalls.find(args => args[0] === 'wrapped')
assert(wrappedCall && wrappedCall.includes('--year') && wrappedCall.includes(String(defaultYear())), 'wrapped should request the default year')
assert(!wrappedCall.includes('--scope'), 'wrapped should leave scope to the CLI default when none is stored')
assert(document.body.textContent.includes(String(defaultYear())), 'intro should show the year')

// --- Test 5: tapping, keys and the share jump move through slides ---
const stage = document.querySelector('.hw-stage')
stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 711, right: 400, bottom: 711 })
fireEvent.click(stage, { clientX: 380, clientY: 300 })
await waitFor(() => assert(document.querySelector('[data-slide="messages"]'), 'right tap should advance'))
fireEvent.click(stage, { clientX: 20, clientY: 300 })
await waitFor(() => assert(document.querySelector('[data-slide="intro"]'), 'left tap should go back'))
fireEvent.keyDown(stage, { key: 'ArrowRight' })
fireEvent.keyDown(stage, { key: 'ArrowRight' })
await waitFor(() => assert(document.querySelector('[data-slide="calendar"]'), 'arrow keys should advance'))
fireEvent.keyDown(stage, { key: 'End' })
await waitFor(() => assert(document.querySelector('[data-slide="share"]'), 'End should open the share studio'))
screen.getByText('Save image')
screen.getByText('Copy caption')
const progress = document.querySelectorAll('[aria-label^="Go to slide"]')
assert(progress.length === buildSlides(wrappedFixture).length, 'one progress segment per slide')

// --- Test 6: colorway and handle choices persist on the device ---
fireEvent.click(screen.getByRole('radio', { name: 'Mono' }))
assert(localStorage.getItem('hermes.cadence.wrapped.colorway') === 'mono', 'colorway should persist')
const handleInput = document.querySelector('input[placeholder="@you"]')
fireEvent.change(handleInput, { target: { value: '@komet<script>' } })
assert(localStorage.getItem('hermes.cadence.wrapped.handle') === '@kometscript', 'handle should keep only safe characters')
fireEvent.click(screen.getByRole('radio', { name: 'Story' }))
assert(localStorage.getItem('hermes.cadence.wrapped.size') === 'story', 'size should persist')

// --- Test 7: close returns to Cadence ---
fireEvent.click(screen.getByRole('button', { name: 'Close Hermes Wrapped' }))
assert(navigations.at(-1) === '/cadence', 'close should go back to Cadence')
assert(WRAPPED_ROUTE === '/hermes-wrapped', 'wrapped route should stay one segment')
w.unmount()

// --- Test 8: empty and failing years show a message, not a story ---
document.body.innerHTML = '<div id="w2"></div>'
clearQueryCache()
wrappedMode = 'empty'
const w2 = render(h(WrappedPage), { container: document.getElementById('w2') })
await waitFor(() => screen.getByText(`No chats in ${defaultYear()} yet`))
assert(!/See 20\d\d/.test(document.body.textContent) || defaultYear() > FIRST_YEAR, 'an empty first year never offers a year before Hermes')
w2.unmount()
document.body.innerHTML = '<div id="w3"></div>'
clearQueryCache()
wrappedMode = 'error'
const w3 = render(h(WrappedPage), { container: document.getElementById('w3') })
await waitFor(() => screen.getByText('session store is locked'))
w3.unmount()

// --- Test 8b: a long year reads in steps with progress, and survives a timeout ---
document.body.innerHTML = '<div id="w4"></div>'
clearQueryCache()
wrappedMode = 'pending'
wrappedSteps = 0
wrappedGate = new Promise(resolve => { openGate = resolve })
activityCalls = []
const w4 = render(h(WrappedPage), { container: document.getElementById('w4') })
await waitFor(() => {
  const bar = document.querySelector('[role="progressbar"]')
  assert(bar && bar.textContent.includes('40% read'), 'a partial read shows how much of the year is read')
})
openGate()
await waitFor(() => assert(document.querySelector('[data-slide="intro"]'), 'the story opens once the read finishes'))
assert(activityCalls.filter(args => args[0] === 'wrapped').length === 3, 'each step asks Hermes again')
assert(activityCalls.every(args => args[0] !== 'wrapped' || args.includes('--budget')), 'every step sets a time budget')
w4.unmount()
document.body.innerHTML = '<div id="w5"></div>'
clearQueryCache()
wrappedMode = 'timeout'
wrappedSteps = 0
const w5 = render(h(WrappedPage), { container: document.getElementById('w5') })
await waitFor(() => assert(document.querySelector('[data-slide="intro"]'), 'a cli.exec timeout picks up again instead of failing'))
assert(!document.body.textContent.includes('cli.exec: timeout'), 'the raw timeout never shows')
w5.unmount()
document.body.innerHTML = '<div id="w6"></div>'
clearQueryCache()
wrappedMode = 'old'
activityCalls = []
const w6 = render(h(WrappedPage), { container: document.getElementById('w6') })
await waitFor(() => assert(document.querySelector('[data-slide="intro"]'), 'an older Cadence without --budget still opens'))
assert(activityCalls.some(args => args[0] === 'wrapped' && !args.includes('--budget')), 'the read drops --budget for an older Cadence')
w6.unmount()
wrappedMode = 'ok'

// --- Test 8c: the story plays its soundtrack as soon as it opens, with a mute button ---
const audioLog = { contexts: [], starts: 0 }
class FakeAudioContext {
  constructor() {
    this.state = 'suspended'
    this.currentTime = 0
    this.sampleRate = 8000
    this.destination = {}
    this.calls = []
    audioLog.contexts.push(this)
  }
  param() {
    return { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime: (v) => this.calls.push(['ramp', v]), cancelScheduledValues() {} }
  }
  node() {
    return { type: '', buffer: null, frequency: this.param(), gain: this.param(), threshold: this.param(), ratio: this.param(), Q: this.param(), detune: this.param(), delayTime: this.param(), pan: this.param(), playbackRate: this.param(), knee: this.param(), attack: this.param(), release: this.param(), connect() {}, disconnect() {}, start: () => { audioLog.starts += 1 }, stop() {} }
  }
  createGain() { return this.node() }
  createOscillator() { return this.node() }
  createBiquadFilter() { return this.node() }
  createBufferSource() { return this.node() }
  createDynamicsCompressor() { return this.node() }
  createConvolver() { return this.node() }
  createDelay() { return this.node() }
  createStereoPanner() { return this.node() }
  createBuffer(channels, length) { return { getChannelData: () => new Float32Array(length) } }
  decodeAudioData(bytes, done) {
    audioLog.decoded = (audioLog.decoded || 0) + 1
    const data = new Float32Array(800)
    data[40] = 0.8
    const buffer = { duration: 0.1, sampleRate: 8000, length: 800, getChannelData: () => data }
    setTimeout(() => done(buffer), 0)
    return Promise.resolve(buffer)
  }
  resume() { this.calls.push(['resume']); this.state = 'running'; return Promise.resolve() }
  suspend() { this.calls.push(['suspend']); this.state = 'suspended'; return Promise.resolve() }
  close() { this.calls.push(['close']); this.state = 'closed'; return Promise.resolve() }
}
globalThis.AudioContext = FakeAudioContext
window.AudioContext = FakeAudioContext
document.body.innerHTML = '<div id="w7"></div>'
localStorage.clear()
clearQueryCache()
const w7 = render(h(WrappedPage), { container: document.getElementById('w7') })
await waitFor(() => assert(document.querySelector('[data-slide="intro"]'), 'the story opens'))
const soundButton = () => document.querySelector('.hw-sound')
assert(soundButton() && soundButton().getAttribute('aria-pressed') === 'true', 'a visible sound button shows the music is on')
assert(/^Playing \w+\. Choose a song or mute$/.test(soundButton().getAttribute('aria-label')) && soundButton().getAttribute('aria-haspopup') === 'menu', 'the sound button names the song and opens the song panel')
assert(audioLog.contexts.length === 1, 'the soundtrack starts as the story opens, with no tap needed')
const live = audioLog.contexts[0]
await waitFor(() => assert(live.calls.some(([name]) => name === 'resume') && audioLog.decoded > 0 && audioLog.starts > 0, 'the soundtrack decodes its recorded samples and schedules notes the moment it starts'))
const stage7 = document.querySelector('.hw-stage')
stage7.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 711, right: 400, bottom: 711 })
fireEvent.click(stage7, { clientX: 380, clientY: 300 })
await waitFor(() => assert(document.querySelector('[data-slide="messages"]'), 'the first tap still moves on'))
fireEvent.click(stage7, { clientX: 380, clientY: 300 })
assert(audioLog.contexts.length === 1, 'later taps reuse the same soundtrack')
fireEvent.click(soundButton())
const tunes = () => document.querySelector('.hw-tunes')
assert(tunes() && tunes().getAttribute('role') === 'menu', 'the sound button opens a song panel like the agent menu')
const songRows = tunes().querySelectorAll('[role="menuitemradio"][data-song]')
assert(songRows.length === 2 && [...songRows].filter(row => row.getAttribute('aria-checked') === 'true').length === 1, 'the song panel lists Overdrive and Nocturne with the playing one checked')
assert(tunes().querySelector('[data-mute]'), 'the song panel has a mute button')
assert([...songRows].find(row => row.getAttribute('aria-checked') === 'true').dataset.song === 'overdrive', 'Overdrive plays first')
const pick = [...songRows].find(row => row.getAttribute('aria-checked') !== 'true')
fireEvent.click(pick)
assert(localStorage.getItem('hermes.cadence.wrapped.song') === pick.dataset.song && pick.getAttribute('aria-checked') === 'true', 'picking a song plays it and remembers it')
assert(tunes(), 'the song panel stays open after a pick, so you can try another')
fireEvent.click(tunes().querySelector('[data-mute]'))
assert(soundButton().getAttribute('aria-pressed') === 'false' && soundButton().getAttribute('aria-label') === 'Muted. Choose a song or unmute', 'muting from the song panel flips the button')
assert(localStorage.getItem('hermes.cadence.wrapped.sound') === 'off', 'the mute choice is remembered')
await waitFor(() => assert(live.calls.some(([name]) => name === 'suspend'), 'a muted soundtrack goes quiet and stops working'))
assert(audioLog.contexts.length === 1, 'muting from the top bar never starts a new soundtrack')
fireEvent.click(tunes().querySelector('[data-mute]'))
assert(localStorage.getItem('hermes.cadence.wrapped.sound') === 'on' && live.state === 'running', 'unmuting plays again')
fireEvent.keyDown(tunes(), { key: 'Escape' })
assert(!tunes(), 'Escape closes the song panel')
w7.unmount()
assert(live.calls.some(([name]) => name === 'close'), 'leaving Wrapped stops the music')
document.body.innerHTML = '<div id="w8"></div>'
localStorage.setItem('hermes.cadence.wrapped.sound', 'off')
clearQueryCache()
audioLog.contexts = []
const w8 = render(h(WrappedPage), { container: document.getElementById('w8') })
await waitFor(() => assert(document.querySelector('[data-slide="intro"]'), 'the story opens muted'))
const stage8 = document.querySelector('.hw-stage')
stage8.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 711, right: 400, bottom: 711 })
fireEvent.click(stage8, { clientX: 380, clientY: 300 })
assert(audioLog.contexts.length === 0 && soundButton().getAttribute('aria-pressed') === 'false', 'a muted choice stays muted on the next visit')
w8.unmount()
delete globalThis.AudioContext
delete window.AudioContext
localStorage.clear()
document.body.innerHTML = '<div id="w9"></div>'
clearQueryCache()
const w9 = render(h(WrappedPage), { container: document.getElementById('w9') })
await waitFor(() => assert(document.querySelector('[data-slide="intro"]'), 'the story opens without Web Audio'))
assert(!soundButton(), 'no sound button where the device cannot play sound')
w9.unmount()

// --- Test 9: slides without data are skipped ---
const sparse = {
  ...wrappedFixture,
  models: { distinct: 0, top: [] },
  tools: { calls: 0, distinct: 0, top: [] },
  shipping: { ...wrappedFixture.shipping, pushes: 0, commits: 0 },
  agentic: Object.fromEntries(Object.keys(wrappedFixture.agentic).map(k => [k, 0])),
  projects: { distinct: 0, top: [] }
}
const sparseKeys = buildSlides(sparse).map(([key]) => key)
for (const missing of ['models', 'tools', 'shipping', 'agentic', 'projects']) {
  assert(!sparseKeys.includes(missing), `${missing} slide should be skipped without data`)
}
assert(sparseKeys[0] === 'intro' && sparseKeys.at(-1) === 'share', 'intro first and share last')

// --- Test 10: every card size and layout paints without throwing, and no private text is drawn ---
function recordingContext(drawn) {
  const gradient = { addColorStop() {} }
  return new Proxy({}, {
    get(target, prop) {
      if (prop in target) return target[prop]
      if (prop === 'measureText') return text => ({ width: String(text).length * 10 })
      if (prop === 'createLinearGradient' || prop === 'createRadialGradient') return () => gradient
      if (prop === 'fillText' || prop === 'strokeText') return text => drawn.push(String(text))
      return () => {}
    },
    set(target, prop, value) {
      target[prop] = value
      return true
    }
  })
}
const titles = [wrappedFixture.moments.first?.title, wrappedFixture.moments.busiest_session?.title, ...wrappedFixture.projects.top.map(row => row.name)].filter(Boolean)
for (const size of Object.keys(CARD_SIZES)) {
  for (const layout of ['bento', 'poster']) {
    for (const colorway of Object.keys(COLORWAYS)) {
      const drawn = []
      const canvas = { width: 0, height: 0, getContext: () => recordingContext(drawn) }
      assert(paintCard(canvas, { data: wrappedFixture, colorway, layout, size, handle: 'komet' }) === true, `paint ${size} ${layout}`)
      assert(canvas.width === CARD_SIZES[size].w && canvas.height === CARD_SIZES[size].h, `${size} canvas size`)
      assert(drawn.some(text => text.includes('WRAPPED')), `${size} ${layout} should carry the Wrapped footer or title`)
      assert(drawn.includes('CADENCE') && drawn.includes(`WRAPPED ${wrappedFixture.year}`), `${size} ${layout} ${colorway} names the plugin at the bottom: CADENCE · WRAPPED ${wrappedFixture.year}`)
      const ownText = drawn.filter(text => text !== 'CADENCE')
      for (const title of titles) {
        assert(!ownText.some(text => text.toLowerCase().includes(title.toLowerCase())), `${size} ${layout} must not draw "${title}"`)
      }
    }
  }
}
assert(paintCard({ getContext: () => null }, { data: wrappedFixture, colorway: 'blue', layout: 'bento', size: 'x' }) === false, 'no canvas context should not throw')
for (const texture of ['dither', 'ascii', 'clean']) {
  for (const layout of ['bento', 'poster']) {
    const drawn = []
    const canvas = { width: 0, height: 0, getContext: () => recordingContext(drawn) }
    assert(paintCard(canvas, { data: wrappedFixture, colorway: 'blue', layout, size: Object.keys(CARD_SIZES)[0], handle: 'komet', texture }) === true, `paint ${texture} ${layout}`)
    assert(drawn.includes('CADENCE'), `${texture} ${layout} card still names the plugin`)
    if (texture === 'ascii') assert(drawn.some(text => /^[.:\-=+*#%@]$/.test(text)), 'the ASCII card draws its glyph field')
    for (const title of titles) assert(!drawn.filter(text => text !== 'CADENCE').some(text => text.toLowerCase().includes(title.toLowerCase())), `${texture} card must not draw "${title}"`)
  }
}
assert(caption(wrappedFixture).includes('#HermesWrapped'), 'caption should carry the hashtag')
assert(palette('nope').key === 'blue', 'unknown colorway falls back to blue')
assert(defaultYear(new Date(2027, 0, 5)) === 2026 && defaultYear(new Date(2026, 11, 2)) === 2026, 'January shows last year')
assert(defaultYear(new Date(2026, 0, 5)) === FIRST_YEAR, 'January of the launch year never falls back before Hermes')
assert(otherYearOf(2026, new Date(2026, 11, 2)) === null, 'the launch year has no earlier year to switch to')
assert(otherYearOf(2027, new Date(2027, 5, 2)) === 2026 && otherYearOf(2026, new Date(2027, 5, 2)) === 2027, 'later years switch between real Hermes years')
assert(growth({ year: 2026, totals: { messages: 10, previous_year_messages: 4 } }) === null, 'the launch year has nothing to compare against')

// --- Test 11: agents, sigils and badges ---
const { agentArgs, sigilShape, superlatives, DISPLAY_WOFF2, WRAPPED_SONGS, DEFAULT_SONG, songSheet, SCORE_SAMPLES, videoPlan, videoSize, pickVideoType, paintVideoFrame } = harness
const engine = await readFile(join(__dirname, '..', '..', 'wrapped.py'), 'utf8')
const pyBlock = name => engine.slice(engine.indexOf(`${name} = `), engine.indexOf('\n}', engine.indexOf(`${name} = `)) + 2)
const archetypeKeys = [...pyBlock('ARCHETYPES').matchAll(/^\s+"(\w+)":/gm)].map(match => match[1])
const pyColorways = [...engine.match(/^COLORWAYS = \(([^)]*)\)/m)[1].matchAll(/"(\w+)"/g)].map(match => match[1])
assert(archetypeKeys.length >= 10, 'read the archetypes from wrapped.py')
assert(JSON.stringify(Object.keys(COLORWAYS).sort()) === JSON.stringify([...pyColorways].sort()), 'JS colorways match wrapped.py')
assert(DEFAULT_SONG === 'overdrive', 'every Wrapped starts with Overdrive')
{
  const kept = localStorage.getItem('hermes.cadence.wrapped.song')
  for (const stale of [null, 'ascent', 'highlands']) {
    if (stale === null) localStorage.removeItem('hermes.cadence.wrapped.song')
    else localStorage.setItem('hermes.cadence.wrapped.song', stale)
    for (const key of archetypeKeys) assert(videoPlan({ ...wrappedFixture, archetype: { ...wrappedFixture.archetype, key } }).song === WRAPPED_SONGS.overdrive, `${key} starts with Overdrive when the saved song is ${stale}`)
  }
  if (kept === null) localStorage.removeItem('hermes.cadence.wrapped.song')
  else localStorage.setItem('hermes.cadence.wrapped.song', kept)
}
assert(JSON.stringify(Object.keys(WRAPPED_SONGS)) === JSON.stringify(['overdrive', 'nocturne']), 'Wrapped offers Overdrive and Nocturne only')
for (const [name, list] of Object.entries(SCORE_SAMPLES)) {
  for (const [, text] of list) {
    const head = Buffer.from(text.slice(0, 8), 'base64')
    assert(head.subarray(0, 3).toString('latin1') === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0), `${name} is an embedded MP3 recording`)
  }
}
for (const [key, song] of Object.entries(WRAPPED_SONGS)) {
  const sheet = songSheet(song)
  assert(sheet.bars.length === 16 && sheet.beats === sheet.bars.length * 4, `${key} has one chord per bar and a melody that fills every bar`)
  assert(song.bpm >= 80 && song.bpm <= 130, `${key} keeps a steady tempo`)
  for (const [inst, shift] of [...song.voices.intro, ...song.voices.groove]) {
    const notes = SCORE_SAMPLES[inst].map(([note]) => note)
    for (const { note } of sheet.line) assert(Math.min(...notes.map(n => Math.abs(n - note - shift))) <= 5, `${key} plays ${inst} within five semitones of a real recording`)
  }
}
assert(JSON.stringify(agentArgs(null)) === '[]', 'all agents passes no agent flag')
assert(JSON.stringify(agentArgs('scout')) === JSON.stringify(['--agent', 'scout']), 'one agent passes --agent')
assert(JSON.stringify(sigilShape(wrappedFixture)) === JSON.stringify(sigilShape(wrappedFixture)), 'sigil is deterministic')
const badges = Object.values(superlatives(wrappedFixture.agents))
assert(badges.length && new Set(badges).size === badges.length, 'each badge goes to one agent')
assert(Buffer.from(DISPLAY_WOFF2, 'base64').subarray(0, 4).toString('latin1') === 'wOF2', 'embedded display font is woff2')
assert(buildSlides(wrappedFixture).some(([key]) => key === 'pantheon'), 'pantheon shows with several agents')
assert(!buildSlides({ ...wrappedFixture, agents: wrappedFixture.agents.slice(0, 1) }).some(([key]) => key === 'pantheon'), 'pantheon hides with one agent')

// --- Test 12: the video plan lands on the beat and fits a post ---
for (const key of archetypeKeys) {
  const data = { ...wrappedFixture, archetype: { ...wrappedFixture.archetype, key } }
  const plan = videoPlan(data)
  assert(JSON.stringify(plan) === JSON.stringify(videoPlan(data)), `${key} plan is deterministic`)
  assert(plan.scenes[0].key === 'intro' && plan.scenes.at(-1).key === 'outro', `${key} opens and closes`)
  assert(plan.duration >= 25 && plan.duration <= 60, `${key} runs ${plan.duration.toFixed(1)}s`)
  plan.scenes.forEach((scene, index) => {
    const beats = scene.start / plan.beat
    assert(Math.abs(beats - Math.round(beats)) < 1e-6 && Math.round(beats) % 4 === 0, `${key} ${scene.key} starts on a bar line`)
    if (index) assert(Math.abs(scene.start - (plan.scenes[index - 1].start + plan.scenes[index - 1].length)) < 1e-9, `${key} ${scene.key} follows on`)
    assert(index === 0 ? scene.transition === 'none' : scene.transition !== 'none', `${key} ${scene.key} transition`)
  })
}
const calm = videoPlan({ ...wrappedFixture, mood: { ...wrappedFixture.mood, mad: 0, thanks: 0 }, agents: [], shipping: { ...wrappedFixture.shipping, pushes: 0, commits: 0 } })
assert(!calm.scenes.some(scene => ['mood', 'pantheon', 'shipping'].includes(scene.key)), 'scenes without data are skipped')
const { moodLead } = harness
assert(moodLead({ mad: 4, thanks: 300 }).tone === 'kind', 'gratitude leads when thanks outnumber anger')
assert(moodLead({ mad: 2, thanks: 0 }).tone === 'mad' && moodLead({ mad: 2, thanks: 1 }).tone === 'kind', 'a couple of slips never headline')
assert(moodLead({ mad: 40, thanks: 12 }).tone === 'mad', 'anger leads only when it outnumbers thanks')
assert(moodLead({ mad: 0, thanks: 9 }).note === 'and never once lost your cool', 'a calm year says so')
for (const mood of [{ mad: 312, thanks: 1451 }, { mad: 40, thanks: 12 }, { mad: 0, thanks: 9 }, { mad: 7, thanks: 0 }]) {
  const lead = moodLead(mood)
  const other = lead.tone === 'kind' ? mood.mad : mood.thanks
  assert(lead.value === (lead.tone === 'kind' ? mood.thanks : mood.mad) && (other ? lead.note.includes(String(other)) : /never once/.test(lead.note)), 'every year shows both how often you thanked Hermes and how often you got mad')
}
for (const size of Object.keys(CARD_SIZES)) {
  const box = videoSize(size)
  assert(box.w % 2 === 0 && box.h % 2 === 0 && Math.min(box.w, box.h) <= 1080, `${size} video size is encodable`)
  assert(Math.abs(box.w / box.h - CARD_SIZES[size].w / CARD_SIZES[size].h) < 0.01, `${size} video keeps the card shape`)
}

// --- Test 13: the recorder prefers MP4 and falls back to WebM ---
const recorder = supported => ({ isTypeSupported: type => supported.includes(type) })
const best = pickVideoType(recorder(['video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/webm']))
assert(best.ext === 'mp4' && best.postable, 'H.264 MP4 first')
const vp9mp4 = pickVideoType(recorder(['video/mp4', 'video/webm;codecs=vp9,opus']))
assert(vp9mp4.ext === 'webm' && !vp9mp4.postable, 'an MP4 of unknown codecs loses to WebM')
assert(pickVideoType(recorder(['video/mp4'])).ext === 'mp4' && !pickVideoType(recorder(['video/mp4'])).postable, 'plain MP4 is a last resort and not marked postable')
assert(pickVideoType(recorder([])) === null, 'no type means no video')
assert(pickVideoType(null) === null, 'no recorder means no video')

// --- Test 14: every video frame paints and keeps private text off ---
for (const key of ['storm', 'night', 'conductor']) {
  const data = { ...wrappedFixture, archetype: { ...wrappedFixture.archetype, key } }
  const plan = videoPlan(data)
  const drawn = []
  const ctx = recordingContext(drawn)
  ctx.canvas = {}
  const run = { plan, data, c: palette('wing'), W: 1080, H: 1920, backdrop: {}, card: {} }
  for (let t = 0; t <= plan.duration; t += plan.beat / 3) paintVideoFrame(ctx, run, t)
  assert(drawn.some(text => text === String(data.year)), `${key} video shows the year`)
  assert(drawn.some(text => text === data.archetype.name.toUpperCase() || text.startsWith(data.archetype.name.toUpperCase().slice(0, 4))), `${key} video names the archetype`)
  const painted = drawn.filter(text => !text.includes('CADENCE FOR HERMES AGENT'))
  for (const title of titles) assert(!painted.some(text => text.toLowerCase().includes(title.toLowerCase())), `video must not draw "${title}"`)
}

// --- Test 15: the plugin keeps to the catalog's rules ---
const source = await readFile(pluginPath, 'utf8')
{
  const engineCode = source.split('\n').filter(line => !line.startsWith('const SCORE_SAMPLES = ')).join('\n')
  for (const name of Object.keys(SCORE_SAMPLES)) assert(engineCode.includes(`'${name}'`), `the embedded ${name} recording is played by a song, so no unused audio ships`)
}
assert(!/\b20(1\d|2[0-5])\b/.test(source), 'plugin.js must not name a year before Hermes Agent launched')
assert(!/\bopacity: [\d.]+,[^}\n]*className: '[^']*hw-(?:fade|rise|pop|pulse|cell|bloom|twinkle)|className: '[^']*hw-(?:fade|rise|pop|pulse|cell|bloom|twinkle)[^']*',[^}\n]*\bopacity: [\d.]+/.test(source), 'An element that animates opacity must set its resting see-through level with fillOpacity or strokeOpacity, because the animation ends at full opacity')
assert(source.includes("key === 'share' ? key : `${key}-${colorway}`"), 'The share screen must stay mounted when the colorway changes, so its scroll and settings are kept')
assert(!/power\s*level/i.test(source), 'Wrapped keeps its own wording: the tier climb is called Your ascent, never power level')
assert(/function MoodSide[\s\S]{0,600}?jsx\(Big, \{[^}]*room: \d+/.test(source), 'the Feelings counts fit their half-width card, so the × never runs past the edge')
assert(/outro\(ctx, c, data, W, H, s, p, pulse, card\) \{[\s\S]{0,240}const room = H - barH/.test(source), 'the video end card shrinks above the GET YOURS bar, so the CADENCE footer is never covered')
assert(!/colour/i.test(source), 'Wrapped uses American spelling: color, never colour')
assert(/function ColorChip[\s\S]{0,700}?alignItems: 'center', justifyContent: 'center'[\s\S]{0,200}?className: 'hw-display hw-cap'/.test(source) && /\.hw-cap\{[^}]*text-box:trim-both cap alphabetic/.test(source) && !/function ColorChip[\s\S]{0,900}?padding: `/.test(source), 'the Aa on each color chip is centered on its cap height, never pushed by padding')
assert(/const TEXTURES = \['dither', 'ascii', 'clean'\]/.test(source) && source.includes("'hw-btn hw-mono hw-texture'"), 'the story keeps a Texture button with a Clean choice, so the dither and ASCII art can always be turned off')
assert(/texture === 'clean' \? jsx\(Grain/.test(source), 'the Clean texture brings back the plain grain backdrop')
assert(/jsx\(VideoMaker, \{[^}]*texture: c\.texture/.test(source) && /const fx = videoTexture\(c, W, H, texture\)/.test(source), 'Save video records in the style picked in the share studio')
assert(!/outline-offset:\s*[1-9]|outlineOffset: ?[1-9]/.test(source), 'focus and selection rings draw inside their box, so no scrolling panel or edge can clip them')
assert(/queryKey: \['cadence', 'wrapped', year, agent\],[\s\S]{0,260}?readInSteps\([\s\S]{0,200}?retry: false/.test(source), 'the year is read in steps with no blind retries, so a slow store never runs the same timeout again and again')
assert(source.includes("children: pickerLabel(data, agent, true) }),") && /key: 'more', 'aria-hidden': true, style: \{ flexShrink: 0 \}/.test(source) && source.includes('current < last && stageW >= 400 ?'), 'the top bar keeps the agent picker readable beside the sound button: a short label that trims at its end, an arrow that never clips, and the Share shortcut only where it fits')
assert(!/'aria-label': '(Next|Previous) slide',\s*style: \{ position: 'absolute', (left|right): u\(/.test(source) && source.includes('function SideArrow'), 'slide arrows sit beside the story, never on top of it; phones tap instead')
assert(!/outlineOffset: [1-9]|\.hw-swatch[^{]*\{[^}]*(translate|outline-offset:[1-9])/.test(source), 'swatch rings stay inside the button, so the scrolling studio never clips them')
assert(!/hw-feather/.test(source) && !/position: 'sticky'/.test(source), 'the share studio has no panel, blur or pinned bar behind its save buttons, so nothing blocks the slide')
assert(/quietly\(audio\.resume\(\)\)\s*fade\(0\.[1-4]\)\s*const context = audio\s*loadScore\(context\)\.then/.test(source), 'the music is heard within a breath of starting: a short fade, then the first bar as soon as the samples decode, never a slow swell')
assert(!/createOscillator|createPeriodicWave/.test(source) && /decodeAudioData\(sampleBytes\(text\)/.test(source) && /const room = audio\.createConvolver\(\)/.test(source), 'the score plays recorded instruments embedded in the plugin, in a room reverb, never code-synthesized tones')
assert(!/hw-sound'[\s\S]{0,500}?onClick: toggleSound/.test(source) && (source.match(/jsx\(SoundMenu, \{/g) || []).length === 2, 'both sound buttons open the song panel, never a bare mute toggle')
assert(/closeButton,\s*music && tunes \? jsx\(SoundMenu/.test(source) && source.includes("style: { position: 'relative', display: 'flex', alignItems: 'center', gap: 4 },"), 'on a phone the song panel hangs from the right edge of the top bar, so it never runs off the story')
assert(/const out = audio\.createGain\(\)\s*out\.gain\.value = 0\.(?:4\d?|5\d?)\s/.test(source), 'Save video records the songs near -14 LUFS with headroom, never clipping at full scale')
assert(/Save video' \}|children: 'Save video'/.test(source) && /background: c\.deep, flex: 1[^\n]*Save video/.test(source), 'the outlined Save video button has its own solid fill over scrolled content')
assert(!/className: '[^']*\bflex-col\b[^']*\boverflow-y-auto\b[^']*'|className: '[^']*\boverflow-y-auto\b[^']*\bflex-col\b[^']*'/.test(source), 'a scrolling page keeps its flex column inside the scroller, so cards never shrink to nothing when the page runs long')
for (const banned of ['querySelector', 'getElementById', 'MutationObserver', 'eval(', 'new Function', 'import(', 'innerHTML', '.prototype.']) {
  assert(!source.includes(banned), `plugin.js must not use ${banned}`)
}
assert(!/[\u200b-\u200f\u2028\u2029\ufeff]/.test(source), 'plugin.js must not hide invisible characters; write them as escapes')
for (const line of source.split('\n').filter(line => line.startsWith('import '))) {
  assert(/from '(@hermes\/plugin-sdk|react|react\/jsx-runtime)'$/.test(line), `unexpected import: ${line}`)
}

// --- Test 16: combining machines adds remote totals over Hermes's own routes and removes them ---
document.body.innerHTML = '<div id="m"></div>'
localStorage.clear()
clearQueryCache()
activityCalls = []
wrappedMode = 'ok'
const exported = { kind: 'hermes-wrapped-machine', version: 1, machine: 'vps', year: defaultYear() }
const remoteCalls = []
sdkHost.profileRoutes = async () => [
  { connectionId: 'here', mode: 'local', primary: true, profile: 'default', targetProfile: 'default' },
  { connectionId: 'vps', mode: 'remote', profile: 'vps', targetProfile: 'ops' },
  { connectionId: 'vps', mode: 'remote', profile: 'vps-scout', targetProfile: 'scout' }
]
sdkHost.requestProfile = async (route, method, payload) => {
  remoteCalls.push({ route: route.connectionId, method, argv: payload.argv })
  return { code: 0, output: `loading\n${JSON.stringify(exported)}` }
}
let machinesOn = [{ name: 'laptop', messages: 120 }]
const wrappedImpl = globalThis.__cadenceActivityImpl
globalThis.__cadenceActivityImpl = async argv => {
  if (argv.includes('--add-json')) {
    activityCalls.push([...argv])
    const added = JSON.parse(argv[argv.indexOf('--add-json') + 1])
    machinesOn = [...machinesOn, { name: added.machine, messages: 40 }]
    return { added: added.machine }
  }
  if (argv.includes('--remove')) {
    activityCalls.push([...argv])
    machinesOn = machinesOn.filter(row => row.name !== argv[argv.indexOf('--remove') + 1])
    return { removed: true }
  }
  const report = await wrappedImpl(argv)
  return argv[0] === 'wrapped' ? { ...report, machines: machinesOn, machines_skipped: [{ file: 'old.json', reason: 'not a Wrapped export' }] } : report
}
render(h(WrappedPage), { container: document.getElementById('m') })
await waitFor(() => assert(document.querySelector('[data-slide="intro"]'), 'wrapped renders with machines'))
const picker = screen.getByRole('button', { name: /^Showing / })
assert(picker.textContent.includes('2 machines'), `picker notes the machines: ${picker.textContent}`)
fireEvent.click(picker)
fireEvent.click(screen.getByRole('menuitem', { name: /Combine machines/ }))
const sheet = await screen.findByRole('dialog', { name: 'Combine machines' })
assert(sheet.textContent.includes('no chats, titles or project names'), 'sheet says only totals travel')
assert(sheet.textContent.includes(`hermes cadence wrapped --export --year ${defaultYear()}`), 'sheet shows the export command')
assert(sheet.textContent.includes('old.json') && sheet.textContent.includes('not a Wrapped export'), 'sheet lists skipped files with a reason')
await waitFor(() => assert(sheet.textContent.includes('1 other machine is connected: vps.'), 'one remote per connection'))
const wrappedBefore = activityCalls.filter(args => args[0] === 'wrapped' && args.length === 5 && args[3] === '--budget').length
fireEvent.click(screen.getByRole('button', { name: 'Add it' }))
await waitFor(() => assert(sheet.textContent.includes('Added vps.'), 'adding reports the machine'))
assert(screen.getByRole('button', { name: 'Refresh' }), 'a second press refreshes the machine')
assert(remoteCalls.length === 1 && remoteCalls[0].route === 'vps' && remoteCalls[0].method === 'cli.exec', 'export runs once on the remote route')
assert(JSON.stringify(remoteCalls[0].argv) === JSON.stringify(['--profile', 'ops', 'cadence', 'wrapped', '--export', '--year', String(defaultYear()), '--budget', '45', '--json']), `remote export argv: ${remoteCalls[0].argv}`)
const addCall = activityCalls.find(args => args.includes('--add-json'))
assert(addCall && JSON.parse(addCall[addCall.indexOf('--add-json') + 1]).machine === 'vps', 'the export is added on this machine')
await waitFor(() => assert(activityCalls.filter(args => args[0] === 'wrapped' && args.length === 5 && args[3] === '--budget').length > wrappedBefore, 'adding reloads the Wrapped'))
await waitFor(() => assert(screen.getByRole('dialog').textContent.includes('vps'), 'the added machine is listed'))
fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0])
await waitFor(() => assert(activityCalls.some(args => args.includes('--remove') && args.includes('laptop') && args.includes(String(defaultYear()))), 'remove names the machine and year'))
await waitFor(() => assert(screen.getByRole('dialog').textContent.includes('laptop is no longer counted.'), 'removal is confirmed'))
fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
await waitFor(() => assert(!screen.queryByRole('dialog'), 'Escape closes the sheet'))
sdkHost.requestProfile = async () => ({ code: 2, output: "cadence: error: unrecognized arguments: --export" })
fireEvent.click(screen.getByRole('button', { name: /^Showing / }))
fireEvent.click(screen.getByRole('menuitem', { name: /Combine machines/ }))
const again = await screen.findByRole('dialog', { name: 'Combine machines' })
await waitFor(() => assert(again.textContent.includes('Add it'), 'remote offered again'))
fireEvent.click(screen.getByRole('button', { name: 'Add it' }))
await waitFor(() => assert(again.textContent.includes('Could not add vps: install or update Cadence there first'), 'an old Cadence on the other machine gets a plain fix'))
delete sdkHost.profileRoutes
delete sdkHost.requestProfile
globalThis.__cadenceActivityImpl = wrappedImpl

// --- Test 17: big numbers and names are never clipped or cut short ---
const displayRule = source.match(/^\.hw-display\{.*?line-height:([\d.]+)/m)
assert(displayRule && Number(displayRule[1]) >= 0.9, 'display text keeps enough line height for its glyphs')
const longNames = {
  ...wrappedFixture,
  projects: { distinct: 9, top: [
    { name: 'hermes-browser-extension-for-everyone', sessions: 239, messages: 9120 },
    { name: 'kometstudiosweb', sessions: 217, messages: 8800 },
    { name: 'a-really-long-repository-name-with-many-parts', sessions: 20, messages: 400 }
  ] },
  agents: (wrappedFixture.agents || []).map((agent, i) => (i ? agent : { ...agent, name: 'research-and-development-night-shift' }))
}
for (const fixture of [wrappedFixture, longNames]) {
  for (const [key, Slide] of buildSlides(fixture)) {
    const view = render(h(Slide, { c: palette('blue'), data: fixture, n: 2, colorway: 'blue', setColorway: () => {} }))
    for (const element of view.container.querySelectorAll('.hw-display')) {
      for (let node = element; node && node !== view.container; node = node.parentElement) {
        const clips = ['hidden', 'clip'].includes(node.style.overflow) || ['hidden', 'clip'].includes(node.style.overflowX) || ['hidden', 'clip'].includes(node.style.overflowY)
        assert(!clips, `${key}: "${element.textContent}" sits inside a box that clips it`)
        assert(node.style.textOverflow !== 'ellipsis', `${key}: "${element.textContent}" is cut with an ellipsis`)
      }
      const lh = Number(element.style.lineHeight)
      assert(!element.style.lineHeight || lh >= 0.9, `${key}: "${element.textContent}" line height ${element.style.lineHeight} is too tight`)
    }
    view.unmount()
  }
}

// --- Test 18: the sigil's lines meet exactly ---
const { sigilPetal, SIGIL, sigilLoops, sigilSpoke, sigilNodeRadius } = harness
const weekendHeavy = { ...wrappedFixture, calendar: { ...wrappedFixture.calendar, weekday: [90, 1, 1, 1, 1, 1, 80] } }
const skips = new Set()
for (const fixture of [wrappedFixture, weekendHeavy, { ...wrappedFixture, year: 2027 }, { ...wrappedFixture, totals: { ...wrappedFixture.totals, messages: 7 } }]) {
  const shape = sigilShape(fixture)
  skips.add(shape.skip)
  const near = (a, b) => Math.abs(a - b) < 1e-9
  const turn = angle => ((angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)
  const inner = SIGIL.ring * Math.cos((shape.skip * Math.PI) / shape.nodes.length)
  shape.petals.forEach((petal, i) => {
    assert(near(petal.angle, -Math.PI / 2 + i * shape.step), 'petals sit on the hours, midnight at the top')
    const { tip, controls, end } = sigilPetal(shape, petal)
    assert(end[1] === SIGIL.hub, 'each petal ends on the hub')
    assert(tip <= inner - 1, 'petals stay inside the lines that join the dots')
    assert(controls.every(([angle]) => Math.abs(angle - petal.angle) < shape.step / 2), 'petals never cross their neighbours')
  })
  assert(shape.nodes.length === 12, 'one dot for each month')
  shape.nodes.forEach((node, i) => {
    assert(near(node.angle, shape.petals[node.petal].angle), 'every dot sits on the line of a petal')
    const [from, to] = sigilSpoke(shape, node)
    assert(from > sigilPetal(shape, shape.petals[node.petal]).tip && to < SIGIL.ring - sigilNodeRadius(node) && from < to, 'each spoke runs from its petal tip to its dot without touching either')
  })
  const loops = sigilLoops(shape)
  assert(loops.flat().sort((a, b) => a - b).join() === shape.nodes.map((_, i) => i).join(), 'the lines pass through every dot exactly once')
  assert(12 % shape.sides === 0 && shape.corners.length === shape.sides, 'the hub shape divides the months evenly')
  for (const corner of shape.corners) assert(shape.nodes.some(node => near(turn(node.angle), turn(corner))), 'every hub corner points at a dot')
}
assert(skips.has(1) && skips.has(2), 'weekday-heavy years get a ring, weekend-heavy years get a star')

assert(reactWarnings.length === 0, `React list keys must be unique and present:\n${[...new Set(reactWarnings)].join('\n')}`)
let rootWidth = 1280
Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', {
  configurable: true,
  get() { return this.classList && this.classList.contains('hw-root') ? rootWidth : 0 }
})
document.body.innerHTML = '<div id="railView"></div>'
localStorage.clear()
clearQueryCache()
globalThis.AudioContext = FakeAudioContext
window.AudioContext = FakeAudioContext
const railView = render(h(WrappedPage), { container: document.getElementById('railView') })
await waitFor(() => assert(document.querySelector('[data-slide="intro"]'), 'the story opens beside its controls'))
const railBox = document.querySelector('.hw-rail')
assert(railBox && railBox.getAttribute('role') === 'toolbar', 'on a wide window the controls sit in a rail beside the story')
const railIds = Array.from(railBox.querySelectorAll('button')).map(b => b.getAttribute('data-rail'))
for (const id of ['agents', 'texture', 'colorway', 'play', 'share', ...(window.AudioContext ? ['sound'] : [])]) assert(railIds.includes(id), `the rail has ${id}`)
const railStage = document.querySelector('.hw-stage')
const stageButtons = Array.from(railStage.querySelectorAll('button')).filter(b => !/^Go to slide/.test(b.getAttribute('aria-label') || ''))
assert(stageButtons.length === 1 && stageButtons[0].getAttribute('aria-label') === 'Close Hermes Wrapped', `only the close button stays on the slide: ${stageButtons.map(b => b.getAttribute('aria-label')).join(', ')}`)
assert(!railStage.contains(railBox), 'the rail sits outside the slide, so tapping it never turns a page')
fireEvent.click(railBox.querySelector('[data-rail="sound"]'))
const railTunes = screen.getByRole('menu', { name: 'Choose a song' })
assert(railBox.contains(railTunes) && railTunes.querySelectorAll('[data-song]').length === 2 && railTunes.querySelector('[data-mute]'), 'the rail sound button opens a side panel with both songs and mute, like the agents button')
fireEvent.click(railBox.querySelector('[data-rail="agents"]'))
assert(!screen.queryByRole('menu', { name: 'Choose a song' }), 'opening the agent menu closes the song panel')
assert(screen.getByRole('menu', { name: 'Choose an agent' }), 'the rail opens the agent menu')
fireEvent.click(screen.getByRole('menuitem', { name: /Combine machines/ }))
await screen.findByRole('dialog', { name: 'Combine machines' })
assert(railStage.contains(screen.getByRole('dialog', { name: 'Combine machines' })), 'Combine machines still opens in the middle of the story')
railView.unmount()
delete globalThis.AudioContext
delete window.AudioContext
rootWidth = 500
document.body.innerHTML = '<div id="phoneView"></div>'
clearQueryCache()
const phoneView = render(h(WrappedPage), { container: document.getElementById('phoneView') })
await waitFor(() => assert(document.querySelector('[data-slide="intro"]'), 'the story opens on a phone'))
assert(!document.querySelector('.hw-rail'), 'a phone has no room beside the story, so no rail')
assert(screen.getByRole('button', { name: /^Showing / }) && document.querySelector('.hw-stage .hw-texture'), 'a phone keeps the controls in the top bar')
phoneView.unmount()
rootWidth = 1280

console.log('cadence desktop harness: ok')
console.log('activity call patterns (sample):', JSON.stringify(activityCalls.slice(0, 12)))
