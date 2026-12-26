import { createDidIdentity, parseStoredDidIdentity, type DidIdentity } from '@tik-choco/mistai/identity'

type JsonStorage = Pick<Storage, 'getItem' | 'setItem'>

// The `<app>-did-identity-v1` name is a cross-app contract: when the user
// agrees to replace a DID, mistseed rewrites every such key holding the old one.
const identityKey = 'tc-town-did-identity-v1'

/** Undefined only when nothing is stored. Throws, without the stored content, when a record exists but is unreadable. */
function loadStoredDidIdentity(storage: JsonStorage): DidIdentity | undefined {
  const raw = storage.getItem(identityKey)
  if (!raw?.trim()) return undefined
  const identity = parseStoredDidIdentity(raw)
  if (!identity) throw new Error('The stored DID identity is unreadable')
  return identity
}

/**
 * This app's DID, created on first use. Reads storage on every call so a
 * replaced DID is picked up, and never overwrites an existing record: it may
 * be the only copy of the key. The private key stays in this app's localStorage.
 */
export async function ensureDidIdentity(storage: JsonStorage = localStorage): Promise<DidIdentity> {
  const stored = loadStoredDidIdentity(storage)
  if (stored) return stored
  const created = await createDidIdentity()
  // Another caller or tab may have stored one while the key was generated.
  const winner = loadStoredDidIdentity(storage)
  if (winner) return winner
  storage.setItem(identityKey, JSON.stringify(created))
  return created
}
