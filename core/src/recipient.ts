/**
 * Canonical form of a payment recipient, for comparison only. EVM addresses are
 * case-insensitive (mixed case is just a checksum), so `0xAbC…` and `0xabc…` are
 * one recipient. Anything else — a Solana address, an account ID — is
 * case-sensitive and compared exactly.
 */
export function normalizeRecipient(recipient: string): string {
  const trimmed = recipient.trim();
  return /^0x[0-9a-fA-F]{40}$/.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

/**
 * Key of a per-recipient spend total in `LedgerSnapshot.recipientTotals`.
 * JSON rather than a separator: actor, resource and recipient are free text,
 * and "a|b" + "c" must not collide with "a" + "b|c".
 */
export function recipientTotalKey(actor: string, resource: string, recipient: string): string {
  return JSON.stringify([actor, resource, normalizeRecipient(recipient)]);
}

/** Key of a spend total in `LedgerSnapshot.actorResourceTotals`. */
export function actorResourceKey(actor: string, resource: string): string {
  return JSON.stringify([actor, resource]);
}
