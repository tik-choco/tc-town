// @vitest-environment happy-dom
import { createDidIdentity } from '@tik-choco/mistai/identity'
import { beforeEach, expect, it, vi } from 'vitest'
import { signWireFields, verifyWire } from '../lib/wireSign'
import { ensureDidIdentity } from './didIdentity'

const key = 'tc-town-did-identity-v1'

beforeEach(() => localStorage.clear())

it('creates one DID and keeps it, even for concurrent first calls', async () => {
  const [a, b] = await Promise.all([ensureDidIdentity(), ensureDidIdentity()])
  expect(a.did === b.did).toBe(true)
  expect((await ensureDidIdentity()).did).toBe(a.did)
})

it.each(['{broken', '{"method":"did:key","privateKeyPkcs8":"dummy"}'])(
  'keeps an unreadable record instead of minting a new DID (%#)', async (raw) => {
    localStorage.setItem(key, raw)
    const error = await ensureDidIdentity().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).not.toContain('dummy')
    expect(localStorage.getItem(key)).toBe(raw)
  })

it('does not mint a DID when storage cannot be read', async () => {
  const setItem = vi.fn()
  await expect(ensureDidIdentity({ getItem: () => { throw new Error('blocked') }, setItem })).rejects.toThrow('blocked')
  expect(setItem).not.toHaveBeenCalled()
})

it('signs with the new DID once the stored one is replaced', async () => {
  const old = await ensureDidIdentity()
  const next = await createDidIdentity()
  localStorage.setItem(key, JSON.stringify(next))

  expect((await ensureDidIdentity()).did).toBe(next.did)
  const wire = { type: 'test', fromId: next.did }
  expect(await verifyWire({ ...wire, signature: await signWireFields(wire) })).toBe(true)
  await expect(signWireFields({ type: 'test', fromId: old.did })).rejects.toThrow()
})

it('leaves the shared record of other apps untouched', async () => {
  const pointer = 'tc-shared-did-identity-cid-v1'
  localStorage.setItem(pointer, 'kv:tc-shared-did-identity-v1')
  await ensureDidIdentity()
  expect(localStorage.getItem(pointer)).toBe('kv:tc-shared-did-identity-v1')
})
