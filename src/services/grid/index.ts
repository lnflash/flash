import { GridConfig } from "@config"
import { wrapAsyncFunctionsToRunInSpan } from "@services/tracing"

import { GridApi, GridSandboxApi } from "./api"
import { GridHttpClient } from "./client"

export * from "./api"

type GridClientApi = GridApi & GridSandboxApi

// Plain async functions over one client, so the span wrapper (which walks own keys) sees every
// method; a class instance keeps its methods on the prototype.
const traced = (client: GridHttpClient): GridClientApi =>
  wrapAsyncFunctionsToRunInSpan({
    namespace: "services.grid",
    fns: {
      getAgreements: async () => client.getAgreements(),
      createCustomer: async (...args: Parameters<GridApi["createCustomer"]>) =>
        client.createCustomer(...args),
      getCustomer: async (...args: Parameters<GridApi["getCustomer"]>) =>
        client.getCustomer(...args),
      createKycLink: async (...args: Parameters<GridApi["createKycLink"]>) =>
        client.createKycLink(...args),
      listInternalAccounts: async (
        ...args: Parameters<GridApi["listInternalAccounts"]>
      ) => client.listInternalAccounts(...args),
      createCard: async (...args: Parameters<GridApi["createCard"]>) =>
        client.createCard(...args),
      getCard: async (...args: Parameters<GridApi["getCard"]>) => client.getCard(...args),
      updateCardStatus: async (...args: Parameters<GridApi["updateCardStatus"]>) =>
        client.updateCardStatus(...args),
      revealCard: async (...args: Parameters<GridApi["revealCard"]>) =>
        client.revealCard(...args),
      listCardTransactions: async (
        ...args: Parameters<GridApi["listCardTransactions"]>
      ) => client.listCardTransactions(...args),
      fundInternalAccount: async (
        ...args: Parameters<GridSandboxApi["fundInternalAccount"]>
      ) => client.fundInternalAccount(...args),
      simulateAuthorization: async (
        ...args: Parameters<GridSandboxApi["simulateAuthorization"]>
      ) => client.simulateAuthorization(...args),
    },
  })

let client: GridClientApi | undefined

const processClient = (): GridClientApi =>
  (client ??= traced(
    new GridHttpClient({
      baseUrl: GridConfig.baseUrl,
      clientId: GridConfig.clientId,
      clientSecret: GridConfig.clientSecret,
      timeoutMs: GridConfig.timeoutMs,
    }),
  ))

// The one backend: the HTTP client, process wide.
export const gridApi = (): GridApi => processClient()

// Sandbox tools exist only when the card is on AND sandbox tools are on. With a production
// key the provider answers 404 on these paths anyway (PLAN section 3).
export const sandboxToolsOn = (config: Pick<GridConfig, "enabled" | "sandboxTools">) =>
  config.enabled === true && config.sandboxTools === true

export const gridSandboxTools = (): GridSandboxApi | undefined =>
  sandboxToolsOn(GridConfig) ? processClient() : undefined
