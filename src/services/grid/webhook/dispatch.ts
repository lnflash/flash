import { GridWebhookEnvelope } from "@services/grid/types"

// Applies one verified, claimed event. S07 fills in the body. `true` marks the event done;
// an Error makes the router release the claim and answer 500 so Grid delivers it again.
export const dispatchGridEvent = async (
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  envelope: GridWebhookEnvelope,
): Promise<true | Error> => true
