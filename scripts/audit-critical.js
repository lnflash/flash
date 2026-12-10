#!/usr/bin/env node
// Fails on any critical advisory from `yarn audit`, except those listed in
// audit-exceptions.json. An exception stops counting on its `expires` date, so
// an accepted risk is looked at again instead of being forgotten.
// Usage: yarn audit --level critical --json | node scripts/audit-critical.js
const fs = require("fs")
const path = require("path")

const exceptionsFile = path.join(__dirname, "..", "audit-exceptions.json")
const exceptions = JSON.parse(fs.readFileSync(exceptionsFile, "utf8"))
const today = new Date().toISOString().slice(0, 10)

const active = new Map()
for (const e of exceptions) {
  if (!e.id || !e.reason || !/^\d{4}-\d{2}-\d{2}$/.test(e.expires || "")) {
    console.error(
      `audit-exceptions.json: entry needs id, reason and expires (YYYY-MM-DD): ${JSON.stringify(e)}`,
    )
    process.exit(1)
  }
  if (e.expires < today) {
    console.error(
      `Audit exception ${e.id} expired on ${e.expires}. Fix the advisory or renew the exception with a reason.`,
    )
  } else {
    active.set(e.id, e)
  }
}

const found = new Map()
let sawSummary = false
for (const line of fs.readFileSync(0, "utf8").split("\n")) {
  if (!line.trim()) continue
  let row
  try {
    row = JSON.parse(line)
  } catch {
    continue
  }
  if (row.type === "auditSummary") sawSummary = true
  if (row.type !== "auditAdvisory") continue
  const advisory = row.data.advisory
  if (advisory.severity !== "critical") continue
  const id = advisory.github_advisory_id || String(advisory.id)
  const paths = found.get(id) || { advisory, paths: new Set() }
  paths.paths.add(row.data.resolution.path)
  found.set(id, paths)
}

if (!sawSummary) {
  console.error(
    "yarn audit produced no summary (registry unreachable?). Failing rather than passing blind.",
  )
  process.exit(1)
}

let failed = false
for (const [id, { advisory, paths }] of found) {
  const status = active.has(id)
    ? `accepted until ${active.get(id).expires}`
    : "NOT ACCEPTED"
  console.log(
    `${status}: ${id} ${advisory.module_name} ${advisory.vulnerable_versions} (${advisory.title})`,
  )
  for (const p of paths) console.log(`  via ${p}`)
  if (!active.has(id)) failed = true
}
for (const id of active.keys()) {
  if (!found.has(id))
    console.log(
      `note: exception ${id} no longer matches any advisory; it can be removed.`,
    )
}
if (failed) process.exit(1)
console.log(`Critical advisories: ${found.size}, all accepted.`)
