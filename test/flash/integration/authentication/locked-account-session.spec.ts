/**
 * What a lock does to an account that is signed in, against the real Kratos and
 * Mongo. On 2026-12-22 a production account was locked with a direct database
 * write while its sessions stayed alive, and it went on to create API keys.
 */
import axios from "axios"

import { updateAccountStatus } from "@app/accounts/update-account-status"
import { createApiKey } from "@app/api-keys"
import { KRATOS_MASTER_USER_PASSWORD, KRATOS_PUBLIC_API } from "@config"
import { InactiveAccountError } from "@domain/errors"
import { AuthenticationError } from "@graphql/error"
import { sessionPublicContext } from "@servers/middlewares/session"
import {
  AuthenticationKratosError,
  AuthWithPhonePasswordlessService,
  listSessions,
  revokeAllSessions,
  validateKratosToken,
} from "@services/kratos"
import { kratosAdmin } from "@services/kratos/private"
import { AccountsRepository, UsersRepository } from "@services/mongoose"
import { ApiKeysRepository } from "@services/mongoose/api-keys"
import { Account as AccountModel } from "@services/mongoose/schema"

import { randomPhone } from "test/galoy/helpers"

const waitForKratos = async (): Promise<void> => {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    const ready = await axios
      .get(`${KRATOS_PUBLIC_API}/health/ready`, { timeout: 2000 })
      .then(() => true)
      .catch(() => false)
    if (ready) return
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw new Error(`Kratos at ${KRATOS_PUBLIC_API} never became ready`)
}

// An identity made through the admin api, which runs no registration hooks, plus
// the user and account rows those hooks would have written.
const signedInAccount = async () => {
  const phone = randomPhone()
  const { data: identity } = await kratosAdmin.createIdentity({
    createIdentityBody: {
      schema_id: "phone_no_password_v0",
      state: "active",
      traits: { phone },
      credentials: { password: { config: { password: KRATOS_MASTER_USER_PASSWORD } } },
    },
  })
  const userId = identity.id as UserId

  const user = await UsersRepository().update({
    id: userId,
    phone,
    deviceTokens: [] as DeviceToken[],
  })
  if (user instanceof Error) throw user
  const created = await AccountsRepository().persistNew(userId)
  if (created instanceof Error) throw created
  const account = await updateAccountStatus({ id: created.id, status: "active" })
  if (account instanceof Error) throw account

  const signIn = async (): Promise<AuthToken> => {
    const login = await AuthWithPhonePasswordlessService().loginToken({ phone })
    if (login instanceof Error) throw login
    return login.authToken
  }
  return { account, userId, tokens: [await signIn(), await signIn()] }
}

const contextFor = async (token: AuthToken) => {
  const session = await validateKratosToken(token)
  if (session instanceof Error) throw session
  return sessionPublicContext({
    tokenPayload: { sub: session.kratosUserId },
    ip: undefined,
  })
}

describe("a locked account that is signed in", () => {
  beforeAll(waitForKratos, 150_000)

  it("is refused even when its sessions outlive the lock", async () => {
    const { account, tokens } = await signedInAccount()
    expect((await contextFor(tokens[0])).domainAccount?.id).toBe(account.id)

    // The lock as an operator writes it by hand: nothing touches Kratos.
    await AccountModel.updateOne(
      { _id: account.id },
      { $push: { statusHistory: { status: "locked", comment: "by hand" } } },
    )
    expect(await validateKratosToken(tokens[0])).not.toBeInstanceOf(Error)

    await expect(contextFor(tokens[0])).rejects.toBeInstanceOf(AuthenticationError)
    expect(
      await createApiKey({ accountId: account.id, name: "after the lock" }),
    ).toBeInstanceOf(InactiveAccountError)
    expect(await ApiKeysRepository().listByAccountId(account.id)).toStrictEqual([])
    expect(await AccountsRepository().listAccessEndedIds([account.id])).toStrictEqual([
      account.id,
    ])
  })

  it("loses every session when it is locked through the api", async () => {
    const { account, userId, tokens } = await signedInAccount()

    const locked = await updateAccountStatus({ id: account.id, status: "locked" })
    expect(locked).not.toBeInstanceOf(Error)

    for (const token of tokens) {
      expect(await validateKratosToken(token)).toBeInstanceOf(AuthenticationKratosError)
    }
    expect(await listSessions(userId)).toStrictEqual([])
    // Locking again finds no session to delete, which is not a fault.
    expect(await revokeAllSessions(userId)).toBe(true)
  })

  it("stays locked when a settings change read before the lock is saved after it", async () => {
    const { account } = await signedInAccount()

    await updateAccountStatus({ id: account.id, status: "locked", comment: "abuse" })
    const saved = await AccountsRepository().update({
      ...account,
      displayCurrency: "EUR" as DisplayCurrency,
    })
    if (saved instanceof Error) throw saved

    expect(saved.displayCurrency).toBe("EUR")
    expect(saved.status).toBe("locked")
    expect(saved.statusHistory.at(-1)).toMatchObject({ comment: "abuse" })
  })

  it("does not affect an account that is not locked", async () => {
    const { account, tokens } = await signedInAccount()

    expect((await contextFor(tokens[1])).domainAccount?.id).toBe(account.id)
    expect(
      await createApiKey({ accountId: account.id, name: "still fine" }),
    ).toMatchObject({ name: "still fine" })
    expect(await AccountsRepository().listAccessEndedIds([account.id])).toStrictEqual([])
  })
})
