/** USD to 4 decimals from integer nano-USD, rounding half up once: 1_250_000 nUSD is $0.0013. */
export function usd(nanousd: number): string {
  const tenThousandths = Math.floor((nanousd + 50_000) / 100_000);
  return `$${Math.floor(tenThousandths / 10_000)}.${String(tenThousandths % 10_000).padStart(4, "0")}`;
}
