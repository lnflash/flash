// Who owns the paying wallet, as authorizeWalletSpend asks it: the caller.
const mockHasPermissions = jest.fn<Promise<boolean>, unknown[]>(async () => true)
jest.mock("@app/accounts/has-permissions", () => ({
  hasPermissions: (...args: unknown[]) => mockHasPermissions(...args),
}))

const mockAuthorizeSend = jest.fn()
jest.mock("@app/payments/authorize-send", () => ({
  // ENG-573 send guard. Default-allow so the existing cases exercise the
  // resolver body; the wiring cases below flip it to a rejection.
  authorizeSend: async (args: unknown) => {
    const result = await mockAuthorizeSend(args)
    return result === undefined ? true : result
  },
}))

const mockPayInvoice = jest.fn()
const mockResolveCashWalletMutationWalletIdForAccount = jest.fn()
const mockUsdWalletAmountFromWalletId = jest.fn()
const mockRecordExceptionInCurrentSpan = jest.fn()
const mockAddEventToCurrentSpan = jest.fn()

jest.mock("@services/tracing", () => ({
  addAttributesToCurrentSpan: jest.fn(),
  addEventToCurrentSpan: (...args: unknown[]) => mockAddEventToCurrentSpan(...args),
  recordExceptionInCurrentSpan: (...args: unknown[]) =>
    mockRecordExceptionInCurrentSpan(...args),
}))

jest.mock("@services/ibex/client", () => ({
  __esModule: true,
  default: { payInvoice: (...args: unknown[]) => mockPayInvoice(...args) },
}))

jest.mock("@app/cash-wallet-cutover", () => ({
  resolveCashWalletMutationWalletIdForAccount: (
    ...args: Parameters<typeof mockResolveCashWalletMutationWalletIdForAccount>
  ) => mockResolveCashWalletMutationWalletIdForAccount(...args),
}))

const mockWithPaymentIdempotency = jest.fn()

// Passthrough by default: the wrapper's own dedupe/lock/fingerprint behavior is
// covered exhaustively by app/payments/idempotency.spec.ts. THIS spec pins the
// WIRING — that the resolver routes its IBEX execution through the wrapper with
// the right key, wallet scope and fingerprint — which is the half a resolver
// can get wrong (and did: this path bypassed the wrapper entirely until
// ENG-533).
jest.mock("@app/payments/idempotency", () => ({
  withPaymentIdempotency: (...args: Parameters<typeof mockWithPaymentIdempotency>) =>
    mockWithPaymentIdempotency(...args),
}))

jest.mock("@app/wallets", () => ({
  usdWalletAmountFromWalletId: (
    ...args: Parameters<typeof mockUsdWalletAmountFromWalletId>
  ) => mockUsdWalletAmountFromWalletId(...args),
}))

// ENG-653: the payee may be another Flash wallet; the resolver marks the
// bolt11's hash before paying so the payee's splits never fire. Default-allow.
const mockMarkOutgoingBolt11 = jest.fn()
jest.mock("@app/payments/mark-outgoing-invoice", () => ({
  // Mark (via the mock), then pay. Marker withdrawal on a rejected payment is
  // covered against the real helper in ln-send-marker-withdrawal.spec.ts.
  payMarkedBolt11: async ({
    pay,
    ...args
  }: {
    paymentRequest: string
    senderWalletId: string
    pay: () => Promise<unknown>
  }) => {
    const result = await mockMarkOutgoingBolt11(args)
    if (result instanceof Error) return result
    return pay()
  },
}))

import { IdempotencyKeyReuseError, WithdrawalLimitsExceededError } from "@domain/errors"
import { InternalTransferMarkerError } from "@domain/payment-splits"
import { ErrorLevel, USDTAmount } from "@domain/shared"
import LnNoAmountUsdInvoicePaymentSendMutation from "@graphql/public/root/mutation/ln-noamount-usd-invoice-payment-send"
import { IbexError, UnconfirmedIbexPayment } from "@services/ibex/errors"

const walletId = "11111111-1111-4111-8111-111111111111" as WalletId
const routedWalletId = "22222222-2222-4222-8222-222222222222" as WalletId
const domainAccount = { id: "account-id" } as Account
const client = {
  cashWalletPresentation: "usdt",
  hasUsdtCashWalletSupport: true,
} as const

type MutationResult = {
  status?: string
  errors: { message: string }[]
}

const resolveMutation = (overrides: Record<string, unknown> = {}) =>
  LnNoAmountUsdInvoicePaymentSendMutation.resolve?.(
    null,
    {
      input: {
        walletId,
        paymentRequest: "lnbc1noamount",
        amount: 1234 as FractionalCentAmount,
        memo: "memo" as Memo,
        ...overrides,
      },
    },
    {
      domainAccount,
      cashWalletClientCapabilities: client,
    } as GraphQLPublicContextAuth,
    {} as never,
  ) as Promise<MutationResult>

describe("LnNoAmountUsdInvoicePaymentSendMutation", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveCashWalletMutationWalletIdForAccount.mockResolvedValue(routedWalletId)
    mockUsdWalletAmountFromWalletId.mockResolvedValue(
      USDTAmount.usdCents("1234") as USDTAmount,
    )
    mockPayInvoice.mockResolvedValue({
      status: 0,
      transaction: { payment: { status: { id: 2 } } },
    })
    mockWithPaymentIdempotency.mockImplementation(
      // Mirrors the real wrapper's no-key path: authorize (ENG-573), then execute.
      async ({
        authorize,
        execute,
      }: {
        authorize?: () => Promise<unknown>
        execute: () => Promise<unknown>
      }) => {
        const authorized = await authorize?.()
        if (authorized instanceof Error) return authorized
        return execute()
      },
    )
  })

  it("marks the bolt11 for the routed wallet before paying it (ENG-653)", async () => {
    const order: string[] = []
    mockMarkOutgoingBolt11.mockImplementationOnce(async () => {
      order.push("mark")
      return true
    })
    mockPayInvoice.mockImplementation(async () => {
      order.push("pay")
      return { status: 0, transaction: { payment: { status: { id: 2 } } } }
    })

    const result = await resolveMutation()

    expect(mockMarkOutgoingBolt11).toHaveBeenCalledWith({
      paymentRequest: "lnbc1noamount",
      senderWalletId: routedWalletId,
    })
    expect(order).toEqual(["mark", "pay"])
    expect(result).toEqual({ errors: [], status: "success" })
  })

  it("pays nothing when the split marker cannot be written (ENG-653)", async () => {
    mockMarkOutgoingBolt11.mockResolvedValueOnce(new InternalTransferMarkerError("mongo"))

    const result = await resolveMutation()

    expect(mockPayInvoice).not.toHaveBeenCalled()
    expect(result.status).toBe("failed")
  })

  it("pays nothing from a wallet the caller does not own", async () => {
    mockHasPermissions.mockResolvedValueOnce(false)

    const result = await resolveMutation()

    expect(mockHasPermissions).toHaveBeenCalledWith(domainAccount.id, routedWalletId)
    expect(result?.status).toBe("failed")
    expect(mockPayInvoice).not.toHaveBeenCalled()
  })

  it("pays the routed wallet with the resolved cent amount", async () => {
    const result = await resolveMutation()

    expect(mockResolveCashWalletMutationWalletIdForAccount).toHaveBeenCalledWith({
      account: domainAccount,
      walletId,
      client,
    })
    expect(mockPayInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice: "lnbc1noamount",
        accountId: routedWalletId,
      }),
    )
    expect(result).toEqual({ errors: [], status: "success" })
  })

  // The two IBEX status readers are structurally interchangeable at the type
  // level — `lnurlPaymentSendStatusOrPending` accepts a payInvoiceV2 response
  // without complaint — so nothing but an assertion at the call site proves this
  // resolver is wired to the payInvoiceV2 one. Wrong-reader-on-wrong-endpoint is
  // exactly the bug class that had shipped on the LNURL rail, and the one thing
  // the reader's own exhaustive unit suite cannot see.
  describe("IBEX status reader wiring", () => {
    it("settles on a payment-level SUCCEEDED even when the top-level status is 0", async () => {
      const result = await resolveMutation()

      expect(result).toEqual({ errors: [], status: "success" })
    })

    it("reports a corroborated top-level failure — a reading only the payInvoiceV2 reader makes", async () => {
      mockPayInvoice.mockResolvedValue({
        status: 3,
        failureReason: 2,
        transaction: { payment: { statusId: 0 } },
      })

      const result = await resolveMutation()

      expect(result).toEqual({ errors: [], status: "failed" })
    })

    it("reports an unreadable response as pending and records it in the payInvoiceV2 reader's own words", async () => {
      // Both readers record at Warn (neither endpoint has a captured response
      // to justify paging), so severity alone no longer tells them apart — the
      // message does: the LNURL reader names payToLnurl and its
      // payment-level settle date. This is the assertion that catches the two
      // readers being swapped.
      //
      // The channel matters as much as the message: a response that claimed
      // NOTHING is recorded as a span event, not a recorded exception, because
      // recordExceptionInCurrentSpan sets the span status to ERROR
      // unconditionally and this shape may be a rail's ordinary answer.
      mockPayInvoice.mockResolvedValue({ status: 0, transaction: { payment: {} } })

      const result = await resolveMutation()

      expect(result).toEqual({ errors: [], status: "pending" })
      expect(mockRecordExceptionInCurrentSpan).not.toHaveBeenCalled()
      expect(mockAddEventToCurrentSpan).toHaveBeenCalledTimes(1)
      const [eventName, eventAttributes] = mockAddEventToCurrentSpan.mock.calls[0]
      expect(eventName).toBe("ibex.payment.unconfirmed")
      expect(eventAttributes["ibex.payment.unconfirmed.level"]).toBe(ErrorLevel.Warn)
      expect(eventAttributes["ibex.payment.unconfirmed.reason"]).toMatch(
        /No recognised payment status in IBEX response/,
      )
      expect(eventAttributes["ibex.payment.unconfirmed.reason"]).not.toMatch(/payToLnurl/)
    })

    it("never reports success from a top-level status alone", async () => {
      mockPayInvoice.mockResolvedValue({ status: 2, transaction: { payment: {} } })

      const result = await resolveMutation()

      expect(result).toEqual({ errors: [], status: "pending" })
      // An unhonoured terminal claim IS worth a red span — the payload
      // disagrees with itself and our `pending` may be wrong in a direction
      // that moved money.
      expect(mockAddEventToCurrentSpan).not.toHaveBeenCalled()
      expect(mockRecordExceptionInCurrentSpan).toHaveBeenCalledTimes(1)
      const [{ error }] = mockRecordExceptionInCurrentSpan.mock.calls[0]
      expect(error).toBeInstanceOf(UnconfirmedIbexPayment)
      expect((error as UnconfirmedIbexPayment).uncorroboratedOutcome).toBe("SUCCEEDED")
    })

    it("never reports failure from a top-level status alone", async () => {
      // A fabricated "failed" sends the user back to retry with a fresh
      // idempotency key against a send that may already have paid.
      mockPayInvoice.mockResolvedValue({ status: 3, transaction: { payment: {} } })

      const result = await resolveMutation()

      expect(result).toEqual({ errors: [], status: "pending" })
    })
  })

  it("maps IBEX pay failures into payload errors", async () => {
    mockPayInvoice.mockResolvedValue(new IbexError(new Error("ibex failed")))

    const result = await resolveMutation()

    expect(result.status).toBe("failed")
    expect(result.errors[0].message).toBeTruthy()
    expect(mockRecordExceptionInCurrentSpan).not.toHaveBeenCalled()
  })

  describe("idempotency wiring (ENG-533)", () => {
    it("routes the IBEX execution through withPaymentIdempotency with key, routed wallet and fingerprint", async () => {
      const result = (await resolveMutation({
        idempotencyKey: "11111111-2222-4333-8444-555555555555",
      })) as MutationResult

      expect(result.errors).toEqual([])
      expect(mockWithPaymentIdempotency).toHaveBeenCalledTimes(1)
      const call = mockWithPaymentIdempotency.mock.calls[0][0]
      expect(call.idempotencyKey).toBe("11111111-2222-4333-8444-555555555555")
      // Scoped to the ROUTED wallet — the one actually debited — so the same
      // key behaves identically across the cash-wallet compat redirect.
      expect(call.senderWalletId).toBe(routedWalletId)
      // Fingerprints the REQUEST as the client sent it (invoice + input
      // amount), so a legitimate same-key retry is recognized as the same
      // payment.
      expect(call.requestFingerprint).toBe("ln-noamount-usd|lnbc1noamount|1234")
    })

    it("serves the wrapper's cached outcome without touching IBEX", async () => {
      // The replay case the wrapper exists for: a double-fire's second request
      // must produce the first result and no second payment. If this fails,
      // the 2026-07-23 double-pay class is back on this path.
      mockWithPaymentIdempotency.mockResolvedValue({ value: "success" })

      const result = (await resolveMutation({
        idempotencyKey: "11111111-2222-4333-8444-555555555555",
      })) as MutationResult

      expect(result.status).toBe("success")
      expect(mockPayInvoice).not.toHaveBeenCalled()
    })

    it("maps a wrapper error (key reuse / lock busy) to a failed payload", async () => {
      mockWithPaymentIdempotency.mockResolvedValue(
        new IdempotencyKeyReuseError("same key, different payment"),
      )

      const result = (await resolveMutation({
        idempotencyKey: "11111111-2222-4333-8444-555555555555",
      })) as MutationResult

      expect(result.status).toBe("failed")
      expect(result.errors.length).toBeGreaterThan(0)
      expect(mockPayInvoice).not.toHaveBeenCalled()
    })

    it("still executes without a key — absent key means passthrough, not rejection", async () => {
      const result = (await resolveMutation()) as MutationResult

      expect(result.errors).toEqual([])
      expect(mockWithPaymentIdempotency.mock.calls[0][0].idempotencyKey).toBeUndefined()
      expect(mockPayInvoice).toHaveBeenCalledTimes(1)
    })
  })
})

describe("ENG-573 send guard wiring", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveCashWalletMutationWalletIdForAccount.mockResolvedValue(routedWalletId)
    mockUsdWalletAmountFromWalletId.mockResolvedValue(
      USDTAmount.usdCents("1234") as USDTAmount,
    )
    mockPayInvoice.mockResolvedValue({
      status: 0,
      transaction: { payment: { status: { id: 2 } } },
    })
    mockWithPaymentIdempotency.mockImplementation(
      // Mirrors the real wrapper's no-key path: authorize (ENG-573), then execute.
      async ({
        authorize,
        execute,
      }: {
        authorize?: () => Promise<unknown>
        execute: () => Promise<unknown>
      }) => {
        const authorized = await authorize?.()
        if (authorized instanceof Error) return authorized
        return execute()
      },
    )
  })

  it("authorises the cent amount against the routed wallet as a lightning send", async () => {
    await resolveMutation()

    expect(mockAuthorizeSend).toHaveBeenCalledTimes(1)
    expect(mockAuthorizeSend).toHaveBeenCalledWith({
      senderAccount: domainAccount,
      senderWalletId: routedWalletId,
      amount: { currency: "USD", cents: 1234 },
      kind: "lightning",
    })
    expect(mockPayInvoice).toHaveBeenCalledTimes(1)
  })

  it("fails before amount resolution or IBEX when the guard rejects", async () => {
    const rejection = new WithdrawalLimitsExceededError(
      "Cannot transfer more than $125.00 in 24 hours",
    )
    mockAuthorizeSend.mockResolvedValueOnce(rejection)

    const result = await resolveMutation()

    expect(result.status).toBe("failed")
    expect(result.errors[0]).toMatchObject({ message: rejection.message })
    expect(mockUsdWalletAmountFromWalletId).not.toHaveBeenCalled()
    expect(mockPayInvoice).not.toHaveBeenCalled()
  })

  // ENG-573: the guard is the wrapper's `authorize` hook, not a call ahead of
  // it. Running it first made every retry of a timed-out send spend attempt
  // budget and get re-judged against a moved price, so a client past its burst
  // budget got "Too many payment attempts" instead of the cached success of a
  // payment that had already moved money.
  it("hands the guard to the idempotency wrapper instead of running it first", async () => {
    await resolveMutation()

    expect(mockWithPaymentIdempotency).toHaveBeenCalledTimes(1)
    const { authorize } = mockWithPaymentIdempotency.mock.calls[0][0]
    expect(typeof authorize).toBe("function")
  })
})
