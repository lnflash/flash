import { createHash } from "crypto"

import { createApiKey } from "@app/api-keys"
import {
  AccountTooNewForApiKeyScopeError,
  InvalidApiKeyNameError,
  InvalidApiKeyRateLimitError,
  InvalidApiKeyScopeError,
  MaxApiKeysPerAccountError,
  toApiKeyId,
  toApiKeyKeyId,
} from "@domain/api-keys"
import { InactiveAccountError, UnknownRepositoryError } from "@domain/errors"
import { AccountsRepository } from "@services/mongoose"
import { ApiKeysRepository } from "@services/mongoose/api-keys"

jest.mock("@config", () => ({
  getApiKeyConfig: jest.fn(() => ({
    maxKeysPerAccount: 3,
    minAccountAgeDaysForMoneyScopes: 7,
  })),
}))

jest.mock("@services/tracing", () => ({
  addAttributesToCurrentSpan: jest.fn(),
}))

jest.mock("@services/mongoose/api-keys", () => ({
  ApiKeysRepository: jest.fn(),
}))

// verify-api-key (re-exported by @app/api-keys) pulls in the real mongoose
// schema tree via @services/mongoose — keep it out of this unit
jest.mock("@services/mongoose", () => ({
  AccountsRepository: jest.fn(),
}))

const mockedApiKeysRepository = ApiKeysRepository as jest.MockedFunction<
  typeof ApiKeysRepository
>

const accountId = "account-id" as AccountId

const DAY = 24 * 60 * 60 * 1000
const accountAged = (ms: number) => ({
  id: accountId,
  status: "active",
  createdAt: new Date(Date.now() - ms),
})

const findById = jest.fn()

describe("createApiKey", () => {
  let create: jest.Mock
  let findByAccountId: jest.Mock
  let revoke: jest.Mock

  beforeEach(() => {
    findById.mockResolvedValue(accountAged(30 * DAY))
    ;(AccountsRepository as jest.Mock).mockReturnValue({ findById })
    create = jest.fn().mockImplementation(async (newKey: NewApiKey) => ({
      id: toApiKeyId("record-id"),
      keyId: newKey.keyId,
      accountId: newKey.accountId,
      name: newKey.name,
      hashedKey: newKey.hashedKey,
      scopes: newKey.scopes,
      status: "active" as ApiKeyStatus,
      ipConstraints: newKey.ipConstraints ?? [],
      metadata: newKey.metadata ?? {},
      rateLimitPerMinute: newKey.rateLimitPerMinute ?? null,
      lastUsedAt: null,
      createdAt: new Date(),
      expiresAt: newKey.expiresAt,
    }))
    revoke = jest.fn()
    findByAccountId = jest.fn().mockResolvedValue([])
    mockedApiKeysRepository.mockReturnValue({
      create,
      findByAccountId,
      findByKeyId: jest.fn(),
      listByAccountId: jest.fn(),
      findActiveByIdForAccount: jest.fn(),
      updateLastUsedAt: jest.fn(),
      revoke,
      revokeAll: jest.fn(),
    })
  })

  it("returns the raw key once and persists only its hash", async () => {
    const result = await createApiKey({ accountId, name: "BTCPay Server" })
    if (result instanceof Error) throw result

    expect(result.apiKey).toMatch(/^fk_[0-9a-f]{8}_[A-Za-z0-9_-]{64}$/)
    expect(result.warning).toContain("won't be shown again")

    const secret = result.apiKey.split("_").slice(2).join("_")
    const persisted = create.mock.calls[0][0]
    expect(persisted.hashedKey).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(persisted)).not.toContain(secret)
    expect(persisted.hashedKey).toBe(createHash("sha256").update(secret).digest("hex"))
  })

  describe("on an account younger than 7 days", () => {
    beforeEach(() => findById.mockResolvedValue(accountAged(7 * DAY - 60_000)))

    it.each([
      [["write:wallet"]],
      [["write:transactions"]],
      [["admin"]],
      [["read:wallet", "write:wallet"]],
    ] as [ApiKeyScope[]][])("refuses the scopes %p", async (scopes) => {
      const result = await createApiKey({ accountId, name: "too soon", scopes })

      expect(result).toBeInstanceOf(AccountTooNewForApiKeyScopeError)
      expect(create).not.toHaveBeenCalled()
    })

    it("allows read scopes and write:user", async () => {
      const scopes: ApiKeyScope[] = [
        "read:wallet",
        "read:transactions",
        "read:user",
        "write:user",
      ]
      const result = await createApiKey({ accountId, name: "read only", scopes })
      if (result instanceof Error) throw result

      expect(result.scopes).toEqual(scopes)
    })

    it("names the scopes and the date in the error", async () => {
      const createdAt = new Date()
      findById.mockResolvedValue({ id: accountId, status: "active", createdAt })

      const result = await createApiKey({
        accountId,
        name: "too soon",
        scopes: ["read:user", "admin"],
      })

      const from = new Date(createdAt.getTime() + 7 * DAY).toISOString()
      expect((result as Error).message).toContain("scopes: admin.")
      expect((result as Error).message).toContain(from)
    })
  })

  it("allows money scopes once the account is 7 days old", async () => {
    findById.mockResolvedValue(accountAged(7 * DAY))

    const result = await createApiKey({ accountId, name: "aged", scopes: ["admin"] })
    if (result instanceof Error) throw result

    expect(result.scopes).toEqual(["admin"])
  })

  it("allows money scopes when the creation date is unknown", async () => {
    findById.mockResolvedValue({
      id: accountId,
      status: "active",
      createdAt: new Date(NaN),
    })

    const result = await createApiKey({ accountId, name: "old", scopes: ["admin"] })
    if (result instanceof Error) throw result

    expect(result.scopes).toEqual(["admin"])
  })

  it("defaults to the read:user scope", async () => {
    const result = await createApiKey({ accountId, name: "defaults" })
    if (result instanceof Error) throw result

    expect(result.scopes).toEqual(["read:user"])
  })

  it("computes expiresAt from expiresIn seconds", async () => {
    const before = Date.now()
    const result = await createApiKey({ accountId, name: "expiring", expiresIn: 3600 })
    if (result instanceof Error) throw result

    expect(result.expiresAt).not.toBeNull()
    const delta = (result.expiresAt as Date).getTime() - before
    expect(delta).toBeGreaterThanOrEqual(3600 * 1000 - 1000)
    expect(delta).toBeLessThanOrEqual(3600 * 1000 + 5000)
  })

  it("persists a validated rateLimitPerMinute and returns it", async () => {
    const result = await createApiKey({
      accountId,
      name: "limited",
      rateLimitPerMinute: 600,
    })
    if (result instanceof Error) throw result

    expect(result.rateLimitPerMinute).toBe(600)
    expect(create.mock.calls[0][0].rateLimitPerMinute).toBe(600)
  })

  it("defaults rateLimitPerMinute to null (platform default applies)", async () => {
    const result = await createApiKey({ accountId, name: "unlimited" })
    if (result instanceof Error) throw result

    expect(result.rateLimitPerMinute).toBeNull()
    expect(create.mock.calls[0][0].rateLimitPerMinute).toBeNull()
  })

  it.each([0, 10001, 1.5])(
    "rejects out-of-range or non-integer rate limit %p without touching the repository",
    async (rateLimitPerMinute) => {
      const result = await createApiKey({
        accountId,
        name: "bad limit",
        rateLimitPerMinute,
      })

      expect(result).toBeInstanceOf(InvalidApiKeyRateLimitError)
      expect(create).not.toHaveBeenCalled()
    },
  )

  it("accepts the rate limit bounds 1 and 10000", async () => {
    const low = await createApiKey({
      accountId,
      name: "low bound",
      rateLimitPerMinute: 1,
    })
    if (low instanceof Error) throw low
    expect(low.rateLimitPerMinute).toBe(1)

    const high = await createApiKey({
      accountId,
      name: "high bound",
      rateLimitPerMinute: 10000,
    })
    if (high instanceof Error) throw high
    expect(high.rateLimitPerMinute).toBe(10000)
  })

  it("rejects invalid names without touching the repository", async () => {
    const result = await createApiKey({ accountId, name: "x" })

    expect(result).toBeInstanceOf(InvalidApiKeyNameError)
    expect(create).not.toHaveBeenCalled()
  })

  it("rejects invalid scopes", async () => {
    const result = await createApiKey({
      accountId,
      name: "bad scopes",
      scopes: ["everything" as ApiKeyScope],
    })

    expect(result).toBeInstanceOf(InvalidApiKeyScopeError)
    expect(create).not.toHaveBeenCalled()
  })

  it.each(["locked", "closed", "pending", "new"])(
    "refuses a key for a %s account",
    async (status) => {
      findById.mockResolvedValue({ id: accountId, status })

      const result = await createApiKey({ accountId, name: "after the lock" })

      expect(result).toBeInstanceOf(InactiveAccountError)
      expect(create).not.toHaveBeenCalled()
    },
  )

  it("revokes the key when the account was locked while it was written", async () => {
    findById
      .mockResolvedValueOnce({ id: accountId, status: "active" })
      .mockResolvedValueOnce({ id: accountId, status: "locked" })

    const result = await createApiKey({ accountId, name: "raced the lock" })

    expect(result).toBeInstanceOf(InactiveAccountError)
    expect(revoke).toHaveBeenCalledWith({ id: toApiKeyId("record-id"), accountId })
  })

  it("refuses a key when the account cannot be read", async () => {
    findById.mockResolvedValue(new UnknownRepositoryError("mongo down"))

    const result = await createApiKey({ accountId, name: "status unknown" })

    expect(result).toBeInstanceOf(UnknownRepositoryError)
    expect(create).not.toHaveBeenCalled()
  })

  it("enforces the per-account key limit", async () => {
    const existing = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: toApiKeyId(`id-${i}`),
        keyId: toApiKeyKeyId(`0000000${i}`),
        accountId,
        name: `key-${i}` as ApiKeyName,
        hashedKey: "hash" as ApiKeySecretHash,
        scopes: ["read:user"] as ApiKeyScope[],
        status: "active" as ApiKeyStatus,
        ipConstraints: [],
        metadata: {},
        rateLimitPerMinute: null,
        lastUsedAt: null,
        createdAt: new Date(),
        expiresAt: null,
      }))
    findByAccountId.mockResolvedValue(existing(3))

    const result = await createApiKey({ accountId, name: "one too many" })

    expect(result).toBeInstanceOf(MaxApiKeysPerAccountError)
    expect(create).not.toHaveBeenCalled()
  })

  it("propagates repository errors from the limit check", async () => {
    findByAccountId.mockResolvedValue(new UnknownRepositoryError("boom"))

    const result = await createApiKey({ accountId, name: "repo down" })

    expect(result).toBeInstanceOf(UnknownRepositoryError)
    expect(create).not.toHaveBeenCalled()
  })
})
