// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/preact'
import { useState } from 'preact/hooks'
import { afterEach, expect, it, vi } from 'vitest'
import type { Avatar } from '../types'
import { AvatarPicker } from './AvatarPicker'

vi.mock('../vrm/library', () => ({
  listVrmModels: async () => [
    { id: 'first', name: 'Aoi', checksum: 'first', size: 1024 },
    { id: 'second', name: 'Hana', checksum: 'second', size: 2048 },
  ],
}))

afterEach(cleanup)

it('selects a named model with keyboard activation and updates the pressed state', async () => {
  function Picker() {
    const [avatar, setAvatar] = useState<Avatar | null>({
      kind: 'vrm', blobKey: 'first', checksum: 'first', fileName: 'Aoi',
    })
    return <AvatarPicker language="en" avatar={avatar} onChange={setAvatar} />
  }

  render(<Picker />)
  const previous = await screen.findByRole('button', { name: 'Aoi 1.0 KB', pressed: true })
  const option = screen.getByRole<HTMLButtonElement>('button', { name: 'Hana 2.0 KB', pressed: false })
  expect(option).toBeInstanceOf(HTMLButtonElement)
  expect(option.tabIndex).toBe(0)
  option.focus()
  expect(document.activeElement).toBe(option)

  // Happy DOM does not dispatch a native button's default click on Enter.
  if (fireEvent.keyDown(option, { key: 'Enter' })) {
    fireEvent.click(option, { detail: 0 })
  }

  expect(screen.getByRole('button', { name: 'Hana 2.0 KB', pressed: true })).toBe(option)
  expect(previous.getAttribute('aria-pressed')).toBe('false')
})

it('explains why a malformed VRM cannot be imported', async () => {
  const onChange = vi.fn()
  const { container } = render(<AvatarPicker language="en" avatar={null} onChange={onChange} />)
  await screen.findByRole('button', { name: 'VRMモデル' })
  fireEvent.click(screen.getByRole('button', { name: 'VRMモデル' }))
  const input = container.querySelector('input[type="file"]')!
  const file = new File(['not a VRM'], 'invalid.vrm')
  fireEvent.change(input, { target: { files: [file] } })

  expect((await screen.findByRole('alert')).textContent).toBe(
    'This file is not a valid VRM model. Choose another .vrm file.',
  )
  expect(onChange).not.toHaveBeenCalled()
})
