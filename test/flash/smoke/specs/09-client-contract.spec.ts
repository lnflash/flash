import { GraphQLSchema } from "graphql"

import { gqlOk } from "../client"
import { SMOKE, describeDeployed } from "../config"
import {
  contractViolations,
  fetchLiveSchema,
  loadClientOperations,
  resolveReleasedMobileOperations,
} from "../schema"

// API-CONTRACT: every query, mutation and subscription the mobile app and the
// POS send is still valid against the schema the target serves. Validation is
// static (nothing is executed), which is what lets the full set of mutations,
// including the money-moving ones, be checked against production.
describeDeployed("API contract with the client apps", () => {
  let live: GraphQLSchema

  beforeAll(async () => {
    live = await fetchLiveSchema()
  })

  const check = async (label: string, sources: string[], minimumOperations: number) => {
    const operations = await loadClientOperations(sources)
    const { violations, ignored } = contractViolations(
      live,
      operations,
      SMOKE.contractIgnore,
    )
    // eslint-disable-next-line no-console
    console.log(
      `${label}: ${operations.operationNames.length} operations from ${sources.join(", ")}` +
        (ignored.length
          ? `\n  ignored (app is ahead of the backend, see SMOKE_CONTRACT_IGNORE):\n    ${ignored.join("\n    ")}`
          : ""),
    )
    // Guards against a source that parsed to (almost) nothing.
    expect(operations.operationNames.length).toBeGreaterThanOrEqual(minimumOperations)
    expect(violations).toEqual([])
  }

  it.each(SMOKE.mobileOperations)(
    "API-CONTRACT-01: every mobile app operation is valid against the target (%s)",
    async (source) => {
      if (source !== "released") return check("mobile", [source], 50)

      const { mobileVersions } = await gqlOk<{
        mobileVersions: Array<{ platform: string; currentSupported: number }>
      }>(`query smokeCurrentBuild { mobileVersions { platform currentSupported } }`)
      const android = mobileVersions.find((v) => v.platform === "android")
      const released = resolveReleasedMobileOperations(
        android?.currentSupported ?? Number.MAX_SAFE_INTEGER,
      )
      return check("mobile (store build)", [released], 50)
    },
  )

  it("API-CONTRACT-02: every POS operation is valid against the target", () =>
    check("pos", SMOKE.posOperations, 5))
})
