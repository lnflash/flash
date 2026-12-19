import { execFileSync } from "child_process"
import { readFileSync } from "fs"
import path from "path"

import {
  DocumentNode,
  GraphQLSchema,
  Kind,
  NoUnusedFragmentsRule,
  NoUnusedVariablesRule,
  buildClientSchema,
  buildSchema,
  findBreakingChanges,
  getIntrospectionQuery,
  IntrospectionQuery,
  parse,
  specifiedRules,
  validate,
  visit,
} from "graphql"

import { gqlOk } from "./client"

const REPO_ROOT = path.resolve(__dirname, "../../..")

const isUrl = (source: string): boolean => /^https?:\/\//.test(source)

// Reads a local file (relative paths resolve from the repo root) or fetches an
// http(s) URL. Used for the expected schema and the client operation files.
export const loadText = async (source: string): Promise<string> => {
  if (!isUrl(source)) {
    return readFileSync(path.resolve(REPO_ROOT, source), "utf8")
  }
  const res = await fetch(source, { signal: AbortSignal.timeout(30000) })
  if (!res.ok) throw new Error(`could not fetch ${source}: HTTP ${res.status}`)
  return res.text()
}

// The schema the target actually serves, through the same public route the
// apps use (ingress -> oathkeeper -> router). That route serves the supergraph
// shipped in the chart, not the API pod's own schema, so this is what catches
// an API image deployed with a stale supergraph.
export const fetchLiveSchema = async (): Promise<GraphQLSchema> => {
  const data = await gqlOk<IntrospectionQuery>(getIntrospectionQuery())
  return buildClientSchema(data)
}

export const loadExpectedSchema = async (source: string): Promise<GraphQLSchema> =>
  buildSchema(await loadText(source), { assumeValidSDL: true })

// Federation plumbing the router adds or hides; never part of the contract.
const isFederationNoise = (description: string): boolean =>
  /\b(join__|link__|core__)\w+|\b(_Service|_Entity|_Any|_entities|_service)\b/.test(
    description,
  ) ||
  /: (link|core|key|shareable|external|requires|provides|tag|inaccessible|override|extends|composeDirective|interfaceObject) was removed/.test(
    description,
  )

// Directives that belong to the GraphQL spec or library rather than to Flash.
// Which of them a server lists depends on its graphql-js and router versions
// (the first live run showed `oneOf` only locally and `defer` only on the
// router), so a difference there is not a change to the API.
const BUILT_IN_DIRECTIVES =
  /^DIRECTIVE_\w+: (oneOf|defer|stream|specifiedBy|deprecated|skip|include) /

// Everything `from` offers that `to` does not: removed types, fields, enum
// values and arguments, changed field types, arguments that became required.
export const schemaRegressions = (from: GraphQLSchema, to: GraphQLSchema): string[] =>
  findBreakingChanges(from, to)
    .map((change) => `${change.type}: ${change.description}`)
    .filter((line) => !isFederationNoise(line) && !BUILT_IN_DIRECTIVES.test(line))

// Pulls the bodies of gql`...` template literals out of a TypeScript source.
const extractGqlTemplates = (source: string): string =>
  Array.from(source.matchAll(/gql`([^`]*)`/g))
    .map((m) => m[1].replace(/\$\{[^}]*\}/g, ""))
    .join("\n")

// Drops client-only (`@client`) fields, which the apps resolve locally and
// never send, then prunes whatever is left empty by that.
const stripClientFields = (doc: DocumentNode): DocumentNode => {
  const stripped = visit(doc, {
    Field: {
      enter: (node) =>
        node.directives?.some((d) => d.name.value === "client") ? null : undefined,
      leave: (node) =>
        node.selectionSet && node.selectionSet.selections.length === 0 ? null : undefined,
    },
    InlineFragment: {
      leave: (node) => (node.selectionSet.selections.length === 0 ? null : undefined),
    },
  })
  return {
    ...stripped,
    definitions: stripped.definitions.filter(
      (d) =>
        (d.kind !== Kind.OPERATION_DEFINITION && d.kind !== Kind.FRAGMENT_DEFINITION) ||
        d.selectionSet.selections.length > 0,
    ),
  }
}

export type ClientOperations = { document: DocumentNode; operationNames: string[] }

// Loads the GraphQL operations a client app ships: `.gql`/`.graphql` documents
// as they are, TypeScript sources through their gql`` templates.
export const loadClientOperations = async (
  sources: string[],
): Promise<ClientOperations> => {
  const texts = await Promise.all(
    sources.map(async (source) => {
      const text = await loadText(source)
      return /\.tsx?$/.test(source) ? extractGqlTemplates(text) : text
    }),
  )
  const document = stripClientFields(parse(texts.join("\n")))
  const operationNames = document.definitions.flatMap((d) =>
    d.kind === Kind.OPERATION_DEFINITION ? [d.name?.value ?? "(anonymous)"] : [],
  )
  return { document, operationNames }
}

const MOBILE_REPO = "lnflash/flash-mobile"

// The mobile build users actually run: the newest Android release tag
// (android/v<version>-<build>) whose build number is not above the one the
// target advertises as current. Falls back to the newest tag when the target
// advertises something older than every tag.
export const resolveReleasedMobileOperations = (currentAndroidBuild: number): string => {
  // git rather than the GitHub API: no token and no per-IP rate limit, which
  // shared CI runners exhaust.
  let refs: string
  try {
    refs = execFileSync(
      "git",
      [
        "ls-remote",
        "--tags",
        "--refs",
        `https://github.com/${MOBILE_REPO}.git`,
        "android/v*",
      ],
      { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "pipe"] },
    )
  } catch (err) {
    throw new Error(
      `could not list ${MOBILE_REPO} release tags (${
        err instanceof Error ? err.message.split("\n")[0] : err
      }); set SMOKE_MOBILE_OPERATIONS to explicit files or URLs to skip this lookup`,
    )
  }

  const tags = Array.from(refs.matchAll(/refs\/tags\/(android\/v[\d.]+-(\d+))$/gm)).map(
    (match) => ({ tag: match[1], build: Number(match[2]) }),
  )
  if (tags.length === 0)
    throw new Error(`no android release tags found in ${MOBILE_REPO}`)

  tags.sort((a, b) => b.build - a.build)
  const released = tags.find((t) => t.build <= currentAndroidBuild) ?? tags[0]
  return `https://raw.githubusercontent.com/${MOBILE_REPO}/${released.tag}/app/graphql/generated.gql`
}

// Stripping client-only fields can orphan a fragment or a variable; that says
// nothing about the server, so those two rules are left out.
const contractRules = specifiedRules.filter(
  (rule) => rule !== NoUnusedFragmentsRule && rule !== NoUnusedVariablesRule,
)

// Validation errors for the operations a client sends, against the schema the
// target serves: any entry means the app would get a hard error from the API.
export const contractViolations = (
  schema: GraphQLSchema,
  { document }: ClientOperations,
  ignore: string[] = [],
): { violations: string[]; ignored: string[] } => {
  const all = validate(schema, document, contractRules).map((error) => {
    const line = error.locations?.[0]?.line
    return line ? `${error.message} (line ${line})` : error.message
  })
  const isIgnored = (message: string) => ignore.some((needle) => message.includes(needle))
  return {
    violations: all.filter((m) => !isIgnored(m)),
    ignored: all.filter(isIgnored),
  }
}
