// The mod's side of the phone inbox (the host decides what to offer: packages/remote/src/mod-inbox.ts).
// Pure helpers only; the poll itself lives in register.tsx, where the engine is.

/**
 * Whether a phone prompt goes into the running main turn (`wait: false`) rather than after it. Only a prompt the
 * host marked `steer` and dated `sentAt` (when the person sent it, on this computer's clock), and only into the
 * turn that already ran then: when that turn ended and someone started another before the mod read the offer,
 * the message was not meant for it and goes after it as an ordinary submit. An undated offer never steers.
 * `turn`: when the main turn the mod saw start began, or null with none running.
 */
export function steersTurn(offer: { steer?: unknown; sentAt?: unknown }, turn: number | null): boolean {
  return offer.steer === true && typeof offer.sentAt === 'number' && Number.isFinite(offer.sentAt) && turn !== null && turn <= offer.sentAt
}

/**
 * Whether the phone's Stop stops the main turn running now. Only a turn that already ran when the host received
 * the Stop (`sentAt`, on this computer's clock): when that turn ended and another started before the mod claimed
 * the offer, the Stop was not meant for it, and the mod reports no turn. An undated offer (a host that predates
 * `sentAt`) stops what runs, as before; a malformed date stops nothing.
 * `turn`: when the main turn the mod saw start began, or null with none running.
 */
export function stopsTurn(offer: { sentAt?: unknown }, turn: number | null): boolean {
  if (turn === null) return false
  if (offer.sentAt === undefined) return true
  return typeof offer.sentAt === 'number' && Number.isFinite(offer.sentAt) && turn <= offer.sentAt
}
