import { atom, read, update } from 'claude-code'
import type { EngineInterface as Engine, PluginOptions, Register } from 'claude-code'
import type { Phase, Route, Toggle } from '../types'

const phaseAtom = atom({ plugin: 'model-router', key: 'phase' } as const, 'armed')
const focusAtom = atom({ plugin: 'model-router', key: 'focus' } as const, null)
const routeAtom = atom({ plugin: 'model-router', key: 'route' } as const, null)
const ON: Toggle = { isOn: true, reason: null }
const toggleAtom = atom({ plugin: 'model-router', key: 'toggle' } as const, ON)

const NAME = 'model-router'
const SETTINGS = 'model-router-settings'
const ROUTED_MODELS = ['haiku', 'sonnet', 'opus', 'fable'] as const
const EFFORT_CYCLE = ['keep', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const PROBABILITY_CYCLE = [0.3, 0.4, 0.5, 0.6, 0.7] as const
const TIMEOUT_CYCLE = [1000, 2500, 5000] as const

/** Decision models read a bounded window of the state; the head carries the request. */
const MAX_STATE_CHARS = 1500

export type Choices = Record<string, string>

/**
 * Parses `alias: description; alias: description` into an object; entries
 * without a colon or with an empty alias are skipped.
 */
export function parseChoices(raw: unknown): Choices {
  if (typeof raw !== 'string') return {}
  const entries = raw
    .split(';')
    .map(entry => entry.trim())
    .filter(entry => entry.includes(':'))
    .map(entry => {
      const at = entry.indexOf(':')
      return [entry.slice(0, at).trim(), entry.slice(at + 1).trim()] as const
    })
    .filter(([alias, description]) => alias !== '' && description !== '')
  return Object.fromEntries(entries)
}

/**
 * The System One request body asking which of `choices` fits `text`.
 */
export function decisionRequest(text: string, choices: Choices, instructions: string) {
  return {
    state: { request: text.slice(0, MAX_STATE_CHARS) },
    questions: { model: { type: 'choice', instructions, criteria: choices } },
  }
}

/**
 * Reads the pick out of a System One response: the chosen alias when it is
 * one of `choices` and its probability reaches `minProbability`.
 */
export function readPick(body: unknown, choices: Choices, minProbability: number): Route {
  const answer = (body as { answers?: { model?: { choice?: unknown; probabilities?: Record<string, unknown> } } } | null)
    ?.answers?.model
  const choice = answer?.choice
  if (typeof choice !== 'string' || !Object.hasOwn(choices, choice)) return { pick: null, reason: 'no usable answer' }
  const probability = Number(answer?.probabilities?.[choice] ?? 0)
  const shown = probability.toFixed(2)
  return probability >= minProbability
    ? { pick: choice, reason: `p=${shown}` }
    : { pick: null, reason: `${choice} at p=${shown} is under ${minProbability}` }
}

/**
 * Whether the session already runs the model an alias names
 * (`opus` and `claude-opus-5-5`, or two spellings of one id).
 */
export function isSameModel(alias: string, sessionModel: string): boolean {
  const a = alias.toLowerCase()
  const s = sessionModel.toLowerCase()
  return a === s || s.includes(`-${a}-`) || s.startsWith(`${a}-`)
}

/**
 * The footer label, in the Pi router's `[Auto] model — reason` shape.
 */
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
type Level = (typeof LEVELS)[number]

/**
 * The /config field holding an alias's effort: `opus` → `effortOpus`.
 */
export function effortKey(alias: string): string {
  return `effort${alias.charAt(0).toUpperCase()}${alias.slice(1).toLowerCase()}`
}

/**
 * The effort set for a routed alias in /config (`effortOpus` and so on), or
 * undefined to leave the session's effort as it is.
 */
export function effortFor(options: PluginOptions, alias: string): Level | undefined {
  const value = options[effortKey(alias)]
  return typeof value === 'string' && (LEVELS as readonly string[]).includes(value) ? (value as Level) : undefined
}

export function modeLabel(isConfigured: boolean, toggle: Toggle, phase: Phase, route: Route | null): string {
  if (!isConfigured) return '[Auto] off'
  if (!toggle.isOn) return toggle.reason ? `[Auto] off — ${toggle.reason}` : '[Auto] off'
  if (phase === 'armed') return '[Auto] armed'
  if (phase === 'routing') return '[Auto] routing…'
  if (phase === 'skipped') return '[Auto] skipped'
  if (route?.pick) return `[Auto] ${route.pick}${route.effort ? ` · ${route.effort}` : ''} · ${route.reason}`
  return `[Auto] kept — ${route?.reason ?? 'no decision'}`
}

/**
 * The transcript line for a decision, like the Pi router's entry:
 * `[Auto] model — reason · latency`.
 */
export function decisionLine(route: Route, model: string): string {
  const latency = route.latencyMs === undefined ? '' : ` · ${Math.round(route.latencyMs)} ms`
  const effort = route.effort ? ` · ${route.effort}` : ''
  const head = route.pick ? `[Auto] ${model}${effort}` : `[Auto] kept ${model}`
  return `${head} — ${route.reason}${latency}${route.pick ? ' · defaults unchanged' : ''}`
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await $.command.register({
      name: 'model-router',
      description: 'Model router: show its state, or turn routing on or off for this session',
      argumentHint: '[on | off | status] (no argument opens settings)',
    })
    if ((await read($, phaseAtom)) === 'armed' && (await hasConversation($))) await update($, phaseAtom, () => 'skipped')
    return result
  })

  // A /clear starts a fresh conversation: route its first prompt again. A
  // /resume continues an old one, so leave it alone.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, phaseAtom, () => 'armed')
      await update($, routeAtom, () => null)
    }
    if (e.reason === 'resume') await update($, phaseAtom, () => 'skipped')
    return next(e)
  })

  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const label = modeLabel(isConfigured(options), await read($, toggleAtom), await read($, phaseAtom), await read($, routeAtom))
    return next({ ...e, props: { ...e.props, modes: [...e.props.modes, label] } })
  })

  on('command.run', { command: 'model-router' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === '') {
      await $.ui.open({ id: SETTINGS, title: 'Model router', focus: true, closeOnEscape: true, rows: 24 })
      return {}
    }
    if (arg === 'on') await update($, toggleAtom, () => ON)
    if (arg === 'off') await update($, toggleAtom, () => ({ isOn: false, reason: 'turned off' }))
    if (arg !== 'on' && arg !== 'off' && arg !== 'status') return { text: 'usage: /model-router [on | off | status]' }
    const model = await $.session.model()
    const route = await read($, routeAtom)
    const label = modeLabel(isConfigured(options), await read($, toggleAtom), await read($, phaseAtom), route)
    const decision = route ? ` · ${decisionLine(route, model)}` : ''
    return { text: `${label} · session model ${model}${decision}` }
  })

  // The settings live in the /model-router window, so keep its rows out of
  // the crowded /config list; a hidden row still takes $.config.set.
  on('config.describe', async ($, e, next) => {
    const row = await next(e)
    return e.key.startsWith(`${NAME}.`) ? { ...row, isHidden: true } : row
  })

  on('ui.render', { component: 'Pane', requestId: SETTINGS }, async ($, e) => {
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const toggle = await read($, toggleAtom)
    const route = await read($, routeAtom)
    const focused = await read($, focusAtom)
    const model = await $.session.model()
    const label = modeLabel(isConfigured(options), toggle, await read($, phaseAtom), route)

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>{label}</Text>
          <Text dimColor>{`session model ${model}`}</Text>
          {route ? <Text dimColor>{decisionLine(route, model)}</Text> : null}
        </Box>
        <Box flexDirection="column">
          {settingsRows(options, toggle).map((row, i) => (
            <Button key={row.key} plain autoFocus={i === 0 ? true : undefined} onPress={() => stepSetting($, options, row.key, 1)}>
              <Text color="suggestion">{row.key === focused ? '❯ ' : '  '}</Text>
              <Text color={row.key === focused ? 'suggestion' : undefined}>{row.label.padEnd(22)}</Text>
              <Text color={row.color}>{row.value}</Text>
            </Button>
          ))}
          <Text dimColor>↑/↓ select · Enter changes · ↓ past the list to edit the fields</Text>
        </Box>
        <Box flexDirection="column">
          <Text>Endpoint</Text>
          <Input
            key="endpoint"
            placeholder="https://…/v1/systemone (empty turns routing off)"
            value={endpointOf(options)}
            submitLabel="save"
            onSubmit={value => setOption($, 'endpoint', value.trim())}
          />
        </Box>
        <Box flexDirection="column">
          <Text>Choices</Text>
          <Text dimColor>alias: when to use it, separated by ;</Text>
          <Input
            key="choices"
            rows={4}
            value={typeof options.choices === 'string' ? options.choices.split(/;\s*/).join(';\n') : ''}
            submitLabel="save"
            onSubmit={value => setOption($, 'choices', value.split('\n').map(line => line.trim()).filter(Boolean).join(' ').replace(/;\s*/g, '; ').trim())}
          />
        </Box>
        <Box flexDirection="column">
          <Text>Question</Text>
          <Input
            key="instructions"
            rows={3}
            value={typeof options.instructions === 'string' ? options.instructions : ''}
            submitLabel="save"
            onSubmit={value => setOption($, 'instructions', value.trim())}
          />
        </Box>
        <Text dimColor>Esc to close</Text>
      </Box>
    )
  })

  // The ring's position, so the focused row can draw its ❯.
  on('ui.focus', { requestId: SETTINGS }, async ($, e, next) => {
    const result = await next(e)
    if (!result?.deny) await update($, focusAtom, () => e.element ?? null)
    return result
  })

  // Choosing a model yourself turns routing off for the session. The router's
  // own /model runs skip this hook, and its switches are source 'command'.
  on('command.run', { command: 'model' }, async ($, e, next) => {
    const result = await next(e)
    if (e.origin.kind === 'composer' && e.args.trim() !== '') await turnOff($, 'manual /model')
    return result
  })

  on('classic.PostModelSwitch', async ($, e, next) => {
    const result = await next(e)
    if (e.source === 'picker') await turnOff($, 'model picker')
    return result
  })

  on('prompt.submit', async ($, e, next) => {
    // Slash commands (a /clear included) leave the router armed; only a typed
    // prompt is routed. The phase, not `$.session.turns()`, says whether the
    // conversation has started: turns() counts slash-command rows too.
    if (e.origin.kind !== 'composer' || e.command || e.isMeta) return next(e)
    if (!isConfigured(options) || !(await read($, toggleAtom)).isOn) return next(e)
    if ((await read($, phaseAtom)) !== 'armed') return next(e)
    if (e.attachments?.length) {
      await update($, phaseAtom, () => 'skipped')
      return next(e)
    }
    await update($, phaseAtom, () => 'routing')
    // /model can't run inside a hook the turn waits on, so hold the prompt,
    // switch once the session is idle, then send the prompt as typed.
    const text = e.text
    $.clock.after(0, () => routeThenSubmit($, options, text))
    return { drop: 'model-router: picking a model for this session…' }
  })
}

/**
 * Whether the model has answered in this conversation: true for a resumed
 * session, false for a fresh one even after slash commands (which
 * `$.session.turns()` counts) or a plugin reload.
 */
async function hasConversation($: Engine): Promise<boolean> {
  const messages = await $.session.messages({ last: 50 })
  return !('deny' in messages) && messages.some(message => message.role === 'assistant')
}

/**
 * Writes one of this plugin's /config rows, as if changed there; the engine
 * reloads the module with the new options and the window redraws.
 */
async function setOption($: Engine, field: string, value: string | number) {
  const written = await $.config.set({ key: `${NAME}.${field}`, value })
  if ('deny' in written && typeof written.deny === 'string') $.ui.toast(`model-router: ${written.deny}`)
}

/**
 * The settings list's rows, values as the person reads them and colored by
 * kind: on/off, an effort level, a number.
 */
export function settingsRows(options: PluginOptions, toggle: Toggle) {
  const effortColor: Record<string, string> = { keep: 'subtle', low: 'inactive', medium: 'warning', high: 'success', xhigh: 'claude', max: 'error' }
  return [
    { key: 'routing', label: 'Routing', value: toggle.isOn ? 'on' : `off${toggle.reason ? ` (${toggle.reason})` : ''}`, color: toggle.isOn ? 'success' : 'error' },
    ...ROUTED_MODELS.map(alias => {
      const effort = effortFor(options, alias) ?? 'keep'
      return { key: effortKey(alias), label: `Effort for ${alias}`, value: effort, color: effortColor[effort] ?? 'subtle' }
    }),
    { key: 'minProbability', label: 'Minimum probability', value: String(numberOption(options, 'minProbability', 0.4)), color: 'suggestion' },
    { key: 'timeoutMs', label: 'Timeout', value: `${numberOption(options, 'timeoutMs', 2500)} ms`, color: 'suggestion' },
  ]
}

/**
 * The value `step` places away from `current` in `cycle`, wrapping.
 */
export function stepIn<T>(cycle: readonly T[], current: unknown, step: 1 | -1): T {
  const at = cycle.indexOf(current as T)
  const from = at === -1 ? (step === 1 ? -1 : 0) : at
  return cycle[(from + step + cycle.length) % cycle.length] as T
}

async function stepSetting($: Engine, options: PluginOptions, key: string, step: 1 | -1) {
  if (key === 'routing') {
    await update($, toggleAtom, current => (current.isOn ? { isOn: false, reason: 'turned off' } : ON))
    return
  }
  if (key === 'minProbability') return setOption($, key, stepIn(PROBABILITY_CYCLE, numberOption(options, key, 0.4), step))
  if (key === 'timeoutMs') return setOption($, key, stepIn(TIMEOUT_CYCLE, numberOption(options, key, 2500), step))
  if (key.startsWith('effort')) return setOption($, key, stepIn(EFFORT_CYCLE, options[key] ?? 'keep', step))
}

async function turnOff($: Engine, reason: string) {
  await update($, toggleAtom, () => ({ isOn: false, reason }))
}

function isConfigured(options: PluginOptions): boolean {
  return endpointOf(options) !== '' && Object.keys(parseChoices(options.choices)).length > 0
}

function endpointOf(options: PluginOptions): string {
  return typeof options.endpoint === 'string' ? options.endpoint.trim() : ''
}

function numberOption(options: PluginOptions, key: 'minProbability' | 'timeoutMs', fallback: number): number {
  const value = Number(options[key])
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

async function routeThenSubmit($: Engine, options: PluginOptions, text: string) {
  const startedAt = await $.clock.now()
  try {
    const decided = await decide($, options, text)
    const effort = decided.pick === null ? undefined : effortFor(options, decided.pick)
    const route = { ...decided, ...(effort ? { effort } : {}), latencyMs: (await $.clock.now()) - startedAt }
    if (route.pick !== null) {
      const model = isSameModel(route.pick, await $.session.model()) ? undefined : route.pick
      await switchForSession($, model, effort)
    }
    await update($, routeAtom, () => route)
    $.ui.log(decisionLine(route, await $.session.model()))
  } catch (error) {
    await update($, routeAtom, () => ({ pick: null, reason: `error: ${String(error).slice(0, 120)}` }))
  } finally {
    await update($, phaseAtom, () => 'done')
    await clearHeldDraft($, text)
    await $.prompt.submit({ text, asUser: true })
  }
}

/**
 * A dropped prompt goes back into the input box; empty it before the resend,
 * unless the person has started typing something else there.
 */
async function clearHeldDraft($: Engine, text: string) {
  try {
    if ((await $.prompt.read()).text.trim() === text.trim()) await $.prompt.fill({ text: '' })
  } catch {
    // No box to clear (headless or under a dialog).
  }
}

async function decide($: Engine, options: PluginOptions, text: string): Promise<Route> {
  const choices = parseChoices(options.choices)
  const instructions = typeof options.instructions === 'string' && options.instructions.trim() !== ''
    ? options.instructions
    : 'Which model should handle this request?'
  const request = $.http
    .fetch(endpointOf(options), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(decisionRequest(text, choices, instructions)),
    })
    .then(response => response.ok
      ? readPick(JSON.parse(response.text), choices, numberOption(options, 'minProbability', 0.4))
      : { pick: null, reason: `endpoint answered ${response.status}` })
  const timeoutMs = numberOption(options, 'timeoutMs', 2500)
  const timeout = $.clock.sleep(timeoutMs).then((): Route => ({ pick: null, reason: `timed out after ${timeoutMs}ms` }))
  return Promise.race([request, timeout])
}

/**
 * Switches the live model with /model and the effort with /effort, which both
 * also save what they set as defaults, then writes the user settings file
 * back as it was so the defaults stay. Writes nothing back when anything
 * besides `model` and `effortLevel` changed meanwhile.
 */
async function switchForSession($: Engine, model: string | undefined, effort: Level | undefined) {
  if (model === undefined && effort === undefined) return
  const path = `${await $.env.get('HOME')}/.claude/settings.json`
  const original = await readText($, path)
  if (model !== undefined) await $.command.run({ command: 'model', args: model })
  if (effort !== undefined) await $.command.run({ command: 'effort', args: effort })
  if (original === null) return
  const after = await readText($, path)
  if (after === null || after === original) return
  if (!onlySessionKeysDiffer(original, after)) {
    $.ui.log('model-router: settings.json changed beyond the model and effort while switching; left it as is')
    return
  }
  await $.fs.write(path, original)
}

async function readText($: Engine, path: string): Promise<string | null> {
  try {
    return String(await $.fs.read(path))
  } catch {
    return null
  }
}

/**
 * True when two settings files parse and differ in nothing but the keys
 * /model and /effort write: `model` and `effortLevel`.
 */
export function onlySessionKeysDiffer(before: string, after: string): boolean {
  try {
    const { model: _m1, effortLevel: _e1, ...restBefore } = JSON.parse(before) as Record<string, unknown>
    const { model: _m2, effortLevel: _e2, ...restAfter } = JSON.parse(after) as Record<string, unknown>
    return JSON.stringify(restBefore) === JSON.stringify(restAfter)
  } catch {
    return false
  }
}
