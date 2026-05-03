/**
 * Critic enable gate.
 *
 * The trading worker imports `isCriticEnabled()` and tap functions; both are
 * cheap no-ops when disabled. This means:
 *   - Unit tests run without spinning up critic infra.
 *   - Production toggles via `CRITIC_ENABLED=true`.
 *
 * Defaults to OFF so Phase 0 ships without changing existing behaviour.
 */
let _override: boolean | null = null;

export function isCriticEnabled(): boolean {
  if (_override !== null) return _override;
  const v = process.env.CRITIC_ENABLED;
  return v === "1" || v === "true";
}

/** Test-only override. */
export function _setCriticEnabledOverride(v: boolean | null): void {
  _override = v;
}
