// Factories, not automocks: nothing here may reach IBEX, the card provider, Redis or Mongo.
jest.mock("@services/ibex/client", () => ({ __esModule: true, default: {} }))
jest.mock("@services/grid", () => ({}))
jest.mock("@services/redis", () => ({ redis: {}, redisPubSub: {}, redisCache: {} }))
jest.mock("@services/lock", () => ({ redlock: jest.fn() }))

import { defaultLoadDeps } from "@app/virtual-card/load/load"

describe("defaultLoadDeps", () => {
  it("throws under jest, so no test can reach IBEX or the provider", () => {
    expect(defaultLoadDeps).toThrow("real IBEX deps in a test")
  })
})
