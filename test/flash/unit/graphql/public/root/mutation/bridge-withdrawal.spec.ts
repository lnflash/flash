// jest.mock calls are hoisted before imports

jest.mock("@services/bridge", () => ({
  __esModule: true,
  default: {
    requestWithdrawal: jest.fn(),
    initiateWithdrawal: jest.fn(),
    cancelWithdrawalRequest: jest.fn(),
  },
}))

jest.mock("@config", () => ({
  BridgeConfig: { enabled: true, minWithdrawalAmount: 10 },
  getOnChainWalletConfig: jest.fn().mockReturnValue({ dustThreshold: 546 }),
}))

const mockRecordAbuseStrike = jest.fn()
jest.mock("@app/accounts/record-abuse-strike", () => ({
  AbuseStrikeReasons: {
    invalidWithdrawalAmount: "invalid-withdrawal-amount",
    forgedId: "forged-id",
  },
  recordAbuseStrike: (args: unknown) => mockRecordAbuseStrike(args),
}))

jest.mock("@services/logger", () => ({
  baseLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import BridgeService from "@services/bridge"
import BridgeRequestWithdrawalMutation from "@graphql/public/root/mutation/bridge-request-withdrawal"
import BridgeInitiateWithdrawalMutation from "@graphql/public/root/mutation/bridge-initiate-withdrawal"
import BridgeCancelWithdrawalRequestMutation from "@graphql/public/root/mutation/bridge-cancel-withdrawal-request"
import {
  BridgeError,
  BridgeInsufficientFundsError,
  BridgeWithdrawalNotFoundError,
  BridgeWithdrawalAlreadyInitiatedError,
} from "@services/bridge/errors"

// ── Fixtures ──────────────────────────────────────────────────────────────────

const ACCOUNT_ID = "account-001" as AccountId
const EXTERNAL_ACCOUNT_ID = "ext-001"
const AMOUNT = "50"
const WITHDRAWAL_ID = "withdrawal-001"
const TRANSFER_ID = "transfer-001"
const CREATED_AT = new Date("2026-01-01T00:00:00Z")

const ctx = {
  domainAccount: { id: ACCOUNT_ID, level: 2 },
} as unknown as GraphQLPublicContextAuth

const makePendingRow = (overrides: Record<string, unknown> = {}) => ({
  id: WITHDRAWAL_ID,
  accountId: ACCOUNT_ID as string,
  amount: AMOUNT,
  currency: "usdt",
  externalAccountId: EXTERNAL_ACCOUNT_ID,
  status: "pending" as const,
  createdAt: CREATED_AT,
  ...overrides,
})

type BridgeWithdrawalMutationResult = {
  errors: Array<{ code?: string; message?: string }>
  withdrawal?: {
    id?: string
    amount?: string
    externalAccountId?: string
    status?: string
    bridgeTransferId?: string
  }
}

type BridgeWithdrawalMutation = {
  resolve?: (
    source: null,
    args: { input: Record<string, unknown> },
    context: GraphQLPublicContextAuth,
    info: never,
  ) => Promise<unknown> | unknown
}

const resolveBridgeMutation = async (
  mutation: BridgeWithdrawalMutation,
  input: Record<string, unknown>,
): Promise<BridgeWithdrawalMutationResult> => {
  if (!mutation.resolve) throw new Error("Missing resolver")
  return (await mutation.resolve(
    null,
    { input },
    ctx,
    {} as never,
  )) as BridgeWithdrawalMutationResult
}

// ── bridgeRequestWithdrawal ───────────────────────────────────────────────────

describe("bridgeRequestWithdrawal resolver", () => {
  beforeEach(() => jest.clearAllMocks())

  it("creates a pending withdrawal and returns it", async () => {
    const pendingRow = makePendingRow()
    ;(BridgeService.requestWithdrawal as jest.Mock).mockResolvedValue(pendingRow)

    const result = await resolveBridgeMutation(
      BridgeRequestWithdrawalMutation as BridgeWithdrawalMutation,
      { amount: AMOUNT, externalAccountId: EXTERNAL_ACCOUNT_ID },
    )

    expect(BridgeService.requestWithdrawal).toHaveBeenCalledWith(
      ACCOUNT_ID,
      AMOUNT,
      EXTERNAL_ACCOUNT_ID,
    )
    expect(result?.errors).toEqual([])
    expect(result?.withdrawal).toEqual(pendingRow)
    expect(result?.withdrawal?.status).toBe("pending")
    expect(result?.withdrawal?.externalAccountId).toBe(EXTERNAL_ACCOUNT_ID)
  })

  it("returns an existing pending row when the service deduplicates the request", async () => {
    const existingRow = makePendingRow({ id: "existing-withdrawal-001" })
    ;(BridgeService.requestWithdrawal as jest.Mock).mockResolvedValue(existingRow)

    const result = await resolveBridgeMutation(
      BridgeRequestWithdrawalMutation as BridgeWithdrawalMutation,
      { amount: AMOUNT, externalAccountId: EXTERNAL_ACCOUNT_ID },
    )

    expect(result?.errors).toEqual([])
    expect(result?.withdrawal?.id).toBe("existing-withdrawal-001")
    expect(result?.withdrawal?.status).toBe("pending")
  })
})

// ── bridgeInitiateWithdrawal ──────────────────────────────────────────────────

describe("bridgeInitiateWithdrawal resolver", () => {
  beforeEach(() => jest.clearAllMocks())

  it("submits the pending row and returns the withdrawal with bridgeTransferId recorded", async () => {
    const initiatedRow = makePendingRow({
      bridgeTransferId: TRANSFER_ID,
      status: "submitted",
    })
    ;(BridgeService.initiateWithdrawal as jest.Mock).mockResolvedValue(initiatedRow)

    const result = await resolveBridgeMutation(
      BridgeInitiateWithdrawalMutation as BridgeWithdrawalMutation,
      { withdrawalId: WITHDRAWAL_ID },
    )

    expect(BridgeService.initiateWithdrawal).toHaveBeenCalledWith(
      ACCOUNT_ID,
      WITHDRAWAL_ID,
    )
    expect(result?.errors).toEqual([])
    expect(result?.withdrawal?.status).toBe("submitted")
    expect(result?.withdrawal?.bridgeTransferId).toBe(TRANSFER_ID)
  })

  it("maps BridgeWithdrawalNotFoundError to BRIDGE_WITHDRAWAL_NOT_FOUND when ID is missing or wrong-owner", async () => {
    ;(BridgeService.initiateWithdrawal as jest.Mock).mockResolvedValue(
      new BridgeWithdrawalNotFoundError(),
    )

    const result = await resolveBridgeMutation(
      BridgeInitiateWithdrawalMutation as BridgeWithdrawalMutation,
      { withdrawalId: WITHDRAWAL_ID },
    )

    expect(result?.errors).toHaveLength(1)
    expect(result?.errors[0].code).toBe("BRIDGE_WITHDRAWAL_NOT_FOUND")
    expect(result?.withdrawal).toBeUndefined()
  })

  it("maps BridgeWithdrawalAlreadyInitiatedError to BRIDGE_WITHDRAWAL_ALREADY_INITIATED", async () => {
    ;(BridgeService.initiateWithdrawal as jest.Mock).mockResolvedValue(
      new BridgeWithdrawalAlreadyInitiatedError(),
    )

    const result = await resolveBridgeMutation(
      BridgeInitiateWithdrawalMutation as BridgeWithdrawalMutation,
      { withdrawalId: WITHDRAWAL_ID },
    )

    expect(result?.errors).toHaveLength(1)
    expect(result?.errors[0].code).toBe("BRIDGE_WITHDRAWAL_ALREADY_INITIATED")
    expect(result?.withdrawal).toBeUndefined()
  })
})

// ── bridgeCancelWithdrawalRequest ─────────────────────────────────────────────

describe("bridgeCancelWithdrawalRequest resolver", () => {
  beforeEach(() => jest.clearAllMocks())

  it("delegates to cancelWithdrawalRequest and returns the cancelled withdrawal", async () => {
    const cancelledRow = makePendingRow({ status: "cancelled" })
    ;(BridgeService.cancelWithdrawalRequest as jest.Mock).mockResolvedValue(cancelledRow)

    const result = await resolveBridgeMutation(
      BridgeCancelWithdrawalRequestMutation as BridgeWithdrawalMutation,
      { withdrawalId: WITHDRAWAL_ID },
    )

    expect(BridgeService.cancelWithdrawalRequest).toHaveBeenCalledWith(
      ACCOUNT_ID,
      WITHDRAWAL_ID,
    )
    expect(result?.errors).toEqual([])
    expect(result?.withdrawal?.status).toBe("cancelled")
    expect(result?.withdrawal?.id).toBe(WITHDRAWAL_ID)
    expect(result?.withdrawal?.amount).toBe(AMOUNT)
  })

  it("maps BridgeWithdrawalNotFoundError to BRIDGE_WITHDRAWAL_NOT_FOUND when ID is missing or wrong-owner", async () => {
    ;(BridgeService.cancelWithdrawalRequest as jest.Mock).mockResolvedValue(
      new BridgeWithdrawalNotFoundError(),
    )

    const result = await resolveBridgeMutation(
      BridgeCancelWithdrawalRequestMutation as BridgeWithdrawalMutation,
      { withdrawalId: WITHDRAWAL_ID },
    )

    expect(result?.errors).toHaveLength(1)
    expect(result?.errors[0].code).toBe("BRIDGE_WITHDRAWAL_NOT_FOUND")
    expect(result?.withdrawal).toBeUndefined()
  })

  it("maps BridgeWithdrawalAlreadyInitiatedError to BRIDGE_WITHDRAWAL_ALREADY_INITIATED when already submitted", async () => {
    ;(BridgeService.cancelWithdrawalRequest as jest.Mock).mockResolvedValue(
      new BridgeWithdrawalAlreadyInitiatedError(),
    )

    const result = await resolveBridgeMutation(
      BridgeCancelWithdrawalRequestMutation as BridgeWithdrawalMutation,
      { withdrawalId: WITHDRAWAL_ID },
    )

    expect(result?.errors).toHaveLength(1)
    expect(result?.errors[0].code).toBe("BRIDGE_WITHDRAWAL_ALREADY_INITIATED")
    expect(result?.withdrawal).toBeUndefined()
  })
})

// ── abuse strikes ─────────────────────────────────────────────────────────────

const MADE_UP_UUIDS = [
  "00000000-0000-0000-0000-000000000000",
  "00000000-0000-4000-8000-000000000001",
]

describe("bridge withdrawal abuse strikes", () => {
  beforeEach(() => jest.clearAllMocks())

  it.each(["-1", "-0", "0.0000001", "0.", "abc", "Infinity", "NaN", "1e3", "", " 50"])(
    "strikes the amount %p and does not reach the service",
    async (amount) => {
      const result = await resolveBridgeMutation(
        BridgeRequestWithdrawalMutation as BridgeWithdrawalMutation,
        { amount, externalAccountId: EXTERNAL_ACCOUNT_ID },
      )

      expect(result.errors).toHaveLength(1)
      expect(BridgeService.requestWithdrawal).not.toHaveBeenCalled()
      expect(mockRecordAbuseStrike).toHaveBeenCalledTimes(1)
      expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
        accountId: ACCOUNT_ID,
        reason: "invalid-withdrawal-amount",
      })
    },
  )

  it.each(["0", "0.0", "0.00", "0.000000"])(
    "refuses the exact zero %p without a strike",
    async (amount) => {
      const result = await resolveBridgeMutation(
        BridgeRequestWithdrawalMutation as BridgeWithdrawalMutation,
        { amount, externalAccountId: EXTERNAL_ACCOUNT_ID },
      )

      expect(result.errors).toHaveLength(1)
      expect(BridgeService.requestWithdrawal).not.toHaveBeenCalled()
      expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
    },
  )

  it("caps the strike at log-only for an API-key caller", async () => {
    const apiKeyCtx = {
      domainAccount: { id: ACCOUNT_ID, level: 2 },
      sessionId: "apikey:key-1",
    } as unknown as GraphQLPublicContextAuth

    await (BridgeRequestWithdrawalMutation as BridgeWithdrawalMutation).resolve?.(
      null,
      { input: { amount: "-5", externalAccountId: EXTERNAL_ACCOUNT_ID } },
      apiKeyCtx,
      {} as never,
    )

    expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
      accountId: ACCOUNT_ID,
      reason: "invalid-withdrawal-amount",
      maxMode: "log-only",
    })
  })

  it("does not strike an amount below the minimum", async () => {
    const result = await resolveBridgeMutation(
      BridgeRequestWithdrawalMutation as BridgeWithdrawalMutation,
      { amount: "5.00", externalAccountId: EXTERNAL_ACCOUNT_ID },
    )

    expect(result.errors).toHaveLength(1)
    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })

  it("does not strike an amount above the balance", async () => {
    ;(BridgeService.requestWithdrawal as jest.Mock).mockResolvedValue(
      new BridgeInsufficientFundsError("Insufficient USDT balance"),
    )

    const result = await resolveBridgeMutation(
      BridgeRequestWithdrawalMutation as BridgeWithdrawalMutation,
      { amount: "1000000000", externalAccountId: EXTERNAL_ACCOUNT_ID },
    )

    expect(result.errors).toHaveLength(1)
    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })

  it("does not strike a well-formed external account that is not found", async () => {
    ;(BridgeService.requestWithdrawal as jest.Mock).mockResolvedValue(
      new BridgeError("External account not found for this account"),
    )

    await resolveBridgeMutation(
      BridgeRequestWithdrawalMutation as BridgeWithdrawalMutation,
      { amount: AMOUNT, externalAccountId: "3f2b9c1e-8d4a-4b7e-9f10-2a6c5d8e7b41" },
    )

    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })

  it.each(MADE_UP_UUIDS)(
    "strikes the made-up external account id once (%s)",
    async (madeUpId) => {
      ;(BridgeService.requestWithdrawal as jest.Mock).mockResolvedValue(
        new BridgeError("External account not found for this account"),
      )

      await resolveBridgeMutation(
        BridgeRequestWithdrawalMutation as BridgeWithdrawalMutation,
        { amount: AMOUNT, externalAccountId: madeUpId },
      )

      expect(mockRecordAbuseStrike).toHaveBeenCalledTimes(1)
      expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
        accountId: ACCOUNT_ID,
        reason: "forged-id",
      })
    },
  )

  it("strikes once when both the amount and the external account id are forged", async () => {
    await resolveBridgeMutation(
      BridgeRequestWithdrawalMutation as BridgeWithdrawalMutation,
      { amount: "-1", externalAccountId: MADE_UP_UUIDS[0] },
    )

    expect(mockRecordAbuseStrike).toHaveBeenCalledTimes(1)
  })

  it("does not strike a valid withdrawal request", async () => {
    ;(BridgeService.requestWithdrawal as jest.Mock).mockResolvedValue(makePendingRow())

    await resolveBridgeMutation(
      BridgeRequestWithdrawalMutation as BridgeWithdrawalMutation,
      { amount: "50.25", externalAccountId: EXTERNAL_ACCOUNT_ID },
    )

    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })

  it.each(MADE_UP_UUIDS)(
    "strikes the made-up withdrawal id on initiate (%s)",
    async (madeUpId) => {
      ;(BridgeService.initiateWithdrawal as jest.Mock).mockResolvedValue(
        new BridgeWithdrawalNotFoundError(),
      )

      await resolveBridgeMutation(
        BridgeInitiateWithdrawalMutation as BridgeWithdrawalMutation,
        { withdrawalId: madeUpId },
      )

      expect(mockRecordAbuseStrike).toHaveBeenCalledTimes(1)
      expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
        accountId: ACCOUNT_ID,
        reason: "forged-id",
      })
    },
  )

  it("does not strike a withdrawal id that is simply not found", async () => {
    ;(BridgeService.initiateWithdrawal as jest.Mock).mockResolvedValue(
      new BridgeWithdrawalNotFoundError(),
    )

    await resolveBridgeMutation(
      BridgeInitiateWithdrawalMutation as BridgeWithdrawalMutation,
      { withdrawalId: WITHDRAWAL_ID },
    )

    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })
})
