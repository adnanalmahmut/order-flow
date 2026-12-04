/**
 * The merchant dashboard's public origin, for "Sell on OrderFlow" links, or
 * undefined to hide them. Optional and read directly (not through serverEnv)
 * because the shop layout also renders at build time without deployment
 * configuration.
 */
export function merchantOrigin(): string | undefined {
  const origin = process.env.MERCHANT_APP_ORIGIN;
  return origin && /^https:\/\//.test(origin) ? origin : undefined;
}
