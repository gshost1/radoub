// What a model call costs, computed on the host from token counts. One place for prices, one
// function for the arithmetic: the run ledger and the evaluation records both use it.

/** Dollars per million tokens. */
export interface Prices {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** `input` includes cache reads and writes, as eve counts it. */
export interface TokenCounts {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Anthropic list prices; cache writes are the 5-minute rate. Add a model here to price its runs. */
export const MODEL_PRICES: Record<string, Prices> = {
  "claude-sonnet-5-5": { input: 2, cacheRead: 0.1, cacheWrite: 2.5, output: 10 },
};

/** The price table row for a model id, or undefined when radoub has no price for it. A gateway id's `provider/` prefix and a trailing `-YYYYMMDD` snapshot date are ignored. */
export function pricesFor(model: string | undefined): Prices | undefined {
  const name = model?.trim().split("/").at(-1)?.replace(/-\d{8}$/, "");
  return name && Object.hasOwn(MODEL_PRICES, name) ? MODEL_PRICES[name] : undefined;
}

/** What `t` cost at `p`: fresh input, cache reads and writes, and output, each at its price. */
export function costAt(t: TokenCounts, p: Prices): number {
  const read = t.cacheRead ?? 0;
  const write = t.cacheWrite ?? 0;
  const fresh = Math.max(0, t.input - read - write);
  return (fresh * p.input + read * p.cacheRead + write * p.cacheWrite + t.output * p.output) / 1e6;
}

/** The cost of a run's tokens on `model`, in dollars to six places, or undefined when the model has no price. */
export function costUsdFor(tokens: TokenCounts | undefined, model: string | undefined): number | undefined {
  const prices = pricesFor(model);
  if (!prices || !tokens) return undefined;
  const cost = costAt(tokens, prices);
  return Number.isFinite(cost) ? Math.round(cost * 1e6) / 1e6 : undefined;
}
