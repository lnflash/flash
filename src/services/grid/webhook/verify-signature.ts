import { createPublicKey, verify } from "crypto"

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

const decodeBase64 = (value: unknown): Buffer | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length % 4 !== 0 || !BASE64.test(trimmed)) {
    return undefined
  }
  const bytes = Buffer.from(trimmed, "base64")
  return bytes.length > 0 ? bytes : undefined
}

// The `X-Grid-Signature` header: JSON `{"v":1,"s":"<base64>"}` or bare base64. Anything else
// is undefined. Returns the DER signature bytes.
export const parseSignatureHeader = (header: string | undefined): Buffer | undefined => {
  if (typeof header !== "string") return undefined
  const trimmed = header.trim()
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed !== "object" || parsed === null) return undefined
      const { v, s } = parsed as { v?: unknown; s?: unknown }
      if (v !== 1) return undefined
      return decodeBase64(s)
    } catch {
      return undefined
    }
  }
  return decodeBase64(trimmed)
}

// The configured key may be a full PEM or only its base64 body (as Grid's dashboard shows it).
const toPem = (publicKey: string): string => {
  const trimmed = publicKey.trim()
  if (trimmed.includes("-----BEGIN")) return trimmed
  const body = trimmed.replace(/\s+/g, "")
  const lines = body.match(/.{1,64}/g) ?? []
  return `-----BEGIN PUBLIC KEY-----\n${lines.join("\n")}\n-----END PUBLIC KEY-----\n`
}

// True when the configured key is non-empty and parses as a public key. A key that does not
// parse makes every genuine event fail the signature, so the router names that cause.
export const publicKeyParses = (publicKeyPem: string): boolean => {
  try {
    if (typeof publicKeyPem !== "string" || publicKeyPem.trim().length === 0) return false
    createPublicKey(toPem(publicKeyPem))
    return true
  } catch {
    return false
  }
}

// ECDSA P-256 over SHA-256 of the raw request bytes, DER signature. False on any failure.
export const verifyGridSignature = ({
  raw,
  header,
  publicKeyPem,
}: {
  raw: Buffer
  header: string | undefined
  publicKeyPem: string
}): boolean => {
  try {
    if (typeof publicKeyPem !== "string" || publicKeyPem.trim().length === 0) return false
    if (!Buffer.isBuffer(raw)) return false
    const signature = parseSignatureHeader(header)
    if (signature === undefined) return false
    const key = createPublicKey(toPem(publicKeyPem))
    return verify("sha256", raw, { key, dsaEncoding: "der" }, signature)
  } catch {
    return false
  }
}
