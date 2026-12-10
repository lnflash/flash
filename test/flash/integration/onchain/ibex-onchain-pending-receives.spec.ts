// ENG-925: the two guarantees of the pending on-chain receive store that only
// a real Mongo (unique index, atomic updates) can prove.
import { IbexOnChainPendingReceive } from "@services/mongoose/schema"
import { IbexOnChainPendingReceivesRepository } from "@services/mongoose/ibex-onchain-pending-receives"

const WALLET = "77777777-7777-4777-8777-777777777777"

const receive = (status: string, final: boolean) => ({
  ibexTransactionId: "eng925-integration-tx",
  walletId: WALLET,
  walletCurrency: "USDT",
  amount: 12.5,
  amountSat: 20_000,
  status,
  final,
})

describe("IbexOnChainPendingReceivesRepository on Mongo (ENG-925)", () => {
  beforeAll(async () => {
    await IbexOnChainPendingReceive.syncIndexes()
  })

  beforeEach(async () => {
    await IbexOnChainPendingReceive.deleteMany({})
  })

  afterAll(async () => {
    await IbexOnChainPendingReceive.deleteMany({})
  })

  it("never reopens a final record when an open status arrives late", async () => {
    const repo = IbexOnChainPendingReceivesRepository()

    const opened = await repo.upsert(receive("MEMPOOL", false))
    if (opened instanceof Error) throw opened
    expect(await repo.listOpenByWalletIds({ walletIds: [WALLET] })).toHaveLength(1)

    const confirmed = await repo.upsert(receive("CONFIRMED", true))
    if (confirmed instanceof Error) throw confirmed

    const late = await repo.upsert(receive("MEMPOOL", false))
    expect(late).toEqual({ notApplied: true })

    expect(await repo.listOpenByWalletIds({ walletIds: [WALLET] })).toEqual([])
    const docs = await IbexOnChainPendingReceive.find({
      ibexTransactionId: "eng925-integration-tx",
    }).lean()
    expect(docs).toHaveLength(1)
    expect(docs[0]).toMatchObject({ final: true, status: "CONFIRMED" })
  })

  it("keeps one record when two open deliveries race", async () => {
    const repo = IbexOnChainPendingReceivesRepository()
    const results = await Promise.all([
      repo.upsert(receive("MEMPOOL", false)),
      repo.upsert(receive("MEMPOOL", false)),
    ])
    for (const result of results) if (result instanceof Error) throw result
    expect(
      await IbexOnChainPendingReceive.countDocuments({
        ibexTransactionId: "eng925-integration-tx",
      }),
    ).toBe(1)
  })

  it("lets exactly one of several concurrent push claims win", async () => {
    const repo = IbexOnChainPendingReceivesRepository()
    const opened = await repo.upsert(receive("MEMPOOL", false))
    if (opened instanceof Error) throw opened

    const claims = await Promise.all(
      Array.from({ length: 5 }, () =>
        repo.claimPush({ ibexTransactionId: "eng925-integration-tx", kind: "pending" }),
      ),
    )
    expect(claims.filter((claim) => claim === true)).toHaveLength(1)
    expect(claims.filter((claim) => claim === false)).toHaveLength(4)
  })
})
