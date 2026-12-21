jest.mock("@config", () => ({
  BridgeConfig: {
    developerFeePercent: 2,
    developerFeeMaxUsd: 100,
    timeoutMs: 10_000,
    withdrawalFeeEstimate: {
      bridgeFixedFeePercent: 0.6,
      usdtTransferGasLimit: 65_000,
      gasPriceBufferMultiplier: 1.5,
      ethereumGasRpcUrls: [
        "https://ethereum-rpc.publicnode.com",
        "https://eth.llamarpc.com",
        "https://cloudflare-eth.com",
      ],
      ethUsdPriceUrl: "https://prices.example.invalid/eth-usd",
      timeoutMs: 1_500,
      cacheTtlMs: 45_000,
      fallbackGasPriceGwei: 30,
      ethUsdFallback: 3000,
    },
  },
}))

import * as EthereumGasEstimate from "@services/bridge/ethereum-gas-estimate"
import {
  capDeveloperFeeUsd,
  computeCustomerFeeEstimateFromGasMarket,
  computePendingAmountEstimates,
  virtualAccountFeeFields,
  resolveWithdrawalCustomerFeeEstimate,
  presentBridgeWithdrawal,
  receiptFeesFromTransfer,
} from "@services/bridge/withdrawal-fees"

const feeConfig = {
  bridgeFixedFeePercent: 0.6,
  usdtTransferGasLimit: 65_000,
  gasPriceBufferMultiplier: 1.5,
  ethereumGasRpcUrls: [
    "https://ethereum-rpc.publicnode.com",
    "https://eth.llamarpc.com",
    "https://cloudflare-eth.com",
  ],
  ethUsdPriceUrl: "https://prices.example.invalid/eth-usd",
  timeoutMs: 1_500,
  cacheTtlMs: 45_000,
  fallbackGasPriceGwei: 30,
  ethUsdFallback: 3000,
}

describe("bridge withdrawal fees", () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it("computes customer fee as flash fee + bridge fee + buffered gas", () => {
    const estimate = computeCustomerFeeEstimateFromGasMarket({
      amount: "50.00",
      gasMarket: { gasPriceGwei: 20, ethUsd: 3000 },
      config: feeConfig,
      developerFeePercent: 2,
    })

    expect(estimate.flashFeePercent).toBe("2")
    expect(estimate.flashFee).toBe("1.00")
    expect(estimate.estimatedBridgeFeePercent).toBe("0.6")
    expect(estimate.estimatedBridgeFee).toBe("0.30")
    expect(estimate.estimatedGasBuffer).toBe("5.85")
    expect(estimate.estimatedCustomerFee).toBe("7.15")
  })

  it("resolves estimates using configured gas-market sources and cache settings", async () => {
    const gasMarketSpy = jest
      .spyOn(EthereumGasEstimate, "fetchEthereumGasMarketSnapshot")
      .mockResolvedValue({ gasPriceGwei: 20, ethUsd: 3000 })

    const estimate = await resolveWithdrawalCustomerFeeEstimate("50.00")

    expect(gasMarketSpy).toHaveBeenCalledWith({
      rpcUrls: feeConfig.ethereumGasRpcUrls,
      timeoutMs: feeConfig.timeoutMs,
      fallbackGasPriceGwei: feeConfig.fallbackGasPriceGwei,
      ethUsdFallback: feeConfig.ethUsdFallback,
      ethUsdPriceUrl: feeConfig.ethUsdPriceUrl,
      cacheTtlMs: feeConfig.cacheTtlMs,
    })
    expect(estimate.estimatedCustomerFee).toBe("7.15")
  })

  it("computes pending subtotal and final amount from estimated customer fee", () => {
    expect(computePendingAmountEstimates("50.00", "7.15")).toEqual({
      subtotalAmount: "42.85",
      finalAmount: "42.85",
    })
  })

  it("merges fee estimates on mongoose documents without losing core fields", () => {
    const mongooseDoc = {
      amount: "50.00",
      currency: "usdt",
      externalAccountId: "ext-1",
      status: "pending",
      createdAt: new Date("2026-06-11T00:00:00.000Z"),
      toObject: () => ({
        _id: { toString: () => "w-mongo" },
        amount: "50.00",
        currency: "usdt",
        externalAccountId: "ext-1",
        status: "pending",
        createdAt: new Date("2026-06-11T00:00:00.000Z"),
      }),
    }

    const pending = presentBridgeWithdrawal(mongooseDoc, {
      flashFeePercent: "2",
      flashFee: "1.00",
      estimatedBridgeFeePercent: "0.6",
      estimatedBridgeFee: "0.30",
      estimatedGasBuffer: "5.85",
      estimatedCustomerFee: "7.15",
    })

    expect(pending.id).toBe("w-mongo")
    expect(pending.amount).toBe("50.00")
    expect(pending.currency).toBe("usdt")
    expect(pending.estimatedCustomerFee).toBe("7.15")
    expect(pending.subtotalAmount).toBe("42.85")
  })

  it("fills missing legacy fee fields when a fresh estimate is provided", () => {
    const pending = presentBridgeWithdrawal(
      {
        id: "w-legacy",
        amount: "50.00",
        currency: "usdt",
        externalAccountId: "ext-1",
        status: "pending",
        createdAt: "2026-06-11T00:00:00.000Z",
      },
      {
        flashFeePercent: "2",
        flashFee: "1.00",
        estimatedBridgeFeePercent: "0.6",
        estimatedBridgeFee: "0.30",
        estimatedGasBuffer: "5.85",
        estimatedCustomerFee: "7.15",
      },
    )

    expect(pending.estimatedBridgeFeePercent).toBe("0.6")
    expect(pending.estimatedGasBuffer).toBe("5.85")
    expect(pending.estimatedCustomerFee).toBe("7.15")
    expect(pending.subtotalAmount).toBe("42.85")
  })

  it("exposes pending amount estimates until Bridge receipt fees are stored", () => {
    const pending = presentBridgeWithdrawal({
      id: "w-1",
      amount: "50.00",
      currency: "usdt",
      externalAccountId: "ext-1",
      status: "pending",
      flashFeePercent: "2",
      flashFee: "1.00",
      estimatedBridgeFeePercent: "0.6",
      estimatedBridgeFee: "0.30",
      estimatedGasBuffer: "5.85",
      estimatedCustomerFee: "7.15",
      createdAt: "2026-06-11T00:00:00.000Z",
    })

    expect(pending.flashFeeIsEstimate).toBe(true)
    expect(pending.flashFee).toBe("1.00")
    expect(pending.estimatedCustomerFee).toBe("7.15")
    expect(pending.subtotalAmount).toBe("42.85")
    expect(pending.finalAmount).toBe("42.85")
  })

  it("uses receipt amounts once Bridge fees are available", () => {
    const submitted = presentBridgeWithdrawal({
      id: "w-1",
      amount: "49.00",
      currency: "usd",
      externalAccountId: "ext-1",
      status: "submitted",
      flashFeePercent: "2",
      flashFee: "1.00",
      estimatedBridgeFeePercent: "0.6",
      estimatedBridgeFee: "0.30",
      estimatedGasBuffer: "5.85",
      estimatedCustomerFee: "7.15",
      bridgeDeveloperFee: "0.30",
      bridgeExchangeFee: "0.10",
      subtotalAmount: "48.90",
      finalAmount: "48.90",
      bridgeTransferId: "tr-1",
      createdAt: "2026-06-11T00:00:00.000Z",
    })

    expect(submitted.flashFeeIsEstimate).toBe(false)
    expect(submitted.subtotalAmount).toBe("48.90")
    expect(submitted.finalAmount).toBe("48.90")
  })

  it("maps Bridge transfer receipt fields", () => {
    expect(
      receiptFeesFromTransfer({
        developer_fee: "0.30",
        exchange_fee: "0.10",
        subtotal_amount: "48.90",
        final_amount: "48.90",
      }),
    ).toEqual({
      bridgeDeveloperFee: "0.30",
      bridgeExchangeFee: "0.10",
      subtotalAmount: "48.90",
      finalAmount: "48.90",
    })
  })
})

describe("Flash developer fee cap ($100)", () => {
  it("keeps 2% below the cap", () => {
    const estimate = computeCustomerFeeEstimateFromGasMarket({
      amount: "1000.00",
      gasMarket: { gasPriceGwei: 20, ethUsd: 3000 },
      config: feeConfig,
    })
    expect(estimate.flashFee).toBe("20.00")
  })

  it("stops at the cap on a large withdrawal", () => {
    const estimate = computeCustomerFeeEstimateFromGasMarket({
      amount: "100000.00",
      gasMarket: { gasPriceGwei: 20, ethUsd: 3000 },
      config: feeConfig,
    })
    // 2% would be $2,000; capped at $100. Bridge's own fee is untouched.
    expect(estimate.flashFee).toBe("100.00")
    expect(estimate.estimatedBridgeFee).toBe("600.00")
    expect(parseFloat(estimate.estimatedCustomerFee)).toBeCloseTo(
      100 + 600 + parseFloat(estimate.estimatedGasBuffer),
      2,
    )
  })

  it("pays exactly the cap at $5,000", () => {
    expect(capDeveloperFeeUsd(100, 100)).toBe(100)
  })

  it("leaves the fee alone with no or a bad cap", () => {
    expect(capDeveloperFeeUsd(2000, undefined)).toBe(2000)
    expect(capDeveloperFeeUsd(2000, NaN)).toBe(2000)
    expect(capDeveloperFeeUsd(2000, -1)).toBe(2000)
  })

  it("keeps plain developer_fee_percent on virtual accounts until the switch is on", () => {
    expect(virtualAccountFeeFields()).toEqual({ developer_fee_percent: "2" })
  })

  it("sends Bridge fee_config with maximum_fee when the switch is on", () => {
    expect(virtualAccountFeeFields({ virtualAccountFeeCap: true })).toEqual({
      fee_config: { source: { fee_percent: "2", maximum_fee: "100.00" } },
    })
  })
})
