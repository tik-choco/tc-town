// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from '@testing-library/preact'
import { afterEach, expect, it, vi } from 'vitest'
import { emptyCharacterSheet, type Character } from '../types'
import { CharacterAvatar } from './CharacterAvatar'

vi.mock('../lib/idbBlobStore', () => ({
  getBlob: async () => new Blob(['avatar'], { type: 'image/png' }),
  subscribeBlob: () => () => {},
}))

afterEach(cleanup)

const character: Character = {
  id: 'hana',
  createdAt: '',
  updatedAt: '',
  llmProfileId: '',
  avatar: { kind: 'image', blobKey: 'hana', mime: 'image/png' },
  sheet: emptyCharacterSheet('Hana Sato'),
}

it('names a standalone avatar image after the character', async () => {
  render(<CharacterAvatar character={character} />)

  await waitFor(() => {
    expect(screen.getByRole('img', { name: 'Hana Sato' })).toBeInstanceOf(HTMLImageElement)
  })
})

it('keeps a decorative avatar out of the character button name', async () => {
  render(<button type="button"><CharacterAvatar character={character} decorative />Hana Sato</button>)

  const button = screen.getByRole('button', { name: 'Hana Sato' })
  await waitFor(() => {
    expect(button.querySelector('img')?.getAttribute('alt')).toBe('')
  })
  expect(screen.queryByRole('img')).toBeNull()
  expect(screen.getByRole('button', { name: 'Hana Sato' })).toBe(button)
})
