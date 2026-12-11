import { GridConfig } from "@config"
import { wrapAsyncFunctionsToRunInSpan, wrapAsyncToRunInSpan } from "@services/tracing"

import { GridApi, GridSandboxApi } from "./api"
import { GridHttpClient } from "./client"

export * from "./api"

type GridClientApi = GridApi & GridSandboxApi

const NAMESPACE = "services.grid"

// The span wrapper turns every key of a function's first argument into a span attribute
// (tracing.ts resolveFunctionSpanOptions), and spans leave the server. The customer request
// carries the legal name, email, birth date and identifier, so it is never a first
// argument: the traced function takes the idempotency key first (an account id only) and
// the request second, which the wrapper does not read.
export const tracedCreateCustomer = (
  client: Pick<GridApi, "createCustomer">,
): GridApi["createCustomer"] => {
  const traced = wrapAsyncToRunInSpan({
    namespace: NAMESPACE,
    fnName: "createCustomer",
    fn: async (
      idempotencyKey: string,
      request: Parameters<GridApi["createCustomer"]>[0],
    ) => client.createCustomer(request, idempotencyKey),
  })
  return (request, idempotencyKey) => traced(idempotencyKey, request)
}

// Plain async functions over one client, so the span wrapper (which walks own keys) sees every
// method; a class instance keeps its methods on the prototype. Every other method's first
// argument is an id or an object of ids, except listCardTransactions, whose first argument
// also carries the page size and the provider's opaque page cursor, so the cursor appears in
// span attributes. That is acceptable; app/virtual-card/purchases.ts says why.
export const traced = (client: GridApi & GridSandboxApi): GridClientApi => ({
  ...wrapAsyncFunctionsToRunInSpan({
    namespace: NAMESPACE,
    fns: {
      getAgreements: async () => client.getAgreements(),
      getCustomer: async (...args: Parameters<GridApi["getCustomer"]>) =>
        client.getCustomer(...args),
      listCustomersByPlatformId: async (
        ...args: Parameters<GridApi["listCustomersByPlatformId"]>
      ) => client.listCustomersByPlatformId(...args),
      createKycLink: async (...args: Parameters<GridApi["createKycLink"]>) =>
        client.createKycLink(...args),
      listInternalAccounts: async (
        ...args: Parameters<GridApi["listInternalAccounts"]>
      ) => client.listInternalAccounts(...args),
      createCard: async (...args: Parameters<GridApi["createCard"]>) =>
        client.createCard(...args),
      getCard: async (...args: Parameters<GridApi["getCard"]>) => client.getCard(...args),
      listCards: async (...args: Parameters<GridApi["listCards"]>) =>
        client.listCards(...args),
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
  }),
  createCustomer: tracedCreateCustomer(client),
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
