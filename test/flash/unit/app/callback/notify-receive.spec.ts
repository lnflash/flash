const mockFindKeys = jest.fn()
jest.mock("@services/mongoose/api-keys", () => ({
  ApiKeysRepository: () => ({ findByAccountId: mockFindKeys }),
}))
jest.mock("@config", () => ({ getCallbackServiceConfig: () => ({ secret: "s" }) }))
const mockSendMessage = jest.fn()
jest.mock("@services/svix", () => ({
  CallbackService: () => ({ sendMessage: mockSendMessage }),
}))
const mockLogError = jest.fn()
jest.mock("@services/logger", () => ({
  baseLogger: { error: (...args: unknown[]) => mockLogError(...args) },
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
    eventType: CallbackEventType.ReceiveLightning,
    txid,
    paymentHash: PAYMENT_HASH,
  })

describe("notifyReceive", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockFindKeys.mockResolvedValue([{ keyId: "8e8b4f60" }])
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
      eventId: `receive.lightning.${PAYMENT_HASH}`,
    })
  })

  it("leaves txid out when there is none to look up", async () => {
    await notifyReceive({
      account: account(),
      eventType: CallbackEventType.ReceiveLightning,
      txid: undefined,
      paymentHash: PAYMENT_HASH,
    })
    expect(mockSendMessage.mock.calls[0][0].payload).toEqual({
      paymentHash: PAYMENT_HASH,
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

  it("sends nothing about an account that holds no API key", async () => {
    mockFindKeys.mockResolvedValue([])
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
