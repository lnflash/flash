import {
  GRID_MODEL_NAMES,
  GridCard,
  GridCardholder,
  GridWebhookEvent,
} from "@services/mongoose/schema"

// Mongo's default index name: key_dir joined by "_".
const indexName = (keys: Record<string, unknown>, options: { name?: string }) =>
  options.name ??
  Object.entries(keys)
    .map(([k, v]) => `${k}_${v}`)
    .join("_")

const models = [GridCardholder, GridCard, GridWebhookEvent]

describe("grid indexes", () => {
  it("no Grid model declares two indexes with one name", () => {
    for (const model of models) {
      const names = model.schema
        .indexes()
        .map(([keys, options]) => indexName(keys, options as { name?: string }))
      expect(new Set(names).size).toBe(names.length)
    }
  })

  it("the cards have one live row per account and a unique issue key", () => {
    const indexes = GridCard.schema.indexes()
    const live = indexes.find(([, options]) => options.name === "accountId_live_unique")
    expect(live?.[0]).toEqual({ accountId: 1 })
    expect(live?.[1]).toMatchObject({
      unique: true,
      partialFilterExpression: { live: true },
    })
    expect(indexes.filter(([keys]) => "accountId" in keys)).toHaveLength(1)
    expect(
      indexes.some(([keys, options]) => "issueKey" in keys && options.unique === true),
    ).toBe(true)
  })

  it("cardholders and events carry their unique keys", () => {
    const holder = GridCardholder.schema.indexes()
    expect(holder.some(([k, o]) => "accountId" in k && o.unique === true)).toBe(true)
    expect(holder.some(([k, o]) => "customerId" in k && o.unique === true)).toBe(true)
    const events = GridWebhookEvent.schema.indexes()
    expect(events.some(([k, o]) => "eventId" in k && o.unique === true)).toBe(true)
  })

  it("the Grid models are never auto-created and are left out of the boot sync", () => {
    for (const model of models) {
      expect(model.schema.get("autoCreate")).toBe(false)
      expect(model.schema.get("autoIndex")).toBe(false)
      expect(GRID_MODEL_NAMES.has(model.modelName)).toBe(true)
    }
    expect(GRID_MODEL_NAMES.size).toBe(3)
  })
})
