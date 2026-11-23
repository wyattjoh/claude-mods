/**
 * A reasoning effort level as `/effort` takes it.
 */
export type Level = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

declare module 'claude-code' {
  interface PluginState {
    'effort-keys': {
      /** Claude Code's effort level as last seen: a main-thread request, an `/effort` run, or a key press. */
      level: Level | null
    }
  }
}
