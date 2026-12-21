import { USDAmount } from "@domain/shared"

/**
 * Caps the Flash cashout service fee at `maxFeeCents`. The percentage fee
 * (config `cashout.fee`) still applies below the cap, so a $5,000 cashout at
 * 2% pays $100 and anything larger pays the same $100.
 *
 * Applied after any Fee Discount: a discount can only lower the fee further,
 * never lift it above the cap. An unparseable cap leaves the fee as it is.
 */
export const capCashoutServiceFee = (
  serviceFee: USDAmount,
  maxFeeCents: bigint,
): USDAmount => {
  const cap = USDAmount.cents(maxFeeCents)
  if (cap instanceof Error) return serviceFee
  return serviceFee.isGreaterThan(cap) ? cap : serviceFee
}
