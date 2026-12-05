import { GT } from "@graphql/index"

import { OnChainNetwork as DomainOnChainNetwork } from "@domain/wallets"

const OnChainNetwork = GT.Enum({
  name: "OnChainNetwork",
  description:
    "What an on-chain payment moved on. USDT names the asset: the transaction list does not say which chain a USDT payment used.",
  values: {
    BITCOIN: { value: DomainOnChainNetwork.Bitcoin },
    TAPROOT: { value: DomainOnChainNetwork.Taproot },
    USDT: { value: DomainOnChainNetwork.Usdt },
  },
})

export default OnChainNetwork
