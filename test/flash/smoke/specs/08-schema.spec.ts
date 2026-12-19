import { GraphQLSchema } from "graphql"

import { gqlOk } from "../client"
import { SMOKE, describeDeployed } from "../config"
import { fetchLiveSchema, loadExpectedSchema, schemaRegressions } from "../schema"

// API-SCHEMA: the schema the target serves on its public route matches the
// schema this checkout expects. The public route is ingress -> oathkeeper ->
// Apollo router, and the router serves the supergraph file shipped in the
// chart, so this is the check that catches an API release whose chart still
// carries an older supergraph (new fields then fail for every client even
// though the API pod itself is healthy).
describeDeployed("API schema", () => {
  let live: GraphQLSchema
  let expected: GraphQLSchema

  beforeAll(async () => {
    live = await fetchLiveSchema()
    expected = await loadExpectedSchema(SMOKE.expectedSchema)
  })

  it("API-SCHEMA-01: introspection is served and has the three root types", () => {
    expect(live.getQueryType()?.name).toBe("Query")
    expect(live.getMutationType()?.name).toBe("Mutation")
    expect(live.getSubscriptionType()?.name).toBe("Subscription")
  })

  it("API-SCHEMA-02: nothing in the expected schema is missing from the target", async () => {
    // Say which build answered, so a mismatch can be told apart from "the
    // suite was run from a checkout newer than what is deployed".
    const { globals } = await gqlOk<{
      globals: {
        buildInformation: { commitHash: string | null; helmRevision: number | null }
      }
    }>(
      `query smokeBuildInfo { globals { buildInformation { commitHash helmRevision } } }`,
    )
    // eslint-disable-next-line no-console
    console.log(
      `target build: commit=${globals.buildInformation.commitHash} helmRevision=${globals.buildInformation.helmRevision}; expected schema: ${SMOKE.expectedSchema}`,
    )

    expect(schemaRegressions(expected, live)).toEqual([])
  })

  it("API-SCHEMA-03: the target serves nothing beyond the expected schema", () => {
    const extras = schemaRegressions(live, expected)
    if (extras.length && !SMOKE.schemaStrict) {
      // Normal when the target runs a build newer than this checkout.
      // eslint-disable-next-line no-console
      console.log(
        `target serves ${extras.length} item(s) the expected schema lacks (SMOKE_SCHEMA_STRICT=true to fail on this):\n  ${extras.join("\n  ")}`,
      )
    }
    expect(SMOKE.schemaStrict ? extras : []).toEqual([])
  })
})
