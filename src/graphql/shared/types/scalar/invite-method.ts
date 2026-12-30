import { GT } from "@graphql/index"
import { InviteMethod as DomainInviteMethod } from "@services/mongoose/models/invite"

const InviteMethod = GT.Enum({
  name: "InviteMethod",
  values: {
    EMAIL: { value: DomainInviteMethod.EMAIL },
    SMS: { value: DomainInviteMethod.SMS },
    WHATSAPP: { value: DomainInviteMethod.WHATSAPP },
    LINK: {
      value: DomainInviteMethod.LINK,
      description:
        "API keys only. Flash sends nothing: `createInvite` returns the link for you to send.",
    },
  },
})

export default InviteMethod
