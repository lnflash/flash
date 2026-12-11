import { generateKeyPairSync } from "crypto"

import {
  parseSignatureHeader,
  publicKeyParses,
  verifyGridSignature,
} from "@services/grid/webhook/verify-signature"

// Grid's published offline test vector.
const VECTOR_KEY_BODY =
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEQ+wwkbJUukAHcrtsz7cjyoSE5ZVgCqHOaU1rag5cB6Bz/TTYJGloAQHVo31aSQDOj88HVOKij7/6n04uHzp0rA=="
const VECTOR_PEM = `-----BEGIN PUBLIC KEY-----\n${VECTOR_KEY_BODY.slice(
  0,
  64,
)}\n${VECTOR_KEY_BODY.slice(64)}\n-----END PUBLIC KEY-----\n`
const VECTOR_BODY =
  '{"id":"Webhook:019542f5-b3e7-1d02-0000-000000000007","type":"TEST","timestamp":"2025-08-15T14:32:00Z","data":{}}'
const VECTOR_SIG =
  "MEUCIE4/Fj2wnCeTrKpAoWpd1KJfjcV9pk2jiJWNGJRQ8ksoAiEAhVlF2na+T5mzeHXF3hfBJljbaQbI7pRU8O0KrYQ3PYc="
const VECTOR_HEADER = `{"v":1,"s":"${VECTOR_SIG}"}`

const raw = Buffer.from(VECTOR_BODY, "utf8")

describe("verifyGridSignature", () => {
  it("passes Grid's published offline vector", () => {
    expect(
      verifyGridSignature({ raw, header: VECTOR_HEADER, publicKeyPem: VECTOR_PEM }),
    ).toBe(true)
  })

  it("passes the vector with the key given as its bare base64 body", () => {
    expect(
      verifyGridSignature({ raw, header: VECTOR_HEADER, publicKeyPem: VECTOR_KEY_BODY }),
    ).toBe(true)
  })

  it("passes the bare base64 header form", () => {
    expect(
      verifyGridSignature({ raw, header: VECTOR_SIG, publicKeyPem: VECTOR_PEM }),
    ).toBe(true)
  })

  it("fails when one byte of the body changes", () => {
    const changed = Buffer.from(raw)
    changed[10] = changed[10] ^ 0x01
    expect(
      verifyGridSignature({
        raw: changed,
        header: VECTOR_HEADER,
        publicKeyPem: VECTOR_PEM,
      }),
    ).toBe(false)
  })

  it("fails on the same JSON re-serialized with spaces", () => {
    const respaced = Buffer.from(JSON.stringify(JSON.parse(VECTOR_BODY), null, 1), "utf8")
    expect(
      verifyGridSignature({
        raw: respaced,
        header: VECTOR_HEADER,
        publicKeyPem: VECTOR_PEM,
      }),
    ).toBe(false)
  })

  it("fails with another key", () => {
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" })
    const otherPem = publicKey.export({ type: "spki", format: "pem" }).toString()
    expect(
      verifyGridSignature({ raw, header: VECTOR_HEADER, publicKeyPem: otherPem }),
    ).toBe(false)
  })

  it("fails with an empty key", () => {
    expect(verifyGridSignature({ raw, header: VECTOR_HEADER, publicKeyPem: "" })).toBe(
      false,
    )
    expect(verifyGridSignature({ raw, header: VECTOR_HEADER, publicKeyPem: "  " })).toBe(
      false,
    )
  })

  it("fails with a garbage or missing header", () => {
    for (const header of [
      undefined,
      "",
      "not a signature!",
      "{",
      '{"v":2,"s":"' + VECTOR_SIG + '"}',
      '{"v":1}',
      '{"v":1,"s":42}',
      "AAAA",
    ]) {
      expect(verifyGridSignature({ raw, header, publicKeyPem: VECTOR_PEM })).toBe(false)
    }
  })
})

describe("publicKeyParses", () => {
  it("is true for the vector key in either form and false otherwise", () => {
    expect(publicKeyParses(VECTOR_PEM)).toBe(true)
    expect(publicKeyParses(VECTOR_KEY_BODY)).toBe(true)
    expect(publicKeyParses("")).toBe(false)
    expect(
      publicKeyParses("-----BEGIN PUBLIC KEY-----\\nAAAA\\n-----END PUBLIC KEY-----"),
    ).toBe(false)
    expect(publicKeyParses("not a key")).toBe(false)
  })
})

describe("parseSignatureHeader", () => {
  it("reads the JSON and the bare forms to the same bytes", () => {
    const fromJson = parseSignatureHeader(VECTOR_HEADER)
    const fromBare = parseSignatureHeader(VECTOR_SIG)
    expect(fromJson).toBeInstanceOf(Buffer)
    expect(fromJson?.equals(Buffer.from(VECTOR_SIG, "base64"))).toBe(true)
    expect(fromBare?.equals(Buffer.from(VECTOR_SIG, "base64"))).toBe(true)
  })

  it("is undefined for anything else", () => {
    expect(parseSignatureHeader(undefined)).toBeUndefined()
    expect(parseSignatureHeader("")).toBeUndefined()
    expect(parseSignatureHeader("%%%")).toBeUndefined()
    expect(parseSignatureHeader('{"v":1,"s":""}')).toBeUndefined()
    expect(parseSignatureHeader("[1]")).toBeUndefined()
  })
})
