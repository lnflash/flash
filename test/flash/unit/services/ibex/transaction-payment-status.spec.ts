import { PaymentSendStatus } from "@domain/bitcoin/lightning"
import { paymentSendStatusFromIbexTransactionPayment } from "@services/ibex/payment-status"

import { capturedSettledLightningSend } from "test/flash/mocks/ibex/transaction-details-captured"

const read = paymentSendStatusFromIbexTransactionPayment

describe("paymentSendStatusFromIbexTransactionPayment", () => {
  it("reads the captured settled send as success", () => {
    expect(read(capturedSettledLightningSend.payment)).toBe(PaymentSendStatus.Success)
  })

  it.each([
    [1, PaymentSendStatus.Pending],
    [2, PaymentSendStatus.Success],
    [3, PaymentSendStatus.Failure],
  ])("maps status.id %i", (id, expected) => {
    expect(read({ status: { id } })).toBe(expected)
  })

  it.each([
    [1, PaymentSendStatus.Pending],
    [2, PaymentSendStatus.Success],
    [3, PaymentSendStatus.Failure],
  ])("maps statusId %i when the nested status is absent", (statusId, expected) => {
    expect(read({ statusId })).toBe(expected)
  })

  it("lets a recognised statusId decide when the nested status reports nothing", () => {
    expect(read({ status: { id: 0 }, statusId: 3 })).toBe(PaymentSendStatus.Failure)
  })

  it.each([
    ["an empty payment", {}],
    ["null", null],
    ["undefined", undefined],
    ["status 0 (unknown)", { statusId: 0, status: { id: 0 } }],
    ["an unrecognised id", { statusId: 9 }],
    ["a string id", { statusId: "3" as unknown as number }],
    ["a failure code with no failed status", { statusId: 0, failureId: 2 }],
  ])("never invents an outcome from %s", (_, payment) => {
    expect(read(payment)).toBe(PaymentSendStatus.Pending)
  })
})
