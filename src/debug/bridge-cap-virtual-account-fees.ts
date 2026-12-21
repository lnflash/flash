/**
 * Moves every existing Bridge virtual account onto the capped deposit fee
 * (fee_config: same percent, maximum_fee = bridge.developerFeeMaxUsd).
 * New accounts get it at creation once `bridge.virtualAccountFeeCap` is true;
 * accounts created before that keep the uncapped developer_fee_percent until
 * this runs.
 *
 * Bridge's fee_config is a beta Bridge must enable for our developer account
 * first; until then every PUT here fails and nothing changes.
 *
 * Dry run by default (prints what it would send). Pass --apply to write.
 *
 * . ./.envrc && yarn ts-node --files -r tsconfig-paths/register \
 *   src/debug/bridge-cap-virtual-account-fees.ts [--apply]
 *
 * Undo: run with --revert --apply to put back the plain developer_fee_percent.
 */

import mongoose from "mongoose"

import { BridgeConfig } from "@config"
import { BridgeCustomerId, BridgeVirtualAccountId } from "@domain/primitives/bridge"
import BridgeApiClient from "@services/bridge/client"
import { virtualAccountFeeFields } from "@services/bridge/withdrawal-fees"
import { setupMongoConnection } from "@services/mongodb"
import { AccountsRepository } from "@services/mongoose"
import { BridgeVirtualAccount } from "@services/mongoose/schema"

const apply = process.argv.includes("--apply")
const revert = process.argv.includes("--revert")

const run = async () => {
  await setupMongoConnection()

  const fees = revert
    ? { developer_fee_percent: String(BridgeConfig.developerFeePercent) }
    : virtualAccountFeeFields({ virtualAccountFeeCap: true })
  console.log(`${apply ? "APPLY" : "DRY RUN"}: sending`, JSON.stringify(fees))

  let ok = 0
  let failed = 0
  for await (const va of BridgeVirtualAccount.find({}).cursor()) {
    const account = await AccountsRepository().findById(va.accountId as AccountId)
    if (account instanceof Error || !account.bridgeCustomerId) {
      console.error(`skip ${va.bridgeVirtualAccountId}: no Bridge customer`)
      failed++
      continue
    }
    if (!apply) {
      console.log(`would update ${va.bridgeVirtualAccountId}`)
      ok++
      continue
    }
    try {
      await BridgeApiClient.updateVirtualAccountFees(
        account.bridgeCustomerId as BridgeCustomerId,
        va.bridgeVirtualAccountId as BridgeVirtualAccountId,
        fees,
      )
      console.log(`updated ${va.bridgeVirtualAccountId}`)
      ok++
    } catch (error) {
      console.error(`failed ${va.bridgeVirtualAccountId}`, error)
      failed++
    }
  }

  console.log({ ok, failed })
  return mongoose.connection.close()
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
