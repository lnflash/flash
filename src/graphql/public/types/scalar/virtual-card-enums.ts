import { GT } from "@graphql/index"

// The app layer returns these exact strings, so each member's internal value is
// its own name. A rename on either side is a compile error at the resolver that
// hands the value to GraphQL.

export const VirtualCardStep = GT.Enum({
  name: "VirtualCardStep",
  values: {
    OFF: { value: "OFF" },
    NOT_STARTED: { value: "NOT_STARTED" },
    IDENTITY_NEEDED: { value: "IDENTITY_NEEDED" },
    IDENTITY_PENDING: { value: "IDENTITY_PENDING" },
    IDENTITY_REJECTED: { value: "IDENTITY_REJECTED" },
    READY: { value: "READY" },
    ISSUING: { value: "ISSUING" },
    ACTIVE: { value: "ACTIVE" },
    FROZEN: { value: "FROZEN" },
    CLOSED: { value: "CLOSED" },
  },
})

export const VirtualCardStatus = GT.Enum({
  name: "VirtualCardStatus",
  values: {
    PROCESSING: { value: "PROCESSING" },
    ACTIVE: { value: "ACTIVE" },
    FROZEN: { value: "FROZEN" },
    CLOSED: { value: "CLOSED" },
  },
})

export const VirtualCardPurchaseStatus = GT.Enum({
  name: "VirtualCardPurchaseStatus",
  values: {
    PENDING: { value: "PENDING" },
    SETTLED: { value: "SETTLED" },
    DECLINED: { value: "DECLINED" },
    VOIDED: { value: "VOIDED" },
    FAILED: { value: "FAILED" },
  },
})

export const VirtualCardLoadStatus = GT.Enum({
  name: "VirtualCardLoadStatus",
  values: {
    PENDING: { value: "PENDING" },
    DONE: { value: "DONE" },
    RETURNED: { value: "RETURNED" },
    FAILED: { value: "FAILED" },
    CHECKING: { value: "CHECKING" },
  },
})

export const VirtualCardDeclineReason = GT.Enum({
  name: "VirtualCardDeclineReason",
  values: {
    CARD_FROZEN: { value: "CARD_FROZEN" },
    NOT_ENOUGH_MONEY: { value: "NOT_ENOUGH_MONEY" },
    BLOCKED: { value: "BLOCKED" },
    OTHER: { value: "OTHER" },
  },
})

export const VirtualCardTestMerchant = GT.Enum({
  name: "VirtualCardTestMerchant",
  values: {
    COFFEE: { value: "COFFEE" },
    GROCERIES: { value: "GROCERIES" },
    TAXI: { value: "TAXI" },
  },
})

export const VirtualCardTermsKind = GT.Enum({
  name: "VirtualCardTermsKind",
  values: {
    USER_TERMS: { value: "USER_TERMS" },
    E_SIGN: { value: "E_SIGN" },
    PRIVACY: { value: "PRIVACY" },
    OTHER: { value: "OTHER" },
  },
})
