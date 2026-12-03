import {
  presentQuote,
  presentSend,
  PUBLIC_USDT_SEND_STATUSES,
  USDT_SEND_ERROR_CODES,
  UsdtSendError,
  UsdtSendPublicService,
} from "@app/usdt-send/send"
import { GT } from "@graphql/index"
import WalletId from "@graphql/shared/types/scalar/wallet-id"

type ServiceFor = (accountId: string) => UsdtSendPublicService

const str = GT.NonNull(GT.String)
const optStr = GT.String
const bool = GT.NonNull(GT.Boolean)

const Mode = GT.Enum({
  name: "UsdtSendMode",
  values: { LIVE: {}, SIMULATED: {}, UNAVAILABLE: {} },
})
// Both enums are built from the service's own lists, so a status or code the
// service can return is always one GraphQL can serialize.
const Status = GT.Enum({
  name: "UsdtSendStatus",
  values: Object.fromEntries(PUBLIC_USDT_SEND_STATUSES.map((k) => [k, {}])),
})
const ErrorCode = GT.Enum({
  name: "UsdtSendErrorCode",
  values: Object.fromEntries(USDT_SEND_ERROR_CODES.map((k) => [k, {}])),
})

const Capability = GT.Object({
  name: "UsdtSendCapability",
  fields: () => ({
    mode: { type: GT.NonNull(Mode) },
    simulated: { type: bool },
    network: { type: str },
    asset: { type: str },
    walletId: { type: optStr },
    minAmount: { type: optStr },
    maxAmount: { type: optStr },
    simulatedBalance: { type: optStr },
    unavailableReason: { type: optStr },
  }),
})

const Quote = GT.Object({
  name: "UsdtSendQuote",
  fields: () => ({
    id: { type: GT.NonNull(GT.ID) },
    simulated: { type: bool },
    network: { type: str },
    asset: { type: str },
    address: { type: str },
    amount: { type: str },
    fee: { type: str },
    total: { type: str },
    expiresAt: { type: str },
  }),
})

const Send = GT.Object({
  name: "UsdtSend",
  fields: () => ({
    id: { type: GT.NonNull(GT.ID) },
    simulated: { type: bool },
    status: { type: GT.NonNull(Status) },
    network: { type: str },
    asset: { type: str },
    address: { type: str },
    amount: { type: str },
    fee: { type: str },
    total: { type: str },
    quoteId: { type: GT.NonNull(GT.ID) },
    createdAt: { type: str },
    updatedAt: { type: str },
    txHash: { type: optStr },
    fundingDebitId: { type: GT.ID },
    providerTransactionId: { type: optStr },
    failureReason: { type: optStr },
  }),
})

const Issue = GT.Object({
  name: "UsdtSendIssue",
  fields: () => ({
    code: { type: GT.NonNull(ErrorCode) },
    message: { type: str },
  }),
})

const QuotePayload = GT.Object({
  name: "UsdtSendQuotePayload",
  fields: () => ({ errors: { type: GT.NonNullList(Issue) }, quote: { type: Quote } }),
})
const SendPayload = GT.Object({
  name: "UsdtSendPayload",
  fields: () => ({ errors: { type: GT.NonNullList(Issue) }, send: { type: Send } }),
})

const QuoteInput = GT.Input({
  name: "UsdtSendQuoteCreateInput",
  fields: () => ({
    walletId: { type: GT.NonNull(WalletId) },
    address: { type: str },
    amount: { type: str },
  }),
})
const SubmitInput = GT.Input({
  name: "UsdtSendSubmitInput",
  fields: () => ({
    quoteId: { type: GT.NonNull(GT.ID) },
    idempotencyKey: { type: str },
  }),
})

const issueFrom = (err: unknown) => {
  // Only messages written for the user; never an internal error.
  const e =
    err instanceof UsdtSendError ? err : new UsdtSendError("TEMPORARILY_UNAVAILABLE")
  return { code: e.code, message: e.message }
}

const accountOf = (ctx: GraphQLPublicContextAuth) => {
  const account = ctx?.domainAccount
  if (!account?.id) throw new UsdtSendError("UNAVAILABLE")
  return account.id as string
}

export function usdtSendFields(serviceFor: ServiceFor) {
  return {
    capability: GT.Field({
      type: GT.NonNull(Capability),
      resolve: async (_: unknown, __: unknown, ctx: GraphQLPublicContextAuth) => {
        const accountId = accountOf(ctx)
        return serviceFor(accountId).capability(accountId)
      },
    }),

    send: GT.Field({
      type: SendPayload,
      args: { id: { type: GT.NonNull(GT.ID) } },
      resolve: async (
        _: unknown,
        args: { id: string },
        ctx: GraphQLPublicContextAuth,
      ) => {
        try {
          const accountId = accountOf(ctx)
          const send = await serviceFor(accountId).get(accountId, args.id)
          return { errors: [], send: presentSend(send) }
        } catch (err) {
          return { errors: [issueFrom(err)], send: null }
        }
      },
    }),

    byQuote: GT.Field({
      type: SendPayload,
      args: { quoteId: { type: GT.NonNull(GT.ID) } },
      resolve: async (
        _: unknown,
        args: { quoteId: string },
        ctx: GraphQLPublicContextAuth,
      ) => {
        try {
          const accountId = accountOf(ctx)
          const send = await serviceFor(accountId).getByQuote(accountId, args.quoteId)
          return { errors: [], send: presentSend(send) }
        } catch (err) {
          return { errors: [issueFrom(err)], send: null }
        }
      },
    }),

    sends: GT.Field({
      type: GT.NonNullList(Send),
      args: { first: { type: GT.Int } },
      resolve: async (
        _: unknown,
        args: { first?: number },
        ctx: GraphQLPublicContextAuth,
      ) => {
        const accountId = accountOf(ctx)
        const sends = await serviceFor(accountId).list(accountId, args.first ?? 20)
        return sends.map(presentSend)
      },
    }),

    quoteCreate: GT.Field({
      type: GT.NonNull(QuotePayload),
      args: { input: { type: GT.NonNull(QuoteInput) } },
      resolve: async (
        _: unknown,
        args: { input: { walletId: string | Error; address: string; amount: string } },
        ctx: GraphQLPublicContextAuth,
      ) => {
        try {
          const accountId = accountOf(ctx)
          const { walletId, address, amount } = args.input
          if (walletId instanceof Error) throw new UsdtSendError("NOT_YOUR_WALLET")
          const quote = await serviceFor(accountId).createQuote(accountId, {
            walletId,
            address,
            amount,
          })
          return { errors: [], quote: presentQuote(quote) }
        } catch (err) {
          return { errors: [issueFrom(err)], quote: null }
        }
      },
    }),

    submit: GT.Field({
      type: GT.NonNull(SendPayload),
      args: { input: { type: GT.NonNull(SubmitInput) } },
      resolve: async (
        _: unknown,
        args: { input: { quoteId: string; idempotencyKey: string } },
        ctx: GraphQLPublicContextAuth,
      ) => {
        try {
          const accountId = accountOf(ctx)
          const send = await serviceFor(accountId).submit(accountId, args.input)
          return { errors: [], send: presentSend(send) }
        } catch (err) {
          return { errors: [issueFrom(err)], send: null }
        }
      },
    }),
  }
}
