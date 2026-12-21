import {
  onChainLiveStage,
  onChainLiveStatusData,
  onChainLiveStatusKey,
} from "@domain/notifications/onchain-live-status"

describe("onChainLiveStage", () => {
  it("maps IBEX statuses to the app's stages", () => {
    expect(onChainLiveStage("INITIATED")).toEqual({ stage: 1, outcome: 0 })
    expect(onChainLiveStage("mempool")).toEqual({ stage: 1, outcome: 0 })
    expect(onChainLiveStage("BLOCKCHAIN")).toEqual({ stage: 2, outcome: 0 })
    expect(onChainLiveStage("CONFIRMED")).toEqual({ stage: 3, outcome: 1 })
    expect(onChainLiveStage("FAILED")).toEqual({ stage: 1, outcome: 2 })
    expect(onChainLiveStage("SOMETHING")).toBeUndefined()
  })
})

describe("onChainLiveStatusData", () => {
  it("is all strings, with a 64-hex key and no IBEX id", () => {
    const data = onChainLiveStatusData({
      ibexTransactionId: "tx-1",
      status: "MEMPOOL",
      walletId: "w",
      currency: "USD",
      amount: 12.5,
      amountSat: 20000.4,
    })
    expect(data).toEqual({
      type: "onchain_receive_status",
      key: onChainLiveStatusKey("tx-1"),
      status: "MEMPOOL",
      stage: "1",
      outcome: "0",
      walletId: "w",
      currency: "USD",
      amount: "12.5",
      amountSat: "20000",
    })
    expect(data?.key).toMatch(/^[a-f0-9]{64}$/)
  })

  it("falls back to the txid, and gives nothing without an id or a known status", () => {
    const base = { walletId: "w", currency: "USD" }
    expect(onChainLiveStatusData({ ...base, txid: "abc", status: "MEMPOOL" })?.key).toBe(
      onChainLiveStatusKey("abc"),
    )
    expect(onChainLiveStatusData({ ...base, status: "MEMPOOL" })).toBeUndefined()
    expect(
      onChainLiveStatusData({ ...base, txid: "abc", status: "WEIRD" }),
    ).toBeUndefined()
  })
})
