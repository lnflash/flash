import { OnboardingEarn } from "@config"

import { ACCESS_ENDED_STATUSES, AccountStatus } from "@domain/accounts"
import {
  CouldNotFindAccountError,
  CouldNotFindAccountFromIdError,
  CouldNotFindAccountFromKratosIdError,
  CouldNotFindAccountFromNpubError,
  CouldNotFindAccountFromUsernameError,
  CouldNotFindAccountFromUuidError,
  NoCashoutHoldToReleaseError,
  NoNpubToReleaseError,
  RepositoryError,
} from "@domain/errors"
import { UsdDisplayCurrency } from "@domain/fiat"
import { AccountAlreadyHasNpubError } from "@domain/nostr"

import { baseLogger } from "@services/logger"
import { Account } from "@services/mongoose/schema"

export { Account }

import { fromObjectId, parseRepositoryError, toObjectId } from "./utils"

export const AccountsRepository = (): IAccountsRepository => {
  const listUnlockedAccounts = async function* ():
    | AsyncGenerator<Account>
    | RepositoryError {
    let accounts
    try {
      accounts = Account.find({
        $expr: { $eq: [{ $last: "$statusHistory.status" }, AccountStatus.Active] },
      })
    } catch (err) {
      return parseRepositoryError(err)
    }

    for await (const account of accounts) {
      yield translateToAccount(account)
    }
  }

  // Which of these accounts are locked or closed. One query for many ids: the
  // websocket server asks about every connected account at once.
  const listAccessEndedIds = async (
    accountIds: AccountId[],
  ): Promise<AccountId[] | RepositoryError> => {
    try {
      const results = await Account.find(
        {
          _id: { $in: accountIds.map((id) => toObjectId<AccountId>(id)) },
          $expr: {
            $in: [{ $last: "$statusHistory.status" }, [...ACCESS_ENDED_STATUSES]],
          },
        },
        { _id: 1 },
      )
      return results.map((result) => fromObjectId<AccountId>(result._id))
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  const listByIds = async (
    accountIds: AccountId[],
  ): Promise<Account[] | RepositoryError> => {
    try {
      const results = await Account.find({
        _id: { $in: accountIds.map((id) => toObjectId<AccountId>(id)) },
      })
      return results.map(translateToAccount)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  // Locked now, with a lock entry since then whose comment starts like this.
  const listLockedSince = async ({
    since,
    commentPrefix,
  }: {
    since: Date
    commentPrefix: string
  }): Promise<Account[] | RepositoryError> => {
    try {
      const results = await Account.find({
        statusHistory: {
          $elemMatch: {
            status: AccountStatus.Locked,
            updatedAt: { $gte: since },
            comment: { $regex: `^${commentPrefix}` },
          },
        },
        $expr: { $eq: [{ $last: "$statusHistory.status" }, AccountStatus.Locked] },
      })
      return results.map(translateToAccount)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  const findById = async (accountId: AccountId): Promise<Account | RepositoryError> => {
    try {
      const result = await Account.findOne({
        _id: toObjectId<AccountId>(accountId),
      })
      if (!result) return new CouldNotFindAccountError()
      return translateToAccount(result)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  const findByUuid = async (
    accountUuid: AccountUuid,
  ): Promise<Account | RepositoryError> => {
    try {
      const result = await Account.findOne({
        id: accountUuid,
      })
      if (!result) return new CouldNotFindAccountFromUuidError(accountUuid)
      return translateToAccount(result)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  const findByUsername = async (
    username: Username,
  ): Promise<Account | RepositoryError> => {
    try {
      const result = await Account.findOne({ username: { $eq: username } }).collation({
        locale: "en",
        strength: 2,
      })
      if (!result) {
        return new CouldNotFindAccountFromUsernameError(username)
      }
      return translateToAccount(result)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  // No `.collation(...)` here on purpose. bech32 npubs are a lowercase-only
  // charset and both scalar coercion paths lowercase, so case-insensitivity
  // buys nothing — and a non-simple collation would stop the query from using
  // the unique `{ npub: 1 }` index, leaving every support-desk lookup a
  // collection scan.
  //
  // The redundant-looking `$type: "string"` is what actually gets the index
  // used. The index is partial on `{ npub: { $type: "string" } }`, and mongo
  // only picks a partial index when the query provably matches a subset of the
  // partial filter. It cannot derive that from an equality against a string
  // literal — `$type` is not one of the predicates its implication check
  // understands — so `{ npub: { $eq: npub } }` alone plans as a COLLSCAN
  // (verified on 6.0 in test/flash/integration/accounts/npub.spec.ts).
  // Restating the type predicate makes it an IXSCAN. It cannot change the
  // result set: `npub` is always a string here, so any document that could
  // match the equality is a string-typed one.
  const findByNpub = async (npub: Npub): Promise<Account | RepositoryError> => {
    try {
      const result = await Account.findOne({ npub: { $eq: npub, $type: "string" } })
      if (!result) {
        return new CouldNotFindAccountFromNpubError(npub)
      }
      return translateToAccount(result)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  // The accounts that hold these npubs, as one query for the whole list, with
  // only the fields that say where each account stands.
  //
  // `$type: "string"` is restated for the reason given at `findByNpub`: the
  // unique index on `npub` is partial on that predicate, and mongo plans an
  // index scan only for a query that repeats it (asserted with `explain` in
  // test/flash/integration/accounts/nostr-accounts.spec.ts).
  //
  // Lean and projected: the fields come back as stored and are mapped here, so
  // a record with no level or an empty history is still an answer for its own
  // npub. A record with no uuid is the exception: nothing can name that account
  // to the caller, so it is left out and logged by its database id. Its npub
  // then reads as held by no account, and the rest of the list is not affected.
  const listStandingByNpubs = async (
    npubs: Npub[],
  ): Promise<AccountStandingRecord[] | RepositoryError> => {
    if (npubs.length === 0) return []
    try {
      const results: StandingFields[] = await Account.find(
        { npub: { $in: npubs, $type: "string" } },
        { _id: 1, id: 1, npub: 1, level: 1, statusHistory: 1, created_at: 1 },
      ).lean()

      const records: AccountStandingRecord[] = []
      for (const result of results) {
        if (typeof result.id !== "string" || result.id === "") {
          baseLogger.error(
            { accountId: `${result._id}` },
            "left an account with no uuid out of a standing read",
          )
          continue
        }
        records.push({
          npub: result.npub as Npub,
          uuid: result.id as AccountUuid,
          createdAt: storedCreatedAt(result),
          level: result.level as AccountLevel | undefined,
          statusHistory: Array.isArray(result.statusHistory) ? result.statusHistory : [],
        })
      }
      return records
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  // An npub claim is permanently unique and carries no proof of key control, so
  // support needs a way to hand one back. `update` cannot do it: mongoose strips
  // undefined keys from an update doc, so clearing the field takes an explicit
  // $unset — and the partial index only covers string npubs, so the released key
  // is immediately re-claimable by whoever actually holds the secret key.
  //
  // `new: false` is load-bearing. `$unset` against a document that never held an
  // npub is a no-op that still matches on `_id`, so the post-update document is
  // identical in both cases and the operator would be told a release happened
  // when nothing was freed — then send the rightful owner off to re-link, where
  // `setNpub` refuses them because the squatter still holds the key. The
  // pre-update document is the only thing that can tell the two apart, which
  // also makes it the only read that cannot disagree with the key this `$unset`
  // removed — hence `previousNpub` comes back with the account rather than the
  // caller re-reading it.
  //
  // `typeof` rather than a null check: the field is `Npub | null` and legacy
  // documents holding an explicit null predate the partial index, which only
  // covers strings. A null is not a claim and there is nothing to release.
  const unsetNpub = async (
    accountId: AccountId,
  ): Promise<NpubUnset | RepositoryError> => {
    try {
      const before = await Account.findOneAndUpdate(
        { _id: toObjectId<AccountId>(accountId) },
        { $unset: { npub: "" } },
        { new: false },
      )
      if (!before) return new CouldNotFindAccountFromIdError(accountId)
      if (typeof before.npub !== "string") return new NoNpubToReleaseError(accountId)
      return {
        account: { ...translateToAccount(before), npub: undefined },
        previousNpub: before.npub,
      }
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  // The reassignment half of a release. A targeted `$set` rather than a
  // read-modify-write through `update`, so the unique partial index is the only
  // thing that decides whether the claim lands on the key side: a concurrent
  // claimant of the same npub trips it and `parseRepositoryError` surfaces
  // `DuplicateKeyForPersistError`.
  //
  // The filter guards the target side. The caller checks the target holds no
  // npub before releasing, but that check is a read from before the release
  // round-trip: if the target links a different key via `userUpdateNpub` in
  // that window, an unguarded `$set` would silently overwrite the just-claimed
  // key — which becomes unclaimed with no log line saying so. The unique index
  // cannot catch this: it prevents duplicates, not overwrites. `$not:
  // { $type: "string" }` rather than `$exists: false` because legacy documents
  // predating the partial index hold an explicit `npub: null`, which is not a
  // claim and must not block a reassignment.
  //
  // A no-match is ambiguous between "no such account" and "account claimed a
  // key since the caller checked", so one follow-up read disambiguates. The
  // claim did not land in either case, so a stale answer from that read still
  // reports a refusal — the conservative outcome.
  const claimNpub = async (
    accountId: AccountId,
    npub: Npub,
  ): Promise<Account | RepositoryError | AccountAlreadyHasNpubError> => {
    try {
      const result = await Account.findOneAndUpdate(
        { _id: toObjectId<AccountId>(accountId), npub: { $not: { $type: "string" } } },
        { $set: { npub } },
        { new: true },
      )
      if (!result) {
        const existing = await Account.findOne({ _id: toObjectId<AccountId>(accountId) })
        if (!existing) return new CouldNotFindAccountFromIdError(accountId)
        return new AccountAlreadyHasNpubError(accountId)
      }
      return translateToAccount(result)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  // The only writer of an account's status after creation. It appends in the
  // database, so it neither loses an entry saved a moment before nor is lost
  // itself: `update` below saves a whole account from an earlier read, and while
  // that included the history, any settings change in flight could undo a lock.
  const appendStatus = async ({
    accountId,
    ...entry
  }: {
    accountId: AccountId
    status: AccountStatus
    updatedByUserId?: UserId
    comment?: string
  }): Promise<Account | RepositoryError> => {
    try {
      const result = await Account.findOneAndUpdate(
        { _id: toObjectId<AccountId>(accountId) },
        { $push: { statusHistory: entry } },
        { new: true, runValidators: true },
      )
      if (!result) return new CouldNotFindAccountFromIdError(accountId)
      return translateToAccount(result)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  // Does not save `statusHistory`: see appendStatus.
  const update = async ({
    id,
    level,
    coordinates,
    contactEnabled,
    contacts,
    title,
    username,
    defaultWalletId,
    withdrawFee,
    kratosUserId,
    displayCurrency,
    notificationSettings,
    npub,
    role,
    erpParty,
  }: Account): Promise<Account | RepositoryError> => {
    try {
      const result = await Account.findOneAndUpdate(
        { _id: toObjectId<AccountId>(id) },
        {
          level,
          coordinates,
          title,
          username,
          contactEnabled,
          erpParty,
          contacts: contacts.map(
            ({ username, alias, transactionsCount }: AccountContact) => ({
              id: username,
              name: alias,
              transactionsCount,
            }),
          ),
          defaultWalletId,
          withdrawFee,
          kratosUserId,
          displayCurrency,
          notificationSettings,
          npub,
          role,
        },
        {
          new: true,
        },
      )
      if (!result) {
        return new RepositoryError("Couldn't update account")
      }
      return translateToAccount(result)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  const persistNew = async (kratosUserId: UserId): Promise<Account | RepositoryError> => {
    try {
      const account = new Account()
      account.kratosUserId = kratosUserId
      await account.save()
      return translateToAccount(account)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  const findByUserId = async (
    kratosUserId: UserId,
  ): Promise<Account | RepositoryError> => {
    try {
      const result = await Account.findOne({ kratosUserId: { $eq: kratosUserId } })

      if (!result) {
        return new CouldNotFindAccountFromKratosIdError(kratosUserId)
      }

      return translateToAccount(result)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  // Atomic KYC status transition (bridge webhook dedupe): updates only when
  // the status actually differs, and reports whether THIS call made the
  // change. Concurrent webhook deliveries for the same target status (Bridge
  // retries, or customer.created + customer.updated racing) collapse to one
  // winner — losers see changed:false and must skip notifications and
  // side effects. Returns the pre-update status of the winning transition.
  // A changed status is the result of a repeated check, so it ends the wait
  // for one.
  const transitionBridgeKycStatus = async (
    id: AccountId,
    nextStatus:
      | "open"
      | "not_started"
      | "incomplete"
      | "awaiting_questionnaire"
      | "awaiting_ubo"
      | "under_review"
      | "paused"
      | "approved"
      | "rejected"
      | "offboarded",
  ): Promise<
    { changed: boolean; previousStatus?: Account["bridgeKycStatus"] } | RepositoryError
  > => {
    try {
      const result = await Account.findOneAndUpdate(
        { _id: toObjectId<AccountId>(id), bridgeKycStatus: { $ne: nextStatus } },
        { $set: { bridgeKycStatus: nextStatus }, $unset: { bridgeKycRetry: "" } },
        { new: false },
      )
      if (!result) {
        const exists = await Account.exists({ _id: toObjectId<AccountId>(id) })
        if (!exists) return new RepositoryError("Account not found")
        return { changed: false }
      }
      return {
        changed: true,
        previousStatus: result.bridgeKycStatus as Account["bridgeKycStatus"],
      }
    } catch (error) {
      return parseRepositoryError(error)
    }
  }

  const updateBridgeFields = async (
    id: AccountId,
    fields: {
      bridgeCustomerId?: BridgeCustomerId
      bridgeKycStatus?:
        | "open"
        | "not_started"
        | "incomplete"
        | "awaiting_questionnaire"
        | "awaiting_ubo"
        | "under_review"
        | "paused"
        | "approved"
        | "rejected"
        | "offboarded"
      bridgeKycRetry?: BridgeKycRetry
      bridgeEthereumAddress?: string
    },
  ): Promise<Account | RepositoryError> => {
    try {
      const result = await Account.findByIdAndUpdate(
        toObjectId<AccountId>(id),
        { $set: fields },
        { new: true },
      )
      if (!result) return new RepositoryError("Account not found")
      return translateToAccount(result)
    } catch (error) {
      return parseRepositoryError(error)
    }
  }

  const listBridgeKycRetries = async (): Promise<
    AccountBridgeKycRetry[] | RepositoryError
  > => {
    try {
      const results = await Account.find(
        { "bridgeKycRetry.seenAt": { $type: "date" } },
        {
          _id: 1,
          bridgeCustomerId: 1,
          bridgeKycRetry: 1,
          statusHistory: { $slice: -1 },
        },
      ).lean()
      return results.map(({ _id, bridgeCustomerId, bridgeKycRetry, statusHistory }) => ({
        accountId: fromObjectId<AccountId>(_id),
        status: statusHistory?.[0]?.status as AccountStatus | undefined,
        bridgeCustomerId: bridgeCustomerId as BridgeCustomerId | undefined,
        retry: bridgeKycRetry as BridgeKycRetry,
      }))
    } catch (error) {
      return parseRepositoryError(error)
    }
  }

  // Both writes below hold only while the wait is still where the caller read
  // it. False when a status change or a later start got there first.
  const advanceBridgeKycRetry = async (
    id: AccountId,
    from: Date,
    seenAt: Date,
  ): Promise<boolean | RepositoryError> => {
    try {
      const result = await Account.updateOne(
        { "_id": toObjectId<AccountId>(id), "bridgeKycRetry.seenAt": from },
        { $set: { "bridgeKycRetry.seenAt": seenAt } },
      )
      return result.matchedCount === 1
    } catch (error) {
      return parseRepositoryError(error)
    }
  }

  const endBridgeKycRetry = async (
    id: AccountId,
    from: Date,
  ): Promise<boolean | RepositoryError> => {
    try {
      const result = await Account.updateOne(
        { "_id": toObjectId<AccountId>(id), "bridgeKycRetry.seenAt": from },
        { $unset: { bridgeKycRetry: "" } },
      )
      return result.matchedCount === 1
    } catch (error) {
      return parseRepositoryError(error)
    }
  }

  const findByBridgeEthereumAddress = async (
    address: string,
  ): Promise<Account | RepositoryError> => {
    try {
      const result = await Account.findOne({ bridgeEthereumAddress: { $eq: address } })
      if (!result) return new RepositoryError("Account not found for Ethereum address")
      return translateToAccount(result)
    } catch (error) {
      return parseRepositoryError(error)
    }
  }

  const findByBridgeCustomerId = async (
    customerId: BridgeCustomerId,
  ): Promise<Account | RepositoryError> => {
    try {
      const result = await Account.findOne({ bridgeCustomerId: { $eq: customerId } })
      if (!result) {
        return new CouldNotFindAccountError("Account not found for Bridge customer ID")
      }
      return translateToAccount(result)
    } catch (error) {
      return parseRepositoryError(error)
    }
  }

  // ENG-889. Conditional on there being no hold, so a hold already on the
  // account (placed by ops or an earlier run) is never overwritten and a
  // retried run does not stack history entries. `$eq: null` matches both a
  // missing field and an explicit null.
  const placeCashoutHold = async (
    id: AccountId,
    hold: AccountCashoutHold,
  ): Promise<CashoutHoldPlaced | RepositoryError> => {
    try {
      const result = await Account.findOneAndUpdate(
        { _id: toObjectId<AccountId>(id), cashoutHold: { $eq: null } },
        {
          $set: { cashoutHold: hold },
          $push: {
            cashoutHoldHistory: {
              action: "placed",
              at: hold.setAt,
              reason: hold.reason,
              source: hold.source,
              byUserId: hold.setByUserId,
            },
          },
        },
        { new: true },
      )
      if (result) return { placed: true, account: translateToAccount(result) }

      const existing = await Account.findOne({ _id: toObjectId<AccountId>(id) })
      if (!existing) return new CouldNotFindAccountFromIdError(id)
      return { placed: false, account: translateToAccount(existing) }
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  // ENG-889. `new: false` returns the hold that was removed, so the caller
  // can report what it released. A no-match is "no such account" or "no hold";
  // one follow-up read tells them apart.
  const releaseCashoutHold = async (
    id: AccountId,
    { releasedByUserId, comment }: { releasedByUserId: UserId; comment?: string },
  ): Promise<CashoutHoldReleased | RepositoryError> => {
    try {
      const before = await Account.findOneAndUpdate(
        { _id: toObjectId<AccountId>(id), cashoutHold: { $ne: null } },
        {
          $unset: { cashoutHold: "" },
          $push: {
            cashoutHoldHistory: {
              action: "released",
              at: new Date(),
              byUserId: releasedByUserId,
              comment,
            },
          },
        },
        { new: false },
      )
      if (!before) {
        const exists = await Account.exists({ _id: toObjectId<AccountId>(id) })
        if (!exists) return new CouldNotFindAccountFromIdError(id)
        return new NoCashoutHoldToReleaseError(id)
      }
      const account = translateToAccount(before)
      return {
        account: { ...account, cashoutHold: undefined },
        previousHold: account.cashoutHold as AccountCashoutHold,
      }
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  // Resolve a singleton internal account by its role (e.g. "rewards", the
  // funding account for referral reward payouts).
  const findByRole = async (role: string): Promise<Account | RepositoryError> => {
    try {
      const result = await Account.findOne({ role: { $eq: role } })
      if (!result) return new RepositoryError(`Account not found for role ${role}`)
      return translateToAccount(result)
    } catch (error) {
      return parseRepositoryError(error)
    }
  }

  return {
    persistNew,
    findByUserId,
    listUnlockedAccounts,
    listAccessEndedIds,
    listByIds,
    listLockedSince,
    findById,
    findByUuid,
    findByUsername,
    findByNpub,
    listStandingByNpubs,
    unsetNpub,
    claimNpub,
    update,
    appendStatus,
    transitionBridgeKycStatus,
    updateBridgeFields,
    listBridgeKycRetries,
    advanceBridgeKycRetry,
    endBridgeKycRetry,
    findByBridgeEthereumAddress,
    findByBridgeCustomerId,
    placeCashoutHold,
    releaseCashoutHold,
    findByRole,
  }
}

// A record stored without `created_at` reads back as created right now, because
// Mongoose fills in the schema default. Its ObjectId holds the real date.
const createdAtOf = (result: AccountRecord): Date =>
  result.$isDefault?.("created_at")
    ? result._id.getTimestamp()
    : new Date(result.created_at)

// The fields `listStandingByNpubs` projects, as a lean read returns them: the
// schema fills in nothing, so any of them but `_id` may be absent.
type StandingFields = Pick<AccountRecord, "_id"> &
  Partial<Pick<AccountRecord, "id" | "npub" | "level" | "statusHistory" | "created_at">>

// The same fallback as `createdAtOf`, for a lean read: with no stored date the
// field is simply absent, and the ObjectId holds the real one.
const storedCreatedAt = ({ _id, created_at }: StandingFields): Date =>
  created_at instanceof Date && !Number.isNaN(created_at.getTime())
    ? created_at
    : _id.getTimestamp()

const translateToAccount = (result: AccountRecord): Account => ({
  id: fromObjectId<AccountId>(result._id),
  uuid: result.id as AccountUuid,
  createdAt: createdAtOf(result),
  defaultWalletId: result.defaultWalletId as WalletId,
  username: result.username as Username,
  npub: result.npub as Npub,
  level: result.level as AccountLevel,
  erpParty: result.erpParty,
  status: result.statusHistory.slice(-1)[0].status,
  statusHistory: (result.statusHistory || []) as AccountStatusHistory,
  title: result.title as BusinessMapTitle,
  coordinates: result.coordinates as Coordinates,
  contactEnabled: !!result.contactEnabled,
  contacts: result.contacts.reduce(
    (res: AccountContact[], contact: ContactObjectForUser): AccountContact[] => {
      if (contact.id) {
        res.push({
          id: contact.id as Username,
          username: contact.id as Username,
          alias: (contact.name || contact.id) as ContactAlias,
          transactionsCount: contact.transactionsCount,
        })
      }
      return res
    },
    [],
  ),
  withdrawFee: result.withdrawFee as Satoshis,
  role: result.role,
  isEditor: result.role === "editor",
  notificationSettings: {
    push: {
      enabled: result.notificationSettings
        ? result.notificationSettings.push.enabled
        : true,
      disabledCategories: result.notificationSettings?.push?.disabledCategories || [],
    },
  },
  // TODO: remove
  quizQuestions:
    result.earn?.map(
      (questionId): UserQuizQuestion => ({
        question: {
          id: questionId as QuizQuestionId,
          earnAmount: OnboardingEarn[questionId as QuizQuestionId],
        },
        completed: true,
      }),
    ) || [],

  quiz: Object.entries(OnboardingEarn).map(([id, amount]) => ({
    id: id as QuizQuestionId,
    amount,
    completed: result.earn.indexOf(id) > -1,
  })),

  kratosUserId: result.kratosUserId as UserId,
  displayCurrency: (result.displayCurrency || UsdDisplayCurrency) as DisplayCurrency,
  bridgeCustomerId: result.bridgeCustomerId as BridgeCustomerId | undefined,
  bridgeKycStatus: (result.bridgeKycStatus === "pending"
    ? "open"
    : result.bridgeKycStatus) as Account["bridgeKycStatus"],
  bridgeKycRetry: result.bridgeKycRetry
    ? {
        startedAt: new Date(result.bridgeKycRetry.startedAt),
        seenAt: new Date(result.bridgeKycRetry.seenAt),
      }
    : undefined,
  bridgeEthereumAddress: result.bridgeEthereumAddress,
  cashoutHold: result.cashoutHold
    ? {
        reason: result.cashoutHold.reason,
        source: result.cashoutHold.source,
        setAt: new Date(result.cashoutHold.setAt),
        setByUserId: result.cashoutHold.setByUserId as UserId | undefined,
      }
    : undefined,
})
