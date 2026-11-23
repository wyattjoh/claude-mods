/**
 * What the router decided for this session's first prompt.
 */
export type Route = {
  /** The alias the endpoint picked, or null when it kept the current model. */
  pick: string | null
  /** Why: the pick's probability, a timeout, an error, or below the threshold. */
  reason: string
}

declare module 'claude-code' {
  interface PluginState {
    'model-router': {
      /** Set once the session's first prompt has been routed; reset by /clear. */
      routed: boolean
      /** The last decision, for /model-router status. */
      route: Route | null
    }
  }
}
