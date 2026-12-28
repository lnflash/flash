const mockFindKeys = jest.fn()
jest.mock("@services/mongoose/api-keys", () => ({
  ApiKeysRepository: () => ({ findByAccountId: mockFindKeys }),
}))
const mockMarkers = jest.fn()
jest.mock("@services/mongoose/internal-transfer-invoices", () => ({
  listInternalTransferInvoices: (...args: unknown[]) => mockMarkers(...args),
}))
const mockFindWallet = jest.fn()
jest.mock("@services/mongoose", () => ({
  WalletsRepository: () => ({ findById: mockFindWallet }),
}))
jest.mock("@config", () => ({ getCallbackServiceConfig: () => ({ secret: "s" }) }))
const mockSendMessage = jest.fn()
jest.mock("@services/svix", () => ({
  CallbackService: () => ({ sendMessage: mockSendMessage }),
}))
const mockLogError = jest.fn()
jest.mock("@services/logger", () => ({
  baseLogger: {
    error: (...args: unknown[]) => mockLogError(...args),
    warn: jest.fn(),
  },
}))

import { notifyReceive } from "@app/callback/notify-receive"
import { AccountLevel, AccountStatus } from "@domain/accounts"
import { CallbackEventType } from "@domain/callback"
import { UnknownRepositoryError } from "@domain/errors"
import { UnknownSvixError } from "@services/svix/errors"

const PAYMENT_HASH = "a".repeat(64)
const account = (overrides: Partial<Account> = {}): Account =>
  ({
    id: "64df1a2b3c4d5e6f78901234",
    uuid: "5f0d9a1e-6c1b-4b0e-9a53-0d6f1f7f0c11",
    level: AccountLevel.One,
    status: AccountStatus.Active,
    ...overrides,
  }) as Account

const notify = (acct: Account, txid: string | undefined = "tx-1") =>
  notifyReceive({
    account: acct,
    txid,
    paymentHash: PAYMENT_HASH,
  })

describe("notifyReceive", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFindKeys.mockResolvedValue([{ status: "active", expiresAt: null }])
    mockMarkers.mockResolvedValue([])
    mockSendMessage.mockResolvedValue({ id: "msg_1" })
  })

  it.each([
    ["personal", AccountLevel.One],
    ["pro", AccountLevel.Two],
    ["business", AccountLevel.Three],
  ])("sends the event for a %s account", async (_name, level) => {
    const acct = account({ level })
    await notify(acct)

    expect(mockSendMessage).toHaveBeenCalledTimes(1)
    expect(mockSendMessage).toHaveBeenCalledWith({
      accountUuid: acct.uuid,
      eventType: "receive.lightning",
      payload: { txid: "tx-1", paymentHash: PAYMENT_HASH },
      eventId: `receive.${PAYMENT_HASH}`,
    })
  })

  it("leaves txid out when there is none to look up", async () => {
    await notifyReceive({
      account: account(),
      txid: undefined,
      paymentHash: PAYMENT_HASH,
      isSplitReceive: true,
    })
    expect(mockSendMessage.mock.calls[0][0].payload).toEqual({
      paymentHash: PAYMENT_HASH,
      split: "true",
    })
  })

  describe("who paid", () => {
    const OTHER = "64df1a2b3c4d5e6f78905678"
    const sent = () => mockSendMessage.mock.calls[0][0]

    it("reports another Flash account's payment as intraledger, under the same event id", async () => {
      mockMarkers.mockResolvedValue([{ origin: "ln-send", senderWalletId: "w-other" }])
      mockFindWallet.mockResolvedValue({ accountId: OTHER })
      await notify(account())
      expect(sent()).toEqual(
        expect.objectContaining({
          eventType: "receive.intraledger",
          payload: { txid: "tx-1", paymentHash: PAYMENT_HASH },
          eventId: `receive.${PAYMENT_HASH}`,
        }),
      )
    })

    it("marks a payment split's payout", async () => {
      mockMarkers.mockResolvedValue([{ origin: "split" }])
      await notify(account())
      expect(sent().eventType).toBe("receive.intraledger")
      expect(sent().payload.split).toBe("true")
    })

    it("still reports a payment whose payer can't be looked up", async () => {
      mockMarkers.mockResolvedValue([{ origin: "intraledger", senderWalletId: "gone" }])
      mockFindWallet.mockResolvedValue(new UnknownRepositoryError("down"))
      await notify(account())
      expect(sent().eventType).toBe("receive.intraledger")
    })

    it("reports a receive as Lightning when the markers can't be read", async () => {
      mockMarkers.mockResolvedValue(new UnknownRepositoryError("down"))
      await notify(account())
      expect(sent().eventType).toBe("receive.lightning")
    })

    it("says nothing about a cash wallet migration", async () => {
      mockMarkers.mockResolvedValue([{ origin: "cutover", senderWalletId: "w-old" }])
      await notify(account())
      expect(mockSendMessage).not.toHaveBeenCalled()
    })

    it("says nothing about a move between the account's own wallets", async () => {
      mockMarkers.mockResolvedValue([
        { origin: "intraledger", senderWalletId: "w-usd" },
        { origin: "ln-send", senderWalletId: "w-usd" },
      ])
      mockFindWallet.mockResolvedValue({ accountId: account().id })
      await notify(account())
      expect(mockSendMessage).not.toHaveBeenCalled()
    })

    it("takes a known type as given", async () => {
      await notifyReceive({
        account: account(),
        eventType: CallbackEventType.ReceiveIntraledger,
        txid: "tx-1",
        paymentHash: PAYMENT_HASH,
      })
      expect(mockMarkers).not.toHaveBeenCalled()
      expect(sent().eventType).toBe("receive.intraledger")
    })
  })

  it.each([
    ["a trial account", { level: AccountLevel.Zero }],
    ["an account without a level", { level: undefined }],
    ["a locked account", { status: AccountStatus.Locked }],
  ])("sends nothing for %s", async (_name, overrides) => {
    await notify(account(overrides as Partial<Account>))
    expect(mockFindKeys).not.toHaveBeenCalled()
    expect(mockSendMessage).not.toHaveBeenCalled()
  })

  it.each([
    ["no API key", []],
    ["only an expired one", [{ status: "active", expiresAt: new Date(0) }]],
  ])("sends nothing about an account that holds %s", async (_name, keys) => {
    mockFindKeys.mockResolvedValue(keys)
    await notify(account())
    expect(mockSendMessage).not.toHaveBeenCalled()
    expect(mockLogError).not.toHaveBeenCalled()
  })

  it("logs and resolves when the keys can't be read", async () => {
    mockFindKeys.mockResolvedValue(new UnknownRepositoryError("down"))
    await expect(notify(account())).resolves.toBeUndefined()
    expect(mockSendMessage).not.toHaveBeenCalled()
    expect(mockLogError).toHaveBeenCalledTimes(1)
  })

  it("logs and resolves when the callback service fails or throws", async () => {
    mockSendMessage.mockResolvedValueOnce(new UnknownSvixError("401"))
    await expect(notify(account())).resolves.toBeUndefined()
    mockSendMessage.mockRejectedValueOnce(new Error("boom"))
    await expect(notify(account())).resolves.toBeUndefined()
    expect(mockLogError).toHaveBeenCalledTimes(2)
  })
})
