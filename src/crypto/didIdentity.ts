import { createDidIdentity, parseStoredDidIdentity, type DidIdentity } from '@tik-choco/mistai/identity'

type JsonStorage = Pick<Storage, 'getItem' | 'setItem'>

export type SharedStorageBackend = {
  store(bytes: Uint8Array): Promise<string>
  retrieve(cid: string): Promise<Uint8Array | undefined>
}

const identityKey = 'tc-town-did-identity-v1'
/** Shared (non app-namespaced) localStorage key pointing at the identity record's mistlib storage CID. */
const sharedIdentityCidKey = 'tc-shared-did-identity-cid-v1'
const jsonEncoder = new TextEncoder()
const jsonDecoder = new TextDecoder()
export function loadStoredDidIdentity(storage: JsonStorage = localStorage): DidIdentity | undefined {
  try {
    return parseStoredDidIdentity(storage.getItem(identityKey))
  } catch {
    return undefined
  }
}

export async function ensureDidIdentity(storage: JsonStorage = localStorage): Promise<DidIdentity> {
  const stored = loadStoredDidIdentity(storage)
  if (stored) return stored
  const identity = await createDidIdentity()
  storage.setItem(identityKey, JSON.stringify(identity))
  return identity
}

/**
 * Resolves the shared cross-app DID identity: the shared mistlib storage
 * record first (via its CID pointer), then this app's local mirror
 * (promoted to the shared store), then a freshly minted identity. Persists
 * the result back to the local mirror so `ensureDidIdentity()` callers
 * elsewhere in the app converge on it. Never throws: backend failures fall
 * back to the local-only behavior of `ensureDidIdentity()`.
 */
export async function ensureSharedDidIdentity(
  options: { backend?: SharedStorageBackend; storage?: JsonStorage } = {},
): Promise<DidIdentity> {
  const storage = options.storage ?? localStorage
  const backend = options.backend

  if (backend) {
    try {
      const fromShared = await readIdentityViaBackend(backend, storage)
      if (fromShared) {
        storage.setItem(identityKey, JSON.stringify(fromShared))
        return fromShared
      }

      const local = loadStoredDidIdentity(storage)
      const identity = local ?? (await createDidIdentity())
      await writeIdentityViaBackend(backend, storage, identity)
      storage.setItem(identityKey, JSON.stringify(identity))
      return identity
    } catch {
      // Shared store unreachable or corrupt; fall through to local-only behavior.
    }
  }

  return ensureDidIdentity(storage)
}

async function readIdentityViaBackend(backend: SharedStorageBackend, storage: JsonStorage): Promise<DidIdentity | undefined> {
  const cid = storage.getItem(sharedIdentityCidKey)?.trim()
  if (!cid) return undefined
  const bytes = await backend.retrieve(cid)
  if (!bytes) return undefined
  return parseStoredDidIdentity(jsonDecoder.decode(bytes))
}

async function writeIdentityViaBackend(backend: SharedStorageBackend, storage: JsonStorage, identity: DidIdentity): Promise<void> {
  const cid = await backend.store(jsonEncoder.encode(JSON.stringify(identity)))
  storage.setItem(sharedIdentityCidKey, cid)
}
