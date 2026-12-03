import { usdtSupport, type SupportDeps } from "@app/usdt-send/support"
import type { Send } from "@app/usdt-send/send"
import { liveApprovalDigest, openTransferLock } from "@domain/usdt-send/live"

const id = "00000000-0000-4000-8000-000000000001"
const now = new Date()
const terms = {
  accountId: "owner",
  walletId: "customer",
  address: "0x" + "11".repeat(20),
  amountMicro: "1000000",
  totalMicro: "1180000",
  clearingAccountId: "clearing",
}
const hash = "11".repeat(32),
  networkHash = "0x" + "22".repeat(32)
function setup() {
  const send: Send = {
    ...terms,
    id,
    simulated: false,
    quoteId: "quote",
    idempotencyKey: "approval",
    feeMicro: "180000",
    createdAt: now,
    updatedAt: now,
    status: "UNCERTAIN",
    live: {
      stage: "funded",
      sendInfoId: "send-info",
      estimateMicro: "180000",
      estimateText: "0.18",
      estimateCurrencyId: 29,
      estimateSha256: "",
      estimateBody: "",
      marginMicro: "0",
      clearingAccountId: "clearing",
      openLock: openTransferLock(terms),
      approvalDigest: liveApprovalDigest(terms),
      uncertainLeg: "dispatch",
      dispatchStartedAt: now,
      collect: {
        hash,
        bolt11: "invoice",
        mintedAt: now,
        payStartedAt: now,
        debitTransactionId: "debit",
        creditTransactionId: "credit",
      },
      evidence: [
        {
          kind: "webhook",
          at: now,
          ref: "verified-event",
          detail: "payout",
          recipient: { sendInfoId: "send-info", networkTransactionId: networkHash },
        },
      ],
    },
  }
  const debit = {
    id: "debit",
    accountId: "customer",
    amount: 1.18,
    currencyId: 29,
    transactionTypeId: 2,
    networkFee: 0,
    status: "completed",
    payment: { hash },
  }
  const credit = {
    id: "credit",
    accountId: "clearing",
    amount: 1.18,
    currencyId: 29,
    transactionTypeId: 1,
    invoice: { hash, stateId: 1 },
  }
  const payout = {
    id: "payout",
    accountId: "clearing",
    amount: 1,
    currencyId: 29,
    transactionTypeId: 10,
    status: "completed",
  }
  const write = jest.fn(async () => true)
  const deps: SupportDeps = {
    store: { list: async () => [send], get: async () => send, complete: write },
    provider: {
      transactionDetails: async (k) => (k === "debit" ? debit : credit),
      getCryptoSendTransaction: async () => payout,
    },
    chain: jest.fn(async () => ({
      ok: true as const,
      blockNumber: "0x1",
      blockHash: "0x2",
      finalized: "0x3",
    })),
    authenticateArchive: () => undefined,
  }
  return { send, debit, credit, payout, deps, write }
}

describe("USDT support can finalize only a proven payout", () => {
  it("holds a payment with the wrong debit, credit, payout, recipient, or chain evidence", async () => {
    const cases: [string, (f: ReturnType<typeof setup>) => void][] = [
      [
        "original debit",
        (f) => {
          f.debit.payment.hash = "different"
        },
      ],
      [
        "original debit",
        (f) => {
          f.credit.amount = 1.17
        },
      ],
      [
        "as complete",
        (f) => {
          f.payout.status = "failed"
        },
      ],
      [
        "as complete",
        (f) => {
          f.payout.accountId = "another-account"
        },
      ],
      [
        "approved recipient",
        (f) => {
          f.send.live!.evidence![0].recipient!.address = "0x" + "33".repeat(20)
        },
      ],
      [
        "exact final credit",
        (f) => {
          f.deps.chain = async () => ({ ok: false, reason: "not_final" })
        },
      ],
    ]
    for (const [reason, change] of cases) {
      const fixture = setup()
      change(fixture)
      const result = await usdtSupport(fixture.deps).resolve(id, "staff")
      expect(result.status).toBe("Checking")
      expect(result.message).toContain(reason)
      expect(fixture.write).not.toHaveBeenCalled()
    }
  })
  it("accepts complete signed facts saved before a webhook worker runs", async () => {
    const f = setup()
    f.write.mockImplementation(async () => {
      f.send.status = "COMPLETED"
      return true
    })
    const result = await usdtSupport(f.deps).resolve(id, "staff")
    expect(result.status).toBe("Sent")
    expect(f.write).toHaveBeenCalledTimes(1)
  })
})
