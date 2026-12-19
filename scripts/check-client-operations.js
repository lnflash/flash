#!/usr/bin/env node
// Would the schema in this checkout still accept every operation the Flash
// mobile app sends?
//
// The app (lnflash/flash-mobile) commits its operations in
// app/graphql/generated.gql. This script validates them against
// src/graphql/public/schema.graphql, so a backend change that removes or
// retypes something the app uses fails here, before it is merged, instead of
// surfacing as a broken screen.
//
// Two app files are layered on top of the server schema first:
//   * local-schema.gql: fields the app resolves on the device (@client).
//   * unreleased-schema.graphql: server fields the app already uses behind a
//     runtime gate while the backend change is still in review. Definitions
//     this checkout already has are skipped, so the backend pull request that
//     adds them passes too.
//
// Usage: node scripts/check-client-operations.js [ref]
//   ref is a branch, tag or commit of lnflash/flash-mobile (default: main).
//
// Exit codes: 0 valid, 1 an operation is invalid, 2 the app repository could
// not be read. A read failure and an invalid operation must never look alike.

const fs = require("fs")
const path = require("path")

const {
  buildSchema,
  extendSchema,
  parse,
  validate,
  specifiedRules,
  NoUnusedFragmentsRule,
  Kind,
  isInterfaceType,
} = require("graphql")

const APP_REPO = "lnflash/flash-mobile"
const SCHEMA = path.join(__dirname, "../src/graphql/public/schema.graphql")
const REF_PATTERN = /^[\w./-]{1,100}$/

// Directives Apollo Client understands that no server defines.
const CLIENT_DIRECTIVES = `
  directive @client(always: Boolean) on FIELD | FRAGMENT_DEFINITION | INLINE_FRAGMENT
  directive @export(as: String!) on FIELD
  directive @connection(key: String!, filter: [String!]) on FIELD
`

class ReadError extends Error {}

const fetchAppFile = async (ref, file, { optional = false } = {}) => {
  const url = `https://raw.githubusercontent.com/${APP_REPO}/${ref}/${file}`
  let response
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(30000) })
  } catch (err) {
    throw new ReadError(`could not reach ${url}: ${err.message}`)
  }
  if (response.status === 404 && optional) return undefined
  if (!response.ok) throw new ReadError(`${url} answered HTTP ${response.status}`)
  return response.text()
}

const members = (def) => [...(def.fields || []), ...(def.values || [])]

// Drops whatever `schema` already defines from an SDL document of new types
// and extensions, so layering it on cannot collide.
const withoutExisting = (schema, document) => {
  const definitions = []
  for (const def of document.definitions) {
    const existing = def.name && schema.getType(def.name.value)
    if (!existing) {
      definitions.push(def)
    } else if (def.kind.endsWith("Extension")) {
      const have = new Set()
      if (typeof existing.getFields === "function") {
        Object.keys(existing.getFields()).forEach((name) => have.add(name))
      }
      if (typeof existing.getValues === "function") {
        existing.getValues().forEach((value) => have.add(value.name))
      }
      const fresh = members(def).filter((m) => !have.has(m.name.value))
      if (fresh.length > 0) {
        const key = def.fields ? "fields" : "values"
        // The app's tooling accepts `extend type X` where X is an interface;
        // graphql-js does not, so name the extension after what X really is.
        const kind =
          def.kind === Kind.OBJECT_TYPE_EXTENSION && isInterfaceType(existing)
            ? Kind.INTERFACE_TYPE_EXTENSION
            : def.kind
        definitions.push({ ...def, kind, [key]: fresh })
      }
    }
  }
  return { kind: Kind.DOCUMENT, definitions }
}

const layer = (schema, sdl) => {
  const document = withoutExisting(schema, parse(sdl))
  return document.definitions.length > 0 ? extendSchema(schema, document) : schema
}

const main = async () => {
  const ref = process.argv[2] || "main"
  if (!REF_PATTERN.test(ref) || ref.includes("..")) {
    console.error(`"${ref}" is not a usable ${APP_REPO} ref`)
    return 1
  }

  const [operations, localSchema, unreleasedSchema] = await Promise.all([
    fetchAppFile(ref, "app/graphql/generated.gql"),
    fetchAppFile(ref, "app/graphql/local-schema.gql"),
    fetchAppFile(ref, "app/graphql/unreleased-schema.graphql", { optional: true }),
  ])

  let schema = buildSchema(fs.readFileSync(SCHEMA, "utf8"))
  schema = layer(schema, CLIENT_DIRECTIVES)
  if (unreleasedSchema) schema = layer(schema, unreleasedSchema)
  schema = layer(schema, localSchema)

  const rules = specifiedRules.filter((rule) => rule !== NoUnusedFragmentsRule)
  const errors = validate(schema, parse(operations), rules)

  if (errors.length === 0) {
    console.log(
      `Every operation in ${APP_REPO}@${ref} is valid against this schema` +
        (unreleasedSchema ? " (with the app's unreleased fields layered on)." : "."),
    )
    return 0
  }

  console.error(
    `${errors.length} problem(s): this schema would reject operations that ` +
      `${APP_REPO}@${ref} sends.\n`,
  )
  for (const error of errors) {
    const at = (error.locations || [])
      .map((l) => `generated.gql:${l.line}:${l.column}`)
      .join(", ")
    console.error(`  - ${error.message}${at ? ` (${at})` : ""}`)
  }
  console.error(
    "\nIf the change is intended, deprecate the field first and remove it only " +
      "after an app release that no longer uses it is in the stores.",
  )
  return 1
}

main().then(
  (code) => process.exit(code),
  (err) => {
    if (err instanceof ReadError) {
      console.error(
        `Could not read the app repository (not a schema problem): ${err.message}`,
      )
      process.exit(2)
    }
    console.error(err)
    process.exit(1)
  },
)
