import { expect, test } from 'claude-code/testing'

import { levelRange, step } from './register'

const BAND = {
  plugin: 'effort-keys',
  component: 'AbovePrompt',
  surface: 'terminal',
  props: {
    hasSurvey: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 75,
    scroll: { offset: 0, bodyRows: 9, contentRows: 1 },
    view: {},
  },
} as never

test('steps wrap inside the configured range', () => {
  const range = levelRange({ lowest: 'low', highest: 'xhigh' })
  expect(step(range, 'xhigh', 'up')).toBe('low')
  expect(step(range, 'low', 'down')).toBe('xhigh')
  expect(step(range, 'medium', 'up')).toBe('high')
  expect(step(levelRange({ lowest: 'medium', highest: 'high' }), 'max', 'up')).toBe('medium')
})

test("a key press runs /effort with the next level, from the last request's level", async ($, on) => {
  const runs: string[] = []
  on('command.run', (_, e) => {
    runs.push(`/${e.command} ${e.args}`)
    return {}
  })
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] } as never
  })

  // The main thread's last request ran at medium.
  for await (const _ of $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 } as never)) {
  }

  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'effort-keys-up' })
  await ui.press({ key: 'effort-keys-up' })
  await ui.press({ key: 'effort-keys-down' })
  await ui.unmount()

  expect(runs).toEqual(['/effort high', '/effort xhigh', '/effort high'])
})

test('with nothing seen yet, it starts from the settings level', async ($, on) => {
  const runs: string[] = []
  on('command.run', (_, e) => {
    runs.push(e.args ?? '')
    return {}
  })
  on('settings.read', () => ({ value: { effortLevel: 'low' } }) as never)
  on('session.model', () => ({ value: 'claude-opus-5-5' }) as never)

  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'effort-keys-up' })
  await ui.unmount()

  expect(runs).toEqual(['medium'])
})
