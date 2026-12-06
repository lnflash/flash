# Resolving a USDT send in Checking

On the shared Flash TEST staff dashboard, **USDT Send Support** is in the dashboard menu for Accounts Managers and System Managers. Use the customer's **Reference** from their Flash Mobile receipt to find a specific send. Leave the box empty to see receipts in Checking.

1. Open the receipt. Check its reference, amount, fee and total.
2. Choose **Verify settlement**. Flash checks the signed IBEX notification for this send, both sides of the approved funding invoice, the provider payout and the finalized Ethereum transfer to the approved address.
3. When the status reads **Sent**, give the customer the original receipt reference. Refreshing that receipt shows the settled status.

If Flash asks for a signed delivery, use **Use signed delivery** only with the original IBEX organization notification body and the three signature headers. Preserve the body exactly. A verified copy supplied by the provider or captured by Flash can be used. A customer-supplied transaction hash, explorer screenshot, matching amount or unverified provider message is insufficient. If the signed evidence is unavailable or contradictory, leave the receipt in Checking and escalate with its reference. Never initiate a replacement send or a refund from this flow.

Each successful resolution records the authenticated staff identity, time, notification reference, provider read-back digest and finalized block on the original send. Reopening or repeating the action reports the stored state. A concurrent refund, conflicting notification or worker update invalidates an earlier verification.

On TEST, **Staff receipts** shows the real TEST send ledger. Choose **TEST replay** to practice on the isolated copy of the funded payment. The replay preserves its receipt number and uses the original payment evidence. Resolving it records the staff action on the replay copy.
