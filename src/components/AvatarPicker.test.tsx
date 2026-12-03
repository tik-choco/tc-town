// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/preact'
import { useState } from 'preact/hooks'
import { afterEach, expect, it, vi } from 'vitest'
import { emptyCharacterSheet, type Avatar, type Character } from '../types'
import { CharacterAvatar } from './CharacterAvatar'
import { AvatarPicker } from './AvatarPicker'

vi.mock('../vrm/library', () => ({
  listVrmModels: async () => [
    { id: 'first', name: 'Aoi', checksum: 'first', size: 1024 },
    { id: 'second', name: 'Hana', checksum: 'second', size: 2048 },
  ],
}))

vi.mock('../lib/idbBlobStore', () => ({
  getBlob: async () => new Blob(['avatar'], { type: 'image/png' }),
  subscribeBlob: () => () => {},
}))

vi.mock('../vrm/loader', () => ({
  loadVrmForAvatar: async () => { throw new Error('Preview could not load') },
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
  const previous = await screen.findByRole('button', { name: 'Aoi', pressed: true })
  const option = screen.getByRole<HTMLButtonElement>('button', { name: 'Hana', pressed: false })
  expect(option).toBeInstanceOf(HTMLButtonElement)
  expect(option.tabIndex).toBe(0)
  option.focus()
  expect(document.activeElement).toBe(option)

  // Happy DOM does not dispatch a native button's default click on Enter.
  if (fireEvent.keyDown(option, { key: 'Enter' })) {
    fireEvent.click(option, { detail: 0 })
  }

  expect(screen.getByRole('button', { name: 'Hana', pressed: true })).toBe(option)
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


it.each([
  ['ja', 'アバターを表示できませんでした。別の画像またはVRMモデルを選んでください。'],
  ['en', 'Could not display this avatar. Choose another image or VRM model.'],
  ['zh-CN', '无法显示此头像。请选择其他图片或 VRM 模型。'],
  ['zh-TW', '無法顯示此頭像。請選擇其他圖片或 VRM 模型。'],
] as const)('explains a failed image preview in %s', async (language, message) => {
  const avatar: Avatar = { kind: 'image', blobKey: 'hana', mime: 'image/png' }
  render(<PickerWithPreview avatar={avatar} language={language} />)

  const image = await screen.findByAltText('Hana')
  fireEvent.error(image)
  expect((await screen.findByRole('alert')).textContent).toBe(message)
})

it('explains a failed VRM preview', async () => {
  const avatar: Avatar = { kind: 'vrm', blobKey: 'first', checksum: 'first', fileName: 'Aoi' }
  render(<PickerWithPreview avatar={avatar} language="en" />)

  expect((await screen.findByRole('alert')).textContent).toBe(
    'Could not display this avatar. Choose another image or VRM model.',
  )
})

function PickerWithPreview(props: { avatar: Avatar; language: Parameters<typeof AvatarPicker>[0]['language'] }) {
  const [failedAvatar, setFailedAvatar] = useState<Avatar | null>(null)
  const character: Character = {
    id: 'hana',
    createdAt: '',
    updatedAt: '',
    llmProfileId: '',
    avatar: props.avatar,
    sheet: emptyCharacterSheet('Hana'),
  }
  return (
    <>
      <CharacterAvatar character={character} onLoadFailureChange={setFailedAvatar} />
      <AvatarPicker language={props.language} avatar={props.avatar} previewFailed={failedAvatar === props.avatar} onChange={vi.fn()} />
    </>
  )
}
