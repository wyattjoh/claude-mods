import type { EngineInterface as Engine, PluginOptions, Register } from 'claude-code'
import type { Level } from '../types'

export const ORDER: readonly Level[] = ['low', 'medium', 'high', 'xhigh', 'max']
const FALLBACK: Level = 'high'
const levelRef = { plugin: 'effort-keys', key: 'level' } as const

export const isLevel = (value: unknown): value is Level =>
  typeof value === 'string' && (ORDER as readonly string[]).includes(value)

/**
 * The levels between the configured lowest and highest, in order.
 */
export function levelRange(options: PluginOptions): Level[] {
  const lowest = isLevel(options.lowest) ? ORDER.indexOf(options.lowest) : 0
  const highest = isLevel(options.highest) ? ORDER.indexOf(options.highest) : ORDER.indexOf('xhigh')
  return ORDER.slice(Math.min(lowest, highest), Math.max(lowest, highest) + 1)
}

/**
 * The next level in `range` from `current`, wrapping at either end.
 */
export function step(range: readonly Level[], current: Level, direction: 'up' | 'down'): Level | undefined {
  if (range.length === 0) return undefined
  const rank = ORDER.indexOf(current)
  return direction === 'up'
    ? (range.find(level => ORDER.indexOf(level) > rank) ?? range[0])
    : ([...range].reverse().find(level => ORDER.indexOf(level) < rank) ?? range[range.length - 1])
}

export const register: Register = (on, options) => {
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined && isLevel(e.effort)) await remember($, e.effort)
    return yield* next(e)
  })

  // A person's own `/effort <level>`; this mod's own runs skip this hook.
  on('command.run', { command: 'effort' }, async ($, e, next) => {
    const result = await next(e)
    const level = e.args.trim()
    if (isLevel(level)) await remember($, level)
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const below = await next(e)
    const { Box, Button } = $.ui.resolve(e)
    return (
      <Box>
        <Box display="none">
          <Button key="effort-keys-up" label="raise effort" action="strip:jump9" onPress={() => shift($, options, 'up')} />
          <Button key="effort-keys-down" label="lower effort" action="strip:jump8" onPress={() => shift($, options, 'down')} />
        </Box>
        {below}
      </Box>
    )
  })
}

async function remember($: Engine, level: Level) {
  if ((await $.state.get(levelRef)).value !== level) await $.state.set(levelRef, level)
}

async function currentLevel($: Engine): Promise<Level> {
  const seen = (await $.state.get(levelRef)).value
  if (isLevel(seen)) return seen
  const settings = await $.settings.read()
  const model = await $.session.model()
  const perModel = settings.modelSettings as Record<string, { effortLevel?: unknown } | undefined> | undefined
  const configured = perModel?.[model]?.effortLevel ?? settings.effortLevel
  return isLevel(configured) ? configured : FALLBACK
}

async function shift($: Engine, options: PluginOptions, direction: 'up' | 'down') {
  const target = step(levelRange(options), await currentLevel($), direction)
  if (target === undefined) return
  await $.command.run({ command: 'effort', args: target })
  await remember($, target)
}
