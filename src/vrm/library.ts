// Shared VRM model library. This deliberately uses the SAME IndexedDB
// database, object store and record schema as tc-vrm-viewer
// (src/storage/library.ts + domain.ts) so that models imported in either
// app on the same origin are visible in the other. VRM bytes are stored as
// a base64 `data:` URL on the `dataUrl` field of a FileRecord, keyed by a
// generated `file-...` id, with a sha256 hex `checksum` as the stable
// cross-app identity (also referenced by VrmAvatar in types.ts).

import { getBlob } from '../lib/idbBlobStore'
import { requestStoragePersistence } from '../lib/storagePersistence'
import { prepareDeletion, readMetadata, signalVaultChange, touchRecord } from '../lib/vault/changeTracker'
import { PENDING_MODELS_KEY, pendingVrmModels, type VaultVrmModel } from '../lib/vault/vrmModels'
import { writeStorage } from '../lib/vault/storageTransaction'

const DB_NAME = 'tc-vrm-viewer'
const DB_VERSION = 1
const STORE_NAME = 'models'
const LIBRARY_FOLDER_ID = 'library'
const VRM_MIME_TYPE = 'model/gltf-binary'
export const VRM_LIBRARY_EVENT_KEY = 'tc-town:vrm-library-event-v1'

export function notifyVrmModelsChanged(): void {
  try { localStorage.setItem(VRM_LIBRARY_EVENT_KEY, `${Date.now()}:${Math.random()}`) } catch { /* storage may be unavailable */ }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('tc-town:vrm-models-changed'))
}

/** The tc-vrm-viewer FileRecord shape (only the fields we read/write). */
interface FileRecord {
  id: string
  folderId: string
  sortOrder?: number
  name: string
  mimeType: string
  size: number
  dataUrl?: string
  checksum: string
  version: number
  starred: boolean
  createdAt: string
  updatedAt: string
}

/** Lightweight view of a library model, without the (large) bytes. */
export interface VrmModelInfo {
  updatedAt: string
  id: string
  name: string
  checksum: string
  size: number
  createdAt: string
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME, { keyPath: 'id' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function makeFileId(): string {
  const cryptoApi = globalThis.crypto
  if (typeof cryptoApi?.randomUUID === 'function') return `file-${cryptoApi.randomUUID()}`
  const bytes = new Uint8Array(8)
  if (typeof cryptoApi?.getRandomValues === 'function') cryptoApi.getRandomValues(bytes)
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256)
  return `file-${Date.now().toString(36)}-${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
}

function toInfo(record: FileRecord): VrmModelInfo {
  return { updatedAt: record.updatedAt, id: record.id, name: record.name, checksum: record.checksum, size: record.size, createdAt: record.createdAt }
}

/** sha256 hex digest — identical scheme to tc-vrm-viewer's `checksumOf`. */
export async function checksumOf(bytes: Uint8Array): Promise<string> {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
  let binary = ''
  // Chunked to avoid call-stack limits on String.fromCharCode(...spread).
  const chunkSize = 0x8000
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize))
  }
  return `data:${mimeType};base64,${btoa(binary)}`
}

function bytesFromDataUrl(dataUrl: string): Uint8Array {
  const commaIndex = dataUrl.indexOf(',')
  if (commaIndex === -1 || !dataUrl.slice(0, commaIndex).includes('base64')) {
    throw new Error('Unsupported dataUrl encoding (expected base64)')
  }
  const binary = atob(dataUrl.slice(commaIndex + 1))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

async function getAllRecords(): Promise<FileRecord[]> {
  const db = await openDb()
  try {
    return await new Promise<FileRecord[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const request = tx.objectStore(STORE_NAME).getAll()
      request.onsuccess = () => resolve(request.result as FileRecord[])
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

async function getRecord(id: string): Promise<FileRecord | undefined> {
  const db = await openDb()
  try {
    return await new Promise<FileRecord | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly')
      const request = tx.objectStore(STORE_NAME).get(id)
      request.onsuccess = () => resolve(request.result as FileRecord | undefined)
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

/** Every model in the shared library, newest first. */
export async function listVrmModels(): Promise<VrmModelInfo[]> {
  const records = await getAllRecords()
  return records
    .filter((record) => record.folderId === LIBRARY_FOLDER_ID || Boolean(record.dataUrl))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(toInfo)
}

/**
 * Import a `.vrm` File into the shared library. Computes the sha256 checksum
 * and dedupes on it: if a model with the same bytes already exists (imported
 * here or in tc-vrm-viewer) the existing record is returned unchanged.
 */
export async function importVrmFile(file: File): Promise<VrmModelInfo> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const checksum = await checksumOf(bytes)

  const existing = (await getAllRecords()).find((record) => record.checksum === checksum)
  if (existing) {
    requestStoragePersistence()
    return toInfo(existing)
  }

  const now = new Date().toISOString()
  const record: FileRecord = {
    id: makeFileId(),
    folderId: LIBRARY_FOLDER_ID,
    name: file.name,
    mimeType: file.type || VRM_MIME_TYPE,
    size: bytes.byteLength,
    dataUrl: bytesToDataUrl(bytes, file.type || VRM_MIME_TYPE),
    checksum,
    version: 1,
    starred: false,
    createdAt: now,
    updatedAt: now,
  }

  const db = await openDb()
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite')
      tx.objectStore(STORE_NAME).put(record)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
  requestStoragePersistence()
  touchRecord('vrmModels', record.id)
  notifyVrmModelsChanged()
  return toInfo(record)
}

/** Raw `.vrm` bytes for a library record id, or undefined if missing. */
export async function getVrmBytes(id: string): Promise<Uint8Array | undefined> {
  const record = await getRecord(id)
  if (record?.dataUrl) return bytesFromDataUrl(record.dataUrl)
  return undefined
}

/**
 * Resolve `.vrm` bytes for a VrmAvatar. Tries the stored `blobKey` (record id)
 * first; falls back to matching on `checksum` so a model imported in the other
 * app (different record id, same bytes) still resolves.
 */
export async function getVrmBytesForAvatar(blobKey: string, checksum: string): Promise<Uint8Array | undefined> {
  if (/^f:[0-9a-f]{64}$/.test(blobKey)) {
    const blob = await getBlob(blobKey)
    if (blob) return new Uint8Array(await blob.arrayBuffer())
  }
  const byId = await getVrmBytes(blobKey)
  if (byId) return byId
  const match = (await getAllRecords()).find((record) => record.checksum === checksum)
  if (match?.dataUrl) return bytesFromDataUrl(match.dataUrl)
  return undefined
}

/** Remove a model from the shared library. */
export async function deleteVrmModel(id: string): Promise<void> {
  const db = await openDb()
  let removed = false
  try {
    await new Promise<void>((resolve, reject) => {
      let rollback: (() => void) | undefined
      let failure: unknown
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const request = store.get(id)
      request.onsuccess = () => {
        try {
          const old = request.result as FileRecord | undefined
          const pending = pendingVrmModels()
          if (!old && !pending.some((model) => model.id === id)) return
          store.delete(id)
          rollback = writeStorage([
            [PENDING_MODELS_KEY, JSON.stringify(pending.filter((model) => model.id !== id))],
            ['tc-town:vault-record-meta-v1', prepareDeletion('vrmModels', id, Date.parse(old?.updatedAt ?? '') || 0)],
          ])
          removed = true
        } catch (error) { failure = error; tx.abort() }
      }
      tx.oncomplete = () => resolve()
      tx.onabort = () => {
        try { rollback?.() } catch (error) { reject(error); return }
        reject(failure ?? tx.error ?? new Error('VRM delete aborted'))
      }
    })
  } finally { db.close() }
  if (removed) { signalVaultChange(); notifyVrmModelsChanged() }
}

function restoredRecord(model: VaultVrmModel, dataUrl: string, existing?: FileRecord): FileRecord {
  return {
    ...existing,
    id: model.id,
    folderId: existing?.folderId ?? LIBRARY_FOLDER_ID,
    name: model.name,
    mimeType: existing?.mimeType ?? VRM_MIME_TYPE,
    size: model.size,
    dataUrl,
    checksum: model.checksum,
    version: existing?.version ?? 1,
    starred: existing?.starred ?? false,
    createdAt: model.createdAt,
    updatedAt: existing?.updatedAt ?? model.createdAt,
  }
}

export async function applyVaultVrmModels(
  expected: VrmModelInfo[],
  models: Array<{ model: VaultVrmModel; bytes: Uint8Array | null }>,
  commit?: (missing: string[], skipped: string[]) => () => void,
): Promise<string[]> {
  const prepared = models.map(({ model, bytes }) => ({ model, dataUrl: bytes ? bytesToDataUrl(bytes, VRM_MIME_TYPE) : undefined }))
  const wanted = new Set(prepared.map(({ model }) => model.id))
  const expectedById = new Map(expected.map((model) => [model.id, model]))
  const db = await openDb()
  try {
    return await new Promise<string[]>((resolve, reject) => {
      const missing: string[] = []
      let rollback: (() => void) | undefined
      let failure: unknown
      let changed = false
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const request = store.getAll()
      request.onsuccess = () => {
        try {
          const all = request.result as FileRecord[]
          const records = all.filter((record) => record.folderId === LIBRARY_FOLDER_ID || Boolean(record.dataUrl))
          const currentById = new Map(records.map((record) => [record.id, toInfo(record)]))
          const skipped = new Set<string>()
          for (const id of new Set([...expectedById.keys(), ...currentById.keys()])) {
            if (JSON.stringify(expectedById.get(id)) !== JSON.stringify(currentById.get(id))) skipped.add(id)
          }
          const byId = new Map(records.map((record) => [record.id, record]))
          const hidden = new Set(all.filter((record) => !byId.has(record.id)).map((record) => record.id))
          if (prepared.some(({ model }) => hidden.has(model.id))) { changed = true; tx.abort(); return }
          const byChecksum = new Map(records.filter((record) => record.dataUrl).map((record) => [record.checksum, record]))
          for (const record of records) if (!wanted.has(record.id) && !skipped.has(record.id)) store.delete(record.id)
          for (const { model, dataUrl } of prepared) {
            if (skipped.has(model.id)) continue
            const existing = byId.get(model.id)
            const match = byChecksum.get(model.checksum)
            const content = existing?.checksum === model.checksum && existing.size === model.size && existing.dataUrl
              ? existing.dataUrl : match?.size === model.size ? match.dataUrl : dataUrl
            if (!content) {
              if (existing) store.delete(model.id)
              missing.push(model.id)
            } else store.put(restoredRecord(model, content, existing))
          }
          rollback = commit?.(missing, [...skipped])
        } catch (error) { failure = error; tx.abort() }
      }
      tx.oncomplete = () => resolve(missing)
      tx.onabort = () => {
        try { rollback?.() } catch (error) { reject(error); return }
        reject(failure ?? (changed ? new Error('VRM library changed during restore') : tx.error ?? new Error('VRM restore aborted')))
      }
    })
  } finally { db.close() }
}

export async function restoreVaultVrmModel(model: VaultVrmModel, bytes: Uint8Array): Promise<void> {
  const dataUrl = bytesToDataUrl(bytes, VRM_MIME_TYPE)
  const db = await openDb()
  try {
    await new Promise<void>((resolve, reject) => {
      let changed = false
      const tx = db.transaction(STORE_NAME, 'readwrite')
      const store = tx.objectStore(STORE_NAME)
      const request = store.get(model.id)
      request.onsuccess = () => {
        const pending = pendingVrmModels().find((entry) => entry.id === model.id)
        if (!pending || JSON.stringify(pending) !== JSON.stringify(model) || readMetadata().tombstones.vrmModels[model.id] !== undefined) { changed = true; tx.abort(); return }
        const existing = request.result as FileRecord | undefined
        if (existing && (existing.checksum !== model.checksum || existing.name !== model.name || existing.size !== model.size || existing.createdAt !== model.createdAt)) { changed = true; tx.abort(); return }
        store.put(restoredRecord(model, dataUrl, existing))
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(changed ? new Error('VRM model changed during restore') : tx.error)
    })
  } finally { db.close() }
}
