/**
 * The wait for a repeated Bridge check is one date on the account, set and
 * cleared by filter-shaped writes. The unit specs mock the repository, so these
 * run the filters against the real collection.
 */
import crypto from "crypto"

import { AccountsRepository } from "@services/mongoose"
import { Account as AccountModel } from "@services/mongoose/schema"

const RETRIED_AT = new Date("2026-01-05T10:00:00.123Z")

const repo = AccountsRepository()

const rejectedAccount = async (): Promise<AccountId> => {
  const doc = await AccountModel.create({
    kratosUserId: crypto.randomUUID(),
    bridgeCustomerId: crypto.randomUUID(),
    bridgeKycStatus: "rejected",
  })
  return doc._id.toString() as AccountId
}

const startAgain = (accountId: AccountId, bridgeKycRetriedAt = RETRIED_AT) =>
  repo.updateBridgeFields(accountId, { bridgeKycRetriedAt })

const waitingFor = async (accountId: AccountId) => {
  const retries = await repo.listBridgeKycRetries()
  if (retries instanceof Error) throw retries
  return retries.find((retry) => retry.accountId === accountId)
}

describe("the wait for a repeated Bridge check", () => {
  it("lists only accounts that started again", async () => {
    const [idle, retrying] = [await rejectedAccount(), await rejectedAccount()]
    await startAgain(retrying)

    expect(await waitingFor(idle)).toBeUndefined()
    expect(await waitingFor(retrying)).toEqual({
      accountId: retrying,
      bridgeCustomerId: expect.any(String),
      retriedAt: RETRIED_AT,
    })
  })

  it("is settled by one caller only", async () => {
    const accountId = await rejectedAccount()
    await startAgain(accountId)
    const retry = (await waitingFor(accountId)) as BridgeKycRetry

    expect(await repo.settleBridgeKycRetry(retry)).toBe(true)
    expect(await repo.settleBridgeKycRetry(retry)).toBe(false)
    expect(await waitingFor(accountId)).toBeUndefined()
  })

  it("is not settled for an earlier start", async () => {
    const accountId = await rejectedAccount()
    await startAgain(accountId)
    const earlier = (await waitingFor(accountId)) as BridgeKycRetry
    const later = new Date(RETRIED_AT.getTime() + 60_000)
    await startAgain(accountId, later)

    expect(await repo.settleBridgeKycRetry(earlier)).toBe(false)
    expect(await waitingFor(accountId)).toMatchObject({ retriedAt: later })
  })

  it("ends when the status changes, not when the old status is repeated", async () => {
    const accountId = await rejectedAccount()
    await startAgain(accountId)

    expect(await repo.transitionBridgeKycStatus(accountId, "rejected")).toEqual({
      changed: false,
    })
    expect(await waitingFor(accountId)).toBeDefined()

    expect(await repo.transitionBridgeKycStatus(accountId, "approved")).toEqual({
      changed: true,
      previousStatus: "rejected",
    })
    expect(await waitingFor(accountId)).toBeUndefined()
  })
})
