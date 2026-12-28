import { getApiInvite } from "@app/invite/get-api-invite"
import { mapError } from "@graphql/error-map"
import { GT } from "@graphql/index"
import { InviteType } from "@graphql/public/root/mutation/create-invite"

const InviteQuery = GT.Field({
  type: GT.NonNull(InviteType),
  description:
    "One of the invites this account sent with an API key. `walletId` is where to pay the invited person, once they have accepted.",
  args: {
    id: { type: GT.NonNullID },
  },
  resolve: async (
    _,
    args: { id: string },
    { domainAccount, cashWalletClientCapabilities }: GraphQLPublicContextAuth,
  ) => {
    const invite = await getApiInvite({
      inviterId: domainAccount.id,
      inviteId: args.id,
      client: cashWalletClientCapabilities,
    })
    if (invite instanceof Error) throw mapError(invite)

    return {
      ...invite,
      createdAt: invite.createdAt.toISOString(),
      expiresAt: invite.expiresAt.toISOString(),
    }
  },
})

export default InviteQuery
