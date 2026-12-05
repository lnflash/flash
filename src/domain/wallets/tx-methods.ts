export const SettlementMethod = {
  IntraLedger: "intraledger",
  OnChain: "onchain",
  Lightning: "lightning",
} as const

export const PaymentInitiationMethod = {
  IntraLedger: "intraledger",
  OnChain: "onchain",
  Lightning: "lightning",
} as const

// Which chain an on-chain payment moved on. IBEX reports it only through the
// transaction type id (3/4 On-Chain, 9/10 Crypto, 11/12 Taproot); the Crypto
// rows are USDT. IBEX's transaction list does not name the chain a USDT row
// used, so the value names the asset family rather than guessing a chain.
export const OnChainNetwork = {
  Bitcoin: "bitcoin",
  Taproot: "taproot",
  Usdt: "usdt",
} as const
