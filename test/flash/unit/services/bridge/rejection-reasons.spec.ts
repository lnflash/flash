import { customerRejectionReasons } from "@services/bridge/rejection-reasons"

describe("customerRejectionReasons", () => {
  it("reads strings and objects, without the closing full stop or repeats", () => {
    expect(
      customerRejectionReasons([
        "Document expired.",
        { reason: "Incorrect ID type selected", developer_reason: "secret" },
        { reason: "Incorrect ID type selected" },
      ]),
    ).toEqual(["Document expired", "Incorrect ID type selected"])
  })

  it.each([[undefined], [null], ["text"], [[]], [[null, 3, { reason: null }, " "]]])(
    "answers %p with an empty list",
    (input) => {
      expect(customerRejectionReasons(input)).toEqual([])
    },
  )

  it("never falls back to the developer reason", () => {
    expect(customerRejectionReasons([{ developer_reason: "secret" }])).toEqual([])
  })
})
