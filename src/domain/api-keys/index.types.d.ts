type ApiKeyId = string & { readonly brand: unique symbol }
type ApiKeyKeyId = string & { readonly brand: unique symbol }
type ApiKeySecretHash = string & { readonly brand: unique symbol }
type ApiKeyName = string & { readonly brand: unique symbol }

type ApiKeyScope =
  | "read:wallet"
  | "write:wallet"
  | "read:transactions"
  | "write:transactions"
  | "read:user"
  | "write:user"
  | "write:invites"
  | "admin"

type ApiKeyStatus = "active" | "revoked" | "expired"

type ApiKey = {
  id: ApiKeyId
  // 8-char public lookup id (the {keyId} in fk_{keyId}_{secret})
  keyId: ApiKeyKeyId
  accountId: AccountId
  name: ApiKeyName
  // SHA-256 hash of the secret only — the secret itself is never stored
  hashedKey: ApiKeySecretHash
  scopes: ApiKeyScope[]
  status: ApiKeyStatus
  // IP whitelisting — single IPs or CIDR ranges
  ipConstraints: string[]
  metadata: Record<string, unknown>
  // Requests/minute for this key; null → platform default applies
  rateLimitPerMinute: number | null
  lastUsedAt: Date | null
  createdAt: Date
  expiresAt: Date | null
}

type NewApiKey = {
  keyId: ApiKeyKeyId
  accountId: AccountId
  name: ApiKeyName
  hashedKey: ApiKeySecretHash
  scopes: ApiKeyScope[]
  ipConstraints?: string[]
  metadata?: Record<string, unknown>
  rateLimitPerMinute: number | null
  expiresAt: Date | null
}

type GeneratedApiKey = {
  keyId: ApiKeyKeyId
  secret: string
  // Full key handed to the caller exactly once: fk_{keyId}_{secret}
  fullKey: string
  hashedSecret: ApiKeySecretHash
}

type CreateApiKeyArgs = {
  accountId: AccountId
  name: string
  scopes?: ApiKeyScope[]
  ipConstraints?: string[]
  metadata?: Record<string, unknown>
  rateLimitPerMinute?: number | null // requests/minute; null → platform default
  expiresIn?: number | null // seconds until expiration
}

type VerifiedApiKey = {
  apiKey: ApiKey
  // Subject for the oathkeeper-minted id_token — the key owner's kratos
  // identity, so the backend resolves the account exactly like a session.
  kratosUserId: UserId
}

type CreateApiKeyResult = {
  id: ApiKeyId
  keyId: ApiKeyKeyId
  name: ApiKeyName
  apiKey: string // Raw key (fk_{keyId}_{secret}), only returned once
  scopes: ApiKeyScope[]
  rateLimitPerMinute: number | null
  expiresAt: Date | null
  warning: string
}

type RotatedApiKey = CreateApiKeyResult & {
  revokedKeyId: ApiKeyKeyId
}

interface IApiKeysRepository {
  create(apiKey: NewApiKey): Promise<ApiKey | RepositoryError>
  findByKeyId(keyId: ApiKeyKeyId): Promise<ApiKey | RepositoryError>
  // Active keys only — used by verification and the per-account limit
  findByAccountId(accountId: AccountId): Promise<ApiKey[] | RepositoryError>
  // Every key regardless of status — management/list surface
  listByAccountId(accountId: AccountId): Promise<ApiKey[] | RepositoryError>
  findActiveByIdForAccount(args: {
    id: ApiKeyId
    accountId: AccountId
  }): Promise<ApiKey | RepositoryError>
  updateLastUsedAt(id: ApiKeyId): Promise<void | RepositoryError>
  // Account-scoped so a caller can never revoke another account's key
  revoke(args: { id: ApiKeyId; accountId: AccountId }): Promise<ApiKey | RepositoryError>
  revokeAll(accountId: AccountId): Promise<number | RepositoryError>
}
