/**
 * The wait for a repeated Bridge check is one small object on the account, moved
 * and cleared by filter-shaped writes. The unit specs mock the repository, so
 * these run the filters against the real collection.
 */
import crypto from "crypto"

import { AccountsRepository } from "@services/mongoose"
import { Account as AccountModel } from "@services/mongoose/schema"

const RETRY: BridgeKycRetry = {
  startedAt: new Date("2026-01-05T10:00:00.123Z"),
  seenAt: new Date("2026-01-05T10:01:00.123Z"),
}
const LATER = new Date("2026-01-05T10:15:37.456Z")

const repo = AccountsRepository()

const rejectedAccount = async (): Promise<AccountId> => {
  const doc = await AccountModel.create({
    kratosUserId: crypto.randomUUID(),
    bridgeCustomerId: crypto.randomUUID(),
    bridgeKycStatus: "rejected",
  })
  return doc._id.toString() as AccountId
}

const retryingAccount = async (): Promise<AccountId> => {
  const accountId = await rejectedAccount()
  await repo.updateBridgeFields(accountId, { bridgeKycRetry: RETRY })
  return accountId
}

const waitOf = async (accountId: AccountId) => {
  const retries = await repo.listBridgeKycRetries()
  if (retries instanceof Error) throw retries
  return retries.find((retry) => retry.accountId === accountId)
}

describe("the wait for a repeated Bridge check", () => {
  it("lists only accounts that started again", async () => {
    const [idle, retrying] = [await rejectedAccount(), await retryingAccount()]

    expect(await waitOf(idle)).toBeUndefined()
    expect(await waitOf(retrying)).toEqual({
      accountId: retrying,
      status: "active",
      bridgeCustomerId: expect.any(String),
      retry: RETRY,
    })
  })

  it("comes with the latest account status", async () => {
    const accountId = await retryingAccount()
    await AccountModel.updateOne(
      { _id: accountId },
      { $push: { statusHistory: { status: "locked", timestamp: new Date() } } },
    )

    expect(await waitOf(accountId)).toMatchObject({ status: "locked" })
  })

  it("is on the account too, for the next start", async () => {
    expect(await repo.findById(await retryingAccount())).toMatchObject({
      bridgeKycRetry: RETRY,
    })
    expect(await repo.findById(await rejectedAccount())).toMatchObject({
      bridgeKycRetry: undefined,
    })
  })

  it("is advanced by one caller only, and keeps its start", async () => {
    const accountId = await retryingAccount()

    expect(await repo.advanceBridgeKycRetry(accountId, RETRY.seenAt, LATER)).toBe(true)
    expect(await repo.advanceBridgeKycRetry(accountId, RETRY.seenAt, LATER)).toBe(false)
    expect(await waitOf(accountId)).toMatchObject({
      retry: { startedAt: RETRY.startedAt, seenAt: LATER },
    })
  })

  it("is not ended by a caller that read an earlier state", async () => {
    const accountId = await retryingAccount()
    await repo.advanceBridgeKycRetry(accountId, RETRY.seenAt, LATER)

    expect(await repo.endBridgeKycRetry(accountId, RETRY.seenAt)).toBe(false)
    expect(await waitOf(accountId)).toBeDefined()

    expect(await repo.endBridgeKycRetry(accountId, LATER)).toBe(true)
    expect(await waitOf(accountId)).toBeUndefined()
  })

  it("ends when the status changes, not when the old status is repeated", async () => {
    const accountId = await retryingAccount()

    expect(await repo.transitionBridgeKycStatus(accountId, "rejected")).toEqual({
      changed: false,
    })
    expect(await waitOf(accountId)).toBeDefined()

    expect(await repo.transitionBridgeKycStatus(accountId, "approved")).toEqual({
      changed: true,
      previousStatus: "rejected",
    })
    expect(await waitOf(accountId)).toBeUndefined()
  })
})
