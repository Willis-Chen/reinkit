/** Public target state only. Never forward the underlying driver error to a model. */
export class TargetError extends Error {
  constructor(
    readonly code:
      | "BROWSER_DISCONNECTED"
      | "CONTEXT_CLOSED"
      | "NO_SURFACES"
      | "INVALID_SURFACE"
      | "ORIGIN_DENIED"
      | "STALE_OBSERVATION"
      | "OBSERVATION_TOO_LARGE"
      | "HUMAN_CONTROL"
      | "CONTROL_BUSY",
  ) {
    super(code)
  }
}
