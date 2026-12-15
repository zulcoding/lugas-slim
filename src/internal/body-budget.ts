/**
 * Body budget selection and clamping (ADR-0019, SEC-001).
 *
 * A route override takes precedence over the application default, which
 * takes precedence over the 1 MiB parser default. The explicit serve-time
 * `maxRequestBodySize` of the listener that accepted the request clamps
 * the selected budget — ceilings are bound per listener (Bun passes the
 * receiving server to route handlers), never through a mutable app-wide
 * slot, so concurrent listeners with different ceilings stay independent.
 * `serve()` rejects only explicit budgets above its own ceiling at
 * startup (LUGAS_BODY_003).
 */
export const DEFAULT_BODY_BUDGET_BYTES = 1024 * 1024;

export type BudgetsContext = {
  /** Application default budget in bytes (`defineApp({ bodyBudget })`). */
  readonly appDefault: number | undefined;
  /**
   * Explicit ceiling per serving listener, keyed by the Bun server object
   * that accepted the connection. Registered by `serveApp()` only after a
   * successful bind; a failed serve registers nothing. The wrapper object
   * distinguishes "listener without a configured ceiling" from "unknown
   * server". Weak keys let stopped listeners be collected.
   */
  readonly ceilingsByServer: WeakMap<object, { readonly ceiling: number | undefined }>;
  /** Every explicitly configured route budget (startup audit + rejection). */
  readonly routeBudgets: number[];
};

export function createBudgetsContext(appDefault: number | undefined): BudgetsContext {
  return { appDefault, ceilingsByServer: new WeakMap(), routeBudgets: [] };
}

/** Bind a listener's explicit ceiling (undefined = none configured). */
export function registerServerCeiling(
  budgets: BudgetsContext,
  server: object,
  ceiling: number | undefined,
): void {
  budgets.ceilingsByServer.set(server, { ceiling });
}

/**
 * Overflow-safe `Content-Length` pre-read check shared by both parsers
 * (SEC-001): a decimal length beyond JS's finite numeric range must still
 * refuse before reading, so digit strings are compared as text, never via
 * `Number(...)` (which yields `Infinity` and would skip the check).
 * Non-decimal values return false — streamed byte counting is the backstop.
 */
export function contentLengthExceedsBudget(header: string | null, budget: number): boolean {
  if (header === null) return false;
  const digits = header.trim().replace(/^0+(?=\d)/, "");
  if (!/^\d+$/.test(digits)) return false;
  const budgetDigits = String(budget);
  if (digits.length !== budgetDigits.length) return digits.length > budgetDigits.length;
  return digits > budgetDigits;
}

export function resolveEffectiveBudget(
  routeBudget: number | undefined,
  budgets: BudgetsContext | undefined,
  server?: object | undefined,
): number {
  const selected = routeBudget ?? budgets?.appDefault ?? DEFAULT_BODY_BUDGET_BYTES;
  // Only the receiving listener's ceiling clamps. A handler invoked
  // without a server (direct pipeline use) has no listener ceiling; the
  // selected budget — 1 MiB by default — still applies.
  const ceiling = server !== undefined ? budgets?.ceilingsByServer.get(server)?.ceiling : undefined;
  return ceiling !== undefined ? Math.min(selected, ceiling) : selected;
}
