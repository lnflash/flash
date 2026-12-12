import { GridError } from "./errors"
import {
  GridAgreement,
  GridCard,
  GridCardTransaction,
  GridCreateCustomerRequest,
  GridCustomer,
  GridInternalAccount,
  GridKycLink,
  GridPage,
  GridRevealResult,
  GridSimulateResult,
} from "./types"

export type GridCardStatusUpdate = {
  status: "ACTIVE" | "FROZEN" | "CLOSED"
  substatus: string
  reason: string
}

// The contract every flow uses. `GridHttpClient` implements it against Grid; an in-memory
// test double under test/flash/unit/services/grid/ implements it for the unit tests.
export interface GridApi {
  getAgreements(): Promise<GridAgreement[] | GridError>
  createCustomer(
    req: GridCreateCustomerRequest,
    idempotencyKey: string,
  ): Promise<GridCustomer | GridError>
  getCustomer(customerId: string): Promise<GridCustomer | GridError>
  // The customers filed under one platformCustomerId (our account id). Used only to adopt the
  // customer a create refused with 409 because it already exists.
  listCustomersByPlatformId(
    platformCustomerId: string,
  ): Promise<GridPage<GridCustomer> | GridError>
  createKycLink(customerId: string): Promise<GridKycLink | GridError>
  listInternalAccounts(args: {
    customerId: string
  }): Promise<GridPage<GridInternalAccount> | GridError>
  createCard(
    args: { customerId: string; fundingSource: string },
    idempotencyKey: string,
  ): Promise<GridCard | GridError>
  getCard(cardId: string): Promise<GridCard | GridError>
  // The customer's cards, newest first. Used only to recover a stale issue reservation, so
  // a reservation is never re-posted while the customer already holds a live card.
  listCards(args: {
    customerId: string
    limit: number
  }): Promise<GridPage<GridCard> | GridError>
  updateCardStatus(
    cardId: string,
    update: GridCardStatusUpdate,
  ): Promise<GridCard | GridError>
  revealCard(cardId: string): Promise<GridRevealResult | GridError>
  listCardTransactions(args: {
    cardId: string
    limit: number
    cursor?: string
  }): Promise<GridPage<GridCardTransaction> | GridError>
}

// `description` enters the fund request body only when given. `retry` defaults to "retry"
// (the test tool's fresh-key fund); "never" makes exactly one HTTP attempt.
export type GridFundOptions = {
  description?: string
  retry?: "retry" | "never"
}

// Sandbox only. Grid answers 404 on /sandbox/* with a production key.
export interface GridSandboxApi {
  fundInternalAccount(
    accountId: string,
    amountCents: number,
    idempotencyKey: string,
    options?: GridFundOptions,
  ): Promise<GridInternalAccount | GridError>
  simulateAuthorization(
    cardId: string,
    args: { amountCents: number; descriptor: string; mcc: string },
  ): Promise<GridSimulateResult | GridError>
}
