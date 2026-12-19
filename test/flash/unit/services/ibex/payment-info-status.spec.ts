import { PaymentSendStatus } from "@domain/bitcoin/lightning"
import { paymentSendStatusFromIbexPaymentInfo } from "@services/ibex/payment-status"

import { documentedExample } from "test/flash/mocks/ibex/payment-from-hash"

describe("paymentSendStatusFromIbexPaymentInfo", () => {
  it("reads the vendor's documented example as in flight", () => {
    expect(paymentSendStatusFromIbexPaymentInfo(documentedExample)).toBe(
      PaymentSendStatus.Pending,
    )
  })

  it.each([
    [1, PaymentSendStatus.Pending],
    [2, PaymentSendStatus.Success],
    [3, PaymentSendStatus.Failure],
  ])("maps status.id %i", (id, expected) => {
    expect(paymentSendStatusFromIbexPaymentInfo({ status: { id } })).toBe(expected)
  })

  it.each([
    [1, PaymentSendStatus.Pending],
    [2, PaymentSendStatus.Success],
    [3, PaymentSendStatus.Failure],
  ])("maps statusId %i when the nested status is absent", (statusId, expected) => {
    expect(paymentSendStatusFromIbexPaymentInfo({ statusId })).toBe(expected)
  })

  it("lets a recognised statusId decide when the nested status reports nothing", () => {
    expect(paymentSendStatusFromIbexPaymentInfo({ status: { id: 0 }, statusId: 3 })).toBe(
      PaymentSendStatus.Failure,
    )
  })

  it.each([
    ["an empty body", {}],
    ["null", null],
    ["undefined", undefined],
    ["status 0 (unknown)", { statusId: 0, status: { id: 0 } }],
    ["an unrecognised id", { statusId: 9 }],
    ["a string id", { statusId: "3" as unknown as number }],
    [
      "a failure code with no failed status",
      { statusId: 0, failureId: 2, failureReason: { id: 2, name: "TIMEOUT" } },
    ],
  ])("never invents an outcome from %s", (_, response) => {
    expect(paymentSendStatusFromIbexPaymentInfo(response)).toBe(PaymentSendStatus.Pending)
  })
})
