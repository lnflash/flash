import { randomUUID } from "crypto"

import type { Send } from "@app/usdt-send/send"
import {
  mongoUsdtSendStore,
  simulatedDebitedMicro,
  UsdtSendRecord,
} from "@services/usdt-send/store"

describe("simulated USDT balance reservations in Mongo", () => {
  const accountId = randomUUID()
  const store = mongoUsdtSendStore()
  const send = (totalMicro: string): Send => ({
    id: randomUUID(),
    accountId,
    walletId: "fixture-wallet",
    simulated: true,
    address: `0x${"11".repeat(20)}`,
    idempotencyKey: randomUUID(),
    quoteId: randomUUID(),
    amountMicro: (BigInt(totalMicro) - 1_250_000n).toString(),
    feeMicro: "1250000",
    totalMicro,
    status: "SUBMITTING",
    createdAt: new Date(),
    updatedAt: new Date(),
  })

  afterEach(async () => {
    await UsdtSendRecord.deleteMany({ accountId })
  })

  it("reserves the remaining balance exactly once, including older records without a sequence", async () => {
    const { id, ...legacy } = send("200000000")
    await UsdtSendRecord.create({ _id: id, ...legacy, status: "UNCERTAIN" })
    const contenders = Array.from({ length: 10 }, () => send("300000000"))
    const results = await Promise.all(contenders.map((s) => store.insertSend(s)))
    expect(results.filter((r) => r === "inserted")).toHaveLength(1)
    expect(results.filter((r) => r === "insufficient_balance")).toHaveLength(9)
    expect(await simulatedDebitedMicro(accountId)).toBe(500_000_000n)
    const winner = contenders[results.indexOf("inserted")]
    await store.transition(winner.id, ["SUBMITTING"], { status: "FAILED" })
    expect(await store.insertSend(send("300000000"))).toBe("inserted")
    expect(await simulatedDebitedMicro(accountId)).toBe(500_000_000n)
  })

  it("preserves the transaction id established by an earlier concurrent read", async () => {
    const s = send("2000000")
    expect(await store.insertSend(s)).toBe("inserted")
    await store.transition(s.id, ["SUBMITTING"], { status: "UNCERTAIN" })
    const first = await store.transition(s.id, ["UNCERTAIN"], {
      status: "PENDING",
      providerTransactionId: "provider-a",
    })
    expect(first?.providerTransactionId).toBe("provider-a")
    expect(
      await store.transition(s.id, ["UNCERTAIN", "PENDING"], {
        status: "COMPLETED",
        providerTransactionId: "provider-b",
      }),
    ).toBeNull()
    expect(await store.getSend(accountId, s.id)).toMatchObject({
      status: "PENDING",
      providerTransactionId: "provider-a",
    })
  })
})
