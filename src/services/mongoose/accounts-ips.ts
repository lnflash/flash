import { AccountIps } from "@services/mongoose/schema"

import { CouldNotFindAccountIpError, PersistError, RepositoryError } from "@domain/errors"

import { fromObjectId, toObjectId, parseRepositoryError } from "./utils"

type UpdateQuery = {
  $set: {
    lastConnection: Date
    metadata?: IPType
  }
}

export const AccountsIpsRepository = (): IAccountsIPsRepository => {
  const update = async (
    accountIp: AccountIP | AccountIPNew,
  ): Promise<true | RepositoryError> => {
    const updateQuery: UpdateQuery = {
      $set: {
        lastConnection: new Date(),
      },
    }

    if (accountIp.metadata) {
      updateQuery.$set.metadata = accountIp.metadata
    }

    try {
      const result = await AccountIps.updateOne(
        { _accountId: toObjectId<AccountId>(accountIp.accountId), ip: accountIp.ip },
        updateQuery,
        { upsert: true },
      )

      // Matched, not modified: the app sends requests in parallel, and two that land
      // in the same millisecond write the same lastConnection. Mongo then matches
      // the row and changes nothing, which is not a failure.
      if (result.upsertedCount !== 1 && result.matchedCount !== 1) {
        return new PersistError("Couldn't update ip for accountIp")
      }

      return true
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  const findByAccountIdAndIp = async ({
    accountId,
    ip,
  }: FindByAccountIdAndIpArgs): Promise<AccountIP | RepositoryError> => {
    try {
      const result = await AccountIps.findOne({
        _accountId: toObjectId<AccountId>(accountId),
        ip,
      })
      if (!result) {
        return new CouldNotFindAccountIpError(accountId)
      }

      return accountIPFromRaw(result)
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  const findLastByAccountId = async (
    accountId: AccountId,
  ): Promise<AccountIP | RepositoryError> => {
    try {
      const result = await AccountIps.findOne({
        _accountId: toObjectId<AccountId>(accountId),
      }).sort({ lastConnection: -1 })

      if (!result) {
        return new CouldNotFindAccountIpError(accountId)
      }

      return accountIPFromRaw(result)
    } catch (error) {
      return parseRepositoryError(error)
    }
  }

  const list = async (query: object): Promise<AccountIPUse[] | RepositoryError> => {
    try {
      const results = await AccountIps.find(query)
      return results.map((result) => ({
        accountId: fromObjectId<AccountId>(result._accountId),
        ip: result.ip as IpAddress,
        lastConnection: result.lastConnection,
      }))
    } catch (err) {
      return parseRepositoryError(err)
    }
  }

  const listByAccountIds = (accountIds: AccountId[]) =>
    list({ _accountId: { $in: accountIds.map((id) => toObjectId<AccountId>(id)) } })

  const listByIps = (ips: IpAddress[]) => list({ ip: { $in: ips } })

  return {
    update,
    listByAccountIds,
    listByIps,
    findLastByAccountId,
    findByAccountIdAndIp,
  }
}

const accountIPFromRaw = (result: AccountIpsRecord): AccountIP => {
  return {
    accountId: fromObjectId<AccountId>(result._accountId),
    ip: result.ip as IpAddress,
    metadata: result.metadata as IPType,
  }
}
