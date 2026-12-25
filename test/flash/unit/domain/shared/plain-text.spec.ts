import { hasMarkup, isPlantedCode } from "@domain/shared"

describe("text that goes to ERPNext", () => {
  it.each([
    "Sinéad O'Connor",
    'Robert "Bob" Marley',
    "12 On Street, Flat 3 = rear",
    "Ontario = Canada",
    "Onyx & Sons: Script: Java",
    "Lifestyle = Design Ltd, Freestyle Street",
    "id_documents/alice/on_front.jpg",
    "",
    undefined,
  ])("leaves ordinary text alone: %s", (text) => {
    expect(hasMarkup(text)).toBe(false)
    expect(isPlantedCode(text)).toBe(false)
  })

  it.each([
    `x.png" onerror="alert(1)`,
    `x' onfocus = alert(1) autofocus='`,
    "x/ONLOAD=alert(1)",
    "javascript:alert(1)",
    "JavaScript :alert(1)",
    "data:text/html,x",
    "<img src=x>",
    "{{ x }}",
  ])("refuses and strikes code: %s", (text) => {
    expect(hasMarkup(text)).toBe(true)
    expect(isPlantedCode(text)).toBe(true)
  })

  it("refuses but does not strike a style attribute", () => {
    const text = `x" style="background-image:url(//x.io/a)`
    expect(hasMarkup(text)).toBe(true)
    expect(isPlantedCode(text)).toBe(false)
  })

  it("refuses but does not strike a stray angle bracket", () => {
    expect(hasMarkup("Tom <tom@example.com>")).toBe(true)
    expect(isPlantedCode("Tom <tom@example.com>")).toBe(false)
  })
})
