// The reasons Bridge lets us show the customer. A webhook has sent them both as
// plain strings and as objects; `developer_reason` is for us and never leaves
// the backend.
export const customerRejectionReasons = (rejectionReasons: unknown): string[] => {
  if (!Array.isArray(rejectionReasons)) return []
  const reasons = rejectionReasons
    .map((entry) => {
      const text =
        entry && typeof entry === "object" && "reason" in entry
          ? (entry as { reason: unknown }).reason
          : entry
      return typeof text === "string" ? text.trim().replace(/\.$/, "") : ""
    })
    .filter((reason) => reason !== "")
  return [...new Set(reasons)]
}
