import { GT } from "@graphql/index"
import {
  VirtualCardDeclineReason,
  VirtualCardLoadStatus,
  VirtualCardPurchaseStatus,
  VirtualCardStatus,
  VirtualCardStep,
  VirtualCardTermsKind,
} from "@graphql/public/types/scalar/virtual-card-enums"
import Timestamp from "@graphql/shared/types/scalar/timestamp"

export const VirtualCardTermsDocument = GT.Object({
  name: "VirtualCardTermsDocument",
  fields: () => ({
    kind: { type: GT.NonNull(VirtualCardTermsKind) },
    url: { type: GT.NonNull(GT.String) },
  }),
})

export const VirtualCardTerms = GT.Object({
  name: "VirtualCardTerms",
  fields: () => ({
    version: { type: GT.NonNull(GT.String) },
    // The app keeps the provider's own document type and served version on each
    // document for building consents. Neither belongs in the public schema, so
    // the resolver picks out the two fields the client is allowed to see.
    documents: {
      type: GT.NonNullList(VirtualCardTermsDocument),
      resolve: (parent: { documents: Array<{ kind: string; url: string }> }) =>
        parent.documents.map(({ kind, url }) => ({ kind, url })),
    },
  }),
})

export const VirtualCard = GT.Object({
  name: "VirtualCard",
  fields: () => ({
    id: { type: GT.NonNullID },
    status: { type: GT.NonNull(VirtualCardStatus) },
    // The app leaves these undefined until the provider has issued the details.
    last4: { type: GT.String, resolve: (parent) => parent.last4 ?? null },
    expMonth: { type: GT.Int, resolve: (parent) => parent.expMonth ?? null },
    expYear: { type: GT.Int, resolve: (parent) => parent.expYear ?? null },
    brand: { type: GT.NonNull(GT.String) },
  }),
})

export const VirtualCardBalance = GT.Object({
  name: "VirtualCardBalance",
  fields: () => ({
    availableCents: { type: GT.NonNull(GT.Int) },
    pendingCents: { type: GT.NonNull(GT.Int) },
    currency: { type: GT.NonNull(GT.String) },
  }),
})

export const VirtualCardPurchase = GT.Object({
  name: "VirtualCardPurchase",
  fields: () => ({
    id: { type: GT.NonNullID },
    merchant: { type: GT.NonNull(GT.String) },
    amountCents: { type: GT.NonNull(GT.Int) },
    currency: { type: GT.NonNull(GT.String) },
    isCredit: { type: GT.NonNull(GT.Boolean) },
    status: { type: GT.NonNull(VirtualCardPurchaseStatus) },
    declineReason: {
      type: VirtualCardDeclineReason,
      resolve: (parent) => parent.declineReason ?? null,
    },
    createdAt: { type: GT.NonNull(Timestamp) },
  }),
})

export const VirtualCardLoad = GT.Object({
  name: "VirtualCardLoad",
  fields: () => ({
    id: { type: GT.NonNullID },
    amountCents: { type: GT.NonNull(GT.Int) },
    status: { type: GT.NonNull(VirtualCardLoadStatus) },
    createdAt: { type: GT.NonNull(Timestamp) },
  }),
})

export const VirtualCardLoadLimits = GT.Object({
  name: "VirtualCardLoadLimits",
  fields: () => ({
    enabled: { type: GT.NonNull(GT.Boolean) },
    minCents: { type: GT.NonNull(GT.Int) },
    maxCents: { type: GT.NonNull(GT.Int) },
    leftTodayCents: { type: GT.NonNull(GT.Int) },
    cashCents: { type: GT.Int, resolve: (parent) => parent.cashCents ?? null },
  }),
})

export const VirtualCardState = GT.Object({
  name: "VirtualCardState",
  fields: () => ({
    step: { type: GT.NonNull(VirtualCardStep) },
    card: { type: VirtualCard, resolve: (parent) => parent.card ?? null },
    balance: { type: VirtualCardBalance, resolve: (parent) => parent.balance ?? null },
    purchases: { type: GT.NonNullList(VirtualCardPurchase) },
    terms: { type: VirtualCardTerms, resolve: (parent) => parent.terms ?? null },
    testTools: { type: GT.NonNull(GT.Boolean) },
    loadLimits: {
      type: VirtualCardLoadLimits,
      resolve: (parent) => parent.loadLimits ?? null,
    },
    lastLoad: { type: VirtualCardLoad, resolve: (parent) => parent.lastLoad ?? null },
    loads: {
      type: GT.NonNullList(VirtualCardLoad),
      resolve: (parent) => parent.loads ?? [],
    },
  }),
})

export const VirtualCardPurchasePage = GT.Object({
  name: "VirtualCardPurchasePage",
  fields: () => ({
    purchases: { type: GT.NonNullList(VirtualCardPurchase) },
    nextCursor: {
      type: GT.String,
      description: "Null when there is no older page.",
      resolve: (parent) => parent.nextCursor ?? null,
    },
  }),
})
