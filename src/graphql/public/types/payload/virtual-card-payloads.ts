import { GT } from "@graphql/index"
import {
  VirtualCardLoad,
  VirtualCardState,
} from "@graphql/public/types/object/virtual-card"
import IError from "@graphql/shared/types/abstract/error"
import Timestamp from "@graphql/shared/types/scalar/timestamp"

export const VirtualCardPayload = GT.Object({
  name: "VirtualCardPayload",
  fields: () => ({
    errors: { type: GT.NonNullList(IError) },
    state: { type: VirtualCardState, resolve: (parent) => parent.state ?? null },
  }),
})

export const VirtualCardLoadPayload = GT.Object({
  name: "VirtualCardLoadPayload",
  fields: () => ({
    errors: { type: GT.NonNullList(IError) },
    load: { type: VirtualCardLoad, resolve: (parent) => parent.load ?? null },
    state: { type: VirtualCardState, resolve: (parent) => parent.state ?? null },
  }),
})

export const VirtualCardLinkPayload = GT.Object({
  name: "VirtualCardLinkPayload",
  fields: () => ({
    errors: { type: GT.NonNullList(IError) },
    url: { type: GT.String, resolve: (parent) => parent.url ?? null },
    expiresAt: { type: Timestamp, resolve: (parent) => parent.expiresAt ?? null },
  }),
})
