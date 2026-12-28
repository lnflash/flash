import { GT } from "@graphql/index"

import IError from "../../../shared/types/abstract/error"
import EndpointId from "../scalar/endpoint-id"

const CallbackEndpointAddPayload = GT.Object({
  name: "CallbackEndpointAddPayload",
  fields: () => ({
    errors: {
      type: GT.NonNullList(IError),
    },
    id: {
      type: EndpointId,
    },
    signingSecret: {
      type: GT.String,
      description:
        "Verifies that a call came from Flash. Returned only here: store it now. Null when it could not be read; delete the endpoint and add it again.",
    },
  }),
})

export default CallbackEndpointAddPayload
