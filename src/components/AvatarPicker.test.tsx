// @vitest-environment happy-dom
import { cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/preact'
import { useState } from 'preact/hooks'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createCharacter, getCharacter, saveCharacter } from '../lib/characterStorage'
import { deleteBlob, getBlob, putBlob } from '../lib/idbBlobStore'
import { emptyCharacterSheet, type Avatar, type Character } from '../types'
import { CharacterAvatar } from './CharacterAvatar'
import { AvatarPicker } from './AvatarPicker'

const library = vi.hoisted(() => {
  const defaultModels = () => [
    { id: 'first', name: 'Aoi', checksum: 'first', size: 1024 },
    { id: 'second', name: 'Hana', checksum: 'second', size: 2048 },
  ]
  const state = { models: defaultModels() }
  return {
    state,
    defaultModels,
    listVrmModels: vi.fn(async () => state.models.map((model) => ({ ...model }))),
  }
})

vi.mock('../vrm/library', () => ({
  VRM_LIBRARY_EVENT_KEY: 'tc-town:vrm-library-event-v1',
  listVrmModels: library.listVrmModels,
  importVrmFile: vi.fn(),
  deleteVrmModel: vi.fn(),
}))

const blobs = new Map<string, Blob>()

vi.mock('../lib/idbBlobStore', () => ({
  getBlob: async (key: string) => blobs.get(key),
  putBlob: vi.fn(async (key: string, blob: Blob) => { blobs.set(key, blob) }),
  deleteBlob: vi.fn(async (key: string) => { blobs.delete(key) }),
  subscribeBlob: () => () => {},
}))

beforeEach(() => {
  library.state.models = library.defaultModels()
  library.listVrmModels.mockClear()
  vi.mocked(putBlob).mockClear()
  vi.mocked(deleteBlob).mockClear()
  blobs.clear()
  blobs.set('hana', new Blob(['avatar'], { type: 'image/png' }))
})

vi.mock('../vrm/loader', () => ({
  loadVrmForAvatar: async () => { throw new Error('Preview could not load') },
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function selectFile(input: Element, file: File) {
  // File inputs retain the native change event in Preact compat.
  fireEvent(input, createEvent.change(input, { target: { files: [file] } }))
}

it('keeps the saved image through a failed replacement save and cleans it up after a successful save', async () => {
  const records = new Map<string, string>()
  const write = (key: string, value: string) => { records.set(key, value) }
  const setItem = vi.fn(write)
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => records.get(key) ?? null,
    setItem,
    removeItem: (key: string) => records.delete(key),
  })
  const character = createCharacter('Hana')
  const original = { kind: 'image', blobKey: 'hana', mime: 'image/png' } as const
  const originalBlob = await getBlob(original.blobKey)
  saveCharacter({ ...character, avatar: original })

  const onChange = vi.fn<(avatar: Avatar | null) => void>()
  const { container, unmount } = render(<AvatarPicker language="en" avatar={original} onChange={onChange} />)
  const replacement = new File(['new avatar'], 'new.png', { type: 'image/png' })
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
  selectFile(input, replacement)
  await waitFor(() => expect(onChange).toHaveBeenCalledOnce())
  const avatar = onChange.mock.calls[0][0]!
  expect(deleteBlob).not.toHaveBeenCalled()

  setItem.mockImplementationOnce(write).mockImplementationOnce(() => { throw new Error('Quota exceeded') })
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    saveCharacter({ ...character, avatar })
    expect(warning).toHaveBeenCalledOnce()
  } finally {
    warning.mockRestore()
  }
  unmount()
  const reopened = getCharacter(character.id)!
  expect(reopened.avatar).toEqual(original)
  expect(await getBlob(reopened.avatar!.blobKey)).toBe(originalBlob)
  expect(deleteBlob).not.toHaveBeenCalled()

  let savedAvatarAtDeletion: Avatar | null | undefined
  vi.mocked(deleteBlob).mockImplementationOnce(async (key) => {
    savedAvatarAtDeletion = getCharacter(character.id)?.avatar
    blobs.delete(key)
  })
  saveCharacter({ ...reopened, avatar })
  expect(deleteBlob).toHaveBeenCalledExactlyOnceWith(original.blobKey)
  expect(savedAvatarAtDeletion).toEqual(avatar)
  const saved = getCharacter(character.id)!
  expect(saved.avatar).toEqual(avatar)
  expect(await getBlob(saved.avatar!.blobKey)).toBe(replacement)
  expect(await getBlob(original.blobKey)).toBeUndefined()
})

it.each([
  ['ja', {
    type: 'アバターの種類', image: '画像', vrm: 'VRMモデル', choose: '画像を選択', importVrm: 'VRMをインポート',
    unset: 'アバター未設定', clear: 'アバターをクリア', preview: 'VRM: Aoi', deleteModel: 'Aoi を削除',
  }],
  ['en', {
    type: 'Avatar type', image: 'Image', vrm: 'VRM model', choose: 'Choose image', importVrm: 'Import VRM',
    unset: 'No avatar set', clear: 'Clear avatar', preview: 'VRM: Aoi', deleteModel: 'Delete Aoi',
  }],
  ['zh-CN', {
    type: '头像类型', image: '图片', vrm: 'VRM 模型', choose: '选择图片', importVrm: '导入 VRM',
    unset: '未设置头像', clear: '清除头像', preview: 'VRM：Aoi', deleteModel: '删除 Aoi',
  }],
  ['zh-TW', {
    type: '頭像類型', image: '圖片', vrm: 'VRM 模型', choose: '選擇圖片', importVrm: '匯入 VRM',
    unset: '未設定頭像', clear: '清除頭像', preview: 'VRM：Aoi', deleteModel: '刪除 Aoi',
  }],
] as const)('localizes avatar controls and supports keyboard selection in %s', async (language, labels) => {
  function Picker() {
    const [avatar, setAvatar] = useState<Avatar | null>(null)
    return <AvatarPicker language={language} avatar={avatar} onChange={setAvatar} />
  }

  render(<Picker />)
  expect(screen.getByText(labels.unset)).toBeTruthy()
  expect(screen.getByRole('button', { name: labels.choose })).toBeTruthy()
  const tabs = within(screen.getByRole('tablist', { name: labels.type }))
  expect(tabs.getAllByRole('tab')).toHaveLength(2)

  const image = tabs.getByRole('tab', { name: labels.image, selected: true })
  const vrm = tabs.getByRole('tab', { name: labels.vrm, selected: false })
  for (const tab of [image, vrm]) {
    const controlled = document.getElementById(tab.getAttribute('aria-controls')!)
    expect(controlled?.getAttribute('role')).toBe('tabpanel')
    expect(controlled?.getAttribute('aria-labelledby')).toBe(tab.id)
  }
  expect(screen.getByRole('tabpanel', { name: labels.image }).id).toBe(image.getAttribute('aria-controls'))
  expect(image.tabIndex).toBe(0)
  expect(vrm.tabIndex).toBe(-1)

  image.focus()
  fireEvent.keyDown(image, { key: 'ArrowRight' })
  expect(document.activeElement).toBe(vrm)
  expect(vrm.tabIndex).toBe(0)
  expect(image.tabIndex).toBe(-1)
  expect(tabs.getByRole('tab', { selected: true })).toBe(vrm)
  expect(screen.getByRole('tabpanel', { name: labels.vrm }).id).toBe(vrm.getAttribute('aria-controls'))
  expect(screen.queryByRole('tabpanel', { name: labels.image })).toBeNull()
  expect(screen.getByRole('button', { name: labels.importVrm })).toBeTruthy()
  const model = await screen.findByRole('button', { name: 'Aoi', pressed: false })
  expect(screen.getByRole('button', { name: labels.deleteModel })).toBeTruthy()
  model.focus()
  expect(document.activeElement).toBe(model)
  // Happy DOM does not dispatch a native button's default click on Enter.
  if (fireEvent.keyDown(model, { key: 'Enter' })) {
    fireEvent.click(model, { detail: 0 })
  }
  expect(screen.getByRole('button', { name: 'Aoi', pressed: true })).toBe(model)
  expect(screen.getByText(labels.preview)).toBeTruthy()
  expect(screen.getByRole('button', { name: labels.clear })).toBeTruthy()

  vrm.focus()
  fireEvent.keyDown(vrm, { key: 'ArrowLeft' })
  expect(document.activeElement).toBe(image)
  expect(tabs.getByRole('tab', { selected: true })).toBe(image)
  expect(screen.getByRole('tabpanel', { name: labels.image }).id).toBe(image.getAttribute('aria-controls'))
  expect(screen.queryByRole('tabpanel', { name: labels.vrm })).toBeNull()
})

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

it('loads the VRM library immediately when the current avatar is a VRM', async () => {
  render(<AvatarPicker language="en" avatar={{ kind: 'vrm', blobKey: 'first', checksum: 'first', fileName: 'Aoi' }} onChange={vi.fn()} />)
  expect(await screen.findByRole('button', { name: 'Aoi', pressed: true })).toBeTruthy()
  expect(library.listVrmModels).toHaveBeenCalledTimes(1)
})

it('reads the VRM library only once the VRM tab is opened', async () => {
  const onChange = vi.fn()
  const { container } = render(<AvatarPicker language="en" avatar={null} onChange={onChange} />)

  // Uploading an image on the default tab does not touch the library.
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
  expect(input.accept).toBe('image/png,image/jpeg,image/webp')
  const file = new File(['png'], 'me.png', { type: 'image/png' })
  selectFile(input, file)
  await waitFor(() => expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ kind: 'image', mime: 'image/png' })))
  expect(putBlob).toHaveBeenCalledWith(onChange.mock.calls[0][0].blobKey, file)
  window.dispatchEvent(new Event('tc-town:vrm-models-changed'))
  expect(library.listVrmModels).not.toHaveBeenCalled()

  // Opening the VRM tab shows saved models and follows library changes.
  fireEvent.click(screen.getByRole('tab', { name: 'VRM model' }))
  expect(await screen.findByRole('button', { name: 'Hana' })).toBeTruthy()
  library.state.models = [...library.state.models, { id: 'third', name: 'Mio', checksum: 'third', size: 4096 }]
  window.dispatchEvent(new Event('tc-town:vrm-models-changed'))
  expect(await screen.findByRole('button', { name: 'Mio' })).toBeTruthy()

  // While the image tab is open, changes are not read...
  fireEvent.click(screen.getByRole('tab', { name: 'Image' }))
  const readsBeforeLeaving = library.listVrmModels.mock.calls.length
  library.state.models = library.state.models.filter((model) => model.id !== 'second')
  window.dispatchEvent(new Event('tc-town:vrm-models-changed'))
  expect(library.listVrmModels).toHaveBeenCalledTimes(readsBeforeLeaving)

  // ...but reopening the VRM tab picks them up.
  fireEvent.click(screen.getByRole('tab', { name: 'VRM model' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Hana' })).toBeNull())
  expect(screen.getByRole('button', { name: 'Aoi' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Mio' })).toBeTruthy()
})

it.each([
  [() => new File(['text'], 'avatar.txt', { type: 'text/plain' }), 'Choose a PNG, JPEG, or WebP image.'],
  [() => new File(['png'], 'avatar.png'), 'Choose a PNG, JPEG, or WebP image.'],
  [
    () => new File([new Uint8Array(10_000_001)], 'avatar.png', { type: 'image/png' }),
    'This image is too large. Choose an image that is 10 MB or smaller.',
  ],
])('rejects an invalid avatar image with guidance', async (makeFile, message) => {
  const onChange = vi.fn()
  const { container } = render(<AvatarPicker language="en" avatar={null} onChange={onChange} />)
  const input = container.querySelector('input[type="file"]')!
  selectFile(input, makeFile())

  expect((await screen.findByRole('alert')).textContent).toBe(message)
  expect(onChange).not.toHaveBeenCalled()
  expect(putBlob).not.toHaveBeenCalled()
})

it('shows import guidance for an empty VRM library and hides it once a model is available', async () => {
  library.state.models = []
  render(<AvatarPicker language="en" avatar={null} onChange={vi.fn()} />)

  fireEvent.click(screen.getByRole('tab', { name: 'VRM model' }))
  const guidance = await screen.findByText(/VRM is a file format for 3D avatars/)
  expect(guidance.textContent).toContain('Use Import VRM to add a .vrm file.')
  expect(guidance.textContent).toContain('Models you import into TC VRM Viewer in the same browser also appear here.')
  expect(screen.getByRole('button', { name: 'Import VRM' })).toBeTruthy()

  library.state.models = library.defaultModels().slice(0, 1)
  window.dispatchEvent(new Event('tc-town:vrm-models-changed'))
  expect(await screen.findByRole('button', { name: 'Aoi' })).toBeTruthy()
  expect(screen.queryByText(/VRM is a file format for 3D avatars/)).toBeNull()
})

it('explains why a malformed VRM cannot be imported', async () => {
  const onChange = vi.fn()
  const { container } = render(<AvatarPicker language="en" avatar={null} onChange={onChange} />)
  await screen.findByRole('tab', { name: 'VRM model' })
  fireEvent.click(screen.getByRole('tab', { name: 'VRM model' }))
  const input = container.querySelector('input[type="file"]')!
  const file = new File(['not a VRM'], 'invalid.vrm')
  selectFile(input, file)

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
