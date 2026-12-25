type AccountIP = {
  accountId: AccountId
  ip: IpAddress
  metadata: IPType
}

type AccountIPNew = {
  accountId: AccountId
  ip: IpAddress
  metadata?: IPType
}

type IPMetadataAuthorizerArgs = {
  denyCountries: string[]
  allowCountries: string[]
  denyASNs: string[]
  allowASNs: string[]
  checkProxy: boolean
}

type IPMetadataAuthorizer = {
  authorize(ipMetadata?: IPType): true | ValidationError
}

type FindByAccountIdAndIpArgs = {
  accountId: AccountId
  ip: IpAddress
}

type AccountIPUse = {
  accountId: AccountId
  ip: IpAddress
  lastConnection: Date
}

interface IAccountsIPsRepository {
  listByAccountIds(accountIds: AccountId[]): Promise<AccountIPUse[] | RepositoryError>
  listByIps(ips: IpAddress[]): Promise<AccountIPUse[] | RepositoryError>
  update(accountIp: AccountIP | AccountIPNew): Promise<true | RepositoryError>
  findByAccountIdAndIp(
    input: FindByAccountIdAndIpArgs,
  ): Promise<AccountIP | RepositoryError>
  findLastByAccountId(accountId: AccountId): Promise<AccountIP | RepositoryError>
}
