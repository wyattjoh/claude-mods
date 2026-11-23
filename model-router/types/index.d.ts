/**
 * Where the router stands this session: waiting for the first prompt, asking
 * the endpoint, finished, or skipped (a resumed session).
 */
export type Phase = 'armed' | 'routing' | 'done' | 'skipped'

/**
 * What the router decided for this session's first prompt.
 */
export type Route = {
  /** The alias the endpoint picked, or null when it kept the current model. */
  pick: string | null
  /** Why: the pick's probability, a timeout, an error, or below the threshold. */
  reason: string
  /** The effort set with the model, from the /config row for that alias. */
  effort?: string
  /** How long deciding and switching took. */
  latencyMs?: number
}

/**
 * Whether routing is on for this session, and why it was turned off: by
 * `/model-router off`, or by choosing a model yourself.
 */
export type Toggle = {
  isOn: boolean
  reason: string | null
}

/**
 * One model the router can switch to: when the endpoint should pick it
 * (empty: never offered) and the effort set with it (`keep` leaves it).
 */
export type ModelEntry = {
  when: string
  effort: string
}

/**
 * The router's config file, `~/.config/claude-mods/model-router.json`.
 */
export type Config = {
  endpoint: string
  question: string
  minProbability: number
  timeoutMs: number
  models: Record<string, ModelEntry>
}

/**
 * The config as last read, with the file's path and why it didn't parse.
 */
export type ConfigState = {
  config: Config
  error: string | null
  path: string
}

declare module 'claude-code' {
  interface PluginState {
    'model-router': {
      phase: Phase
      route: Route | null
      toggle: Toggle
      /** The settings window's focused row key, for its ❯ cursor. */
      focus: string | null
      /** The config file as last read. */
      config: ConfigState | null
    }
  }
}
