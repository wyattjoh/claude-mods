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

declare module 'claude-code' {
  interface PluginState {
    'model-router': {
      phase: Phase
      route: Route | null
      toggle: Toggle
      /** The settings window's focused row key, for its ❯ cursor. */
      focus: string | null
    }
  }
}
