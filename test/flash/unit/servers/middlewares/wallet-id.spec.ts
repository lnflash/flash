// Abuse auto-lock: the wallet-id middleware strikes a money-moving mutation
// that names another account's wallet, or a walletId the WalletId scalar
// refused (malformed or all-zero). It never strikes a well-formed walletId
// that matches no wallet, a non-money mutation, or a query.

const mockHasPermissions = jest.fn()
jest.mock("@app", () => ({
  Accounts: {
    hasPermissions: (...args: unknown[]) => mockHasPermissions(...args),
  },
}))

jest.mock("@graphql/public", () => ({
  queryFields: { authed: { atWalletLevel: { wallet: {} } } },
  mutationFields: {
    authed: {
      atWalletLevel: {
        intraLedgerPaymentSend: {},
        intraLedgerUsdPaymentSend: {},
        lnInvoicePaymentSend: {},
        lnNoAmountInvoicePaymentSend: {},
        lnNoAmountUsdInvoicePaymentSend: {},
        lnurlPaymentSend: {},
        onChainPaymentSend: {},
        onChainUsdPaymentSend: {},
        onChainUsdPaymentSendAsBtcDenominated: {},
        onChainPaymentSendAll: {},
        requestCashout: {},
        initiateCashout: {},
        lnInvoiceCreate: {},
        onChainAddressCreate: {},
      },
    },
  },
}))

const mockRecordAbuseStrike = jest.fn()
jest.mock("@app/accounts/record-abuse-strike", () => ({
  AbuseStrikeReasons: {
    foreignWalletSend: "foreign-wallet-send",
    forgedId: "forged-id",
  },
  recordAbuseStrike: (args: unknown) => mockRecordAbuseStrike(args),
}))

import { GraphQLResolveInfo } from "graphql"

import { CouldNotFindWalletFromIdError } from "@domain/errors"
import { InputValidationError } from "@graphql/error"
import {
  MoneyMovingWalletMutations,
  walletIdMiddleware,
} from "@servers/middlewares/wallet-id"

const accountId = "64df1a2b3c4d5e6f78901234" as AccountId
const walletId = "11111111-1111-4111-8111-111111111111"
const context = {
  domainAccount: { id: accountId },
} as unknown as GraphQLPublicContextAuth

const infoFor = (parent: "Mutation" | "Query", fieldName: string) =>
  ({ parentType: { name: parent }, fieldName }) as unknown as GraphQLResolveInfo

const resolve = jest.fn().mockResolvedValue({ errors: [], status: "SUCCESS" })

const callMutation = (fieldName: string, walletIdArg: unknown, ctx = context) =>
  walletIdMiddleware.Mutation[fieldName](
    resolve,
    null,
    { input: { walletId: walletIdArg } },
    ctx,
    infoFor("Mutation", fieldName),
  )

const malformed = () =>
  new InputValidationError({ message: "Invalid value for WalletId" })

describe("walletIdMiddleware abuse strikes", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockHasPermissions.mockResolvedValue(true)
  })

  it.each([...MoneyMovingWalletMutations])(
    "%s: strikes another account's wallet once and refuses it",
    async (field) => {
      mockHasPermissions.mockResolvedValue(false)

      const result = (await callMutation(field, walletId)) as { errors: unknown[] }

      expect(result.errors).toHaveLength(1)
      expect(resolve).not.toHaveBeenCalled()
      expect(mockRecordAbuseStrike).toHaveBeenCalledTimes(1)
      expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
        accountId,
        reason: "foreign-wallet-send",
      })
    },
  )

  it.each([...MoneyMovingWalletMutations])(
    "%s: strikes a walletId the scalar refused",
    async (field) => {
      const result = (await callMutation(field, malformed())) as { errors: unknown[] }

      expect(result.errors).toHaveLength(1)
      expect(mockHasPermissions).not.toHaveBeenCalled()
      expect(mockRecordAbuseStrike).toHaveBeenCalledTimes(1)
      expect(mockRecordAbuseStrike).toHaveBeenCalledWith({
        accountId,
        reason: "forged-id",
      })
    },
  )

  it("caps a malformed id at log-only for an API key, but not another account's wallet", async () => {
    mockHasPermissions.mockResolvedValue(false)
    const apiKeyContext = {
      domainAccount: { id: accountId },
      sessionId: "apikey:key-1",
    } as unknown as GraphQLPublicContextAuth

    await callMutation("intraLedgerPaymentSend", walletId, apiKeyContext)
    await callMutation("lnInvoicePaymentSend", malformed(), apiKeyContext)

    expect(mockRecordAbuseStrike).toHaveBeenNthCalledWith(1, {
      accountId,
      reason: "foreign-wallet-send",
      maxMode: undefined,
    })
    expect(mockRecordAbuseStrike).toHaveBeenNthCalledWith(2, {
      accountId,
      reason: "forged-id",
      maxMode: "log-only",
    })
  })

  it("does not cap the strike for an app session", async () => {
    mockHasPermissions.mockResolvedValue(false)
    const appContext = {
      domainAccount: { id: accountId },
      sessionId: "kratos-session-1",
    } as unknown as GraphQLPublicContextAuth

    await callMutation("intraLedgerPaymentSend", walletId, appContext)

    expect(mockRecordAbuseStrike).toHaveBeenCalledTimes(1)
    expect(mockRecordAbuseStrike.mock.calls[0][0].maxMode).toBeUndefined()
  })

  it("does not strike a well-formed walletId that matches no wallet", async () => {
    mockHasPermissions.mockResolvedValue(new CouldNotFindWalletFromIdError())

    const result = (await callMutation("onChainPaymentSend", walletId)) as {
      errors: unknown[]
    }

    expect(result.errors).toHaveLength(1)
    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()

    // The refusal must not say whether the id belongs to somebody.
    mockHasPermissions.mockResolvedValue(false)
    expect(await callMutation("onChainPaymentSend", walletId)).toEqual(result)
  })

  it("does not strike the caller's own wallet and lets the send through", async () => {
    await callMutation("lnInvoicePaymentSend", walletId)

    expect(resolve).toHaveBeenCalledTimes(1)
    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })

  it.each(["lnInvoiceCreate", "onChainAddressCreate"])(
    "does not strike %s, which moves no money out",
    async (field) => {
      mockHasPermissions.mockResolvedValue(false)
      await callMutation(field, walletId)
      await callMutation(field, malformed())

      expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
    },
  )

  it("does not strike a query that names another account's wallet", async () => {
    mockHasPermissions.mockResolvedValue(false)

    await expect(
      walletIdMiddleware.Query.wallet(
        resolve,
        null,
        { walletId },
        context,
        infoFor("Query", "wallet"),
      ),
    ).rejects.toBeDefined()
    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })

  it("does not strike without an account", async () => {
    await callMutation("onChainPaymentSend", malformed(), {} as GraphQLPublicContextAuth)

    expect(mockRecordAbuseStrike).not.toHaveBeenCalled()
  })
})
