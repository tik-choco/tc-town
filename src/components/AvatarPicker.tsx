import { useEffect, useId, useRef, useState } from 'preact/hooks'
import { X } from 'lucide-preact'
import importMessages from '../i18n/characterImport.json'
import type { Language } from '../lib/appSettings'
import type { Avatar } from '../types'
import { putBlob, deleteBlob } from '../lib/idbBlobStore'
import { listVrmModels, importVrmFile, deleteVrmModel, VRM_LIBRARY_EVENT_KEY, type VrmModelInfo } from '../vrm/library'
import '../styles/avatar.css'

const AVATAR_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp']
const MAX_AVATAR_IMAGE_BYTES = 10_000_000

// Avatar chooser mounted by the character editor. Lets the user either upload
// an image (stored in idbBlobStore) or pick / import a VRM model from the
// shared library (schema-compatible with tc-vrm-viewer).
export function AvatarPicker(props: { language: Language; avatar: Avatar | null; previewFailed?: boolean; onChange: (avatar: Avatar | null) => void }) {
  const imports = importMessages[props.language]
  const [tab, setTab] = useState<'image' | 'vrm'>(props.avatar?.kind === 'vrm' ? 'vrm' : 'image')
  const pickerId = useId()
  const [models, setModels] = useState<VrmModelInfo[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<keyof typeof imports | null>(null)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const vrmInputRef = useRef<HTMLInputElement>(null)

  const refreshModels = () => {
    listVrmModels()
      .then(setModels)
      .catch(() => setError('vrmListFailed'))
  }

  // The model list is only shown on the VRM tab, so only read and watch the
  // library while it is open. Reopening the tab refreshes the list.
  useEffect(() => {
    if (tab !== 'vrm') return
    refreshModels()
    const onStorage = (event: StorageEvent) => { if (event.key === VRM_LIBRARY_EVENT_KEY) refreshModels() }
    window.addEventListener('tc-town:vrm-models-changed', refreshModels)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener('tc-town:vrm-models-changed', refreshModels)
      window.removeEventListener('storage', onStorage)
    }
  }, [tab])

  const currentImageKey = props.avatar?.kind === 'image' ? props.avatar.blobKey : null

  const handleImageFile = async (file: File) => {
    if (!AVATAR_IMAGE_TYPES.includes(file.type)) {
      setError('avatarImageInvalidType')
      return
    }
    if (file.size > MAX_AVATAR_IMAGE_BYTES) {
      setError('avatarImageTooLarge')
      return
    }
    setError(null)
    setBusy(true)
    try {
      const blobKey = `avatar-img-${crypto.randomUUID()}`
      await putBlob(blobKey, file)
      // Drop the previously stored image so it doesn't orphan in IndexedDB.
      if (currentImageKey && !/^f:[0-9a-f]{64}$/.test(currentImageKey)) await deleteBlob(currentImageKey).catch(() => {})
      props.onChange({ kind: 'image', blobKey, mime: file.type })
    } catch {
      setError('avatarImageSaveFailed')
    } finally {
      setBusy(false)
    }
  }

  const handleVrmFile = async (file: File) => {
    setError(null)
    setBusy(true)
    try {
      if (!await hasVrmManifest(file)) {
        setError('invalidVrm')
        return
      }
      const info = await importVrmFile(file)
      refreshModels()
      selectModel(info)
    } catch {
      setError('vrmImportFailed')
    } finally {
      setBusy(false)
    }
  }

  const selectModel = (model: VrmModelInfo) => {
    props.onChange({ kind: 'vrm', blobKey: model.id, checksum: model.checksum, fileName: model.name })
  }

  const removeModel = async (model: VrmModelInfo) => {
    await deleteVrmModel(model.id).catch(() => {})
    if (props.avatar?.kind === 'vrm' && props.avatar.checksum === model.checksum) props.onChange(null)
    refreshModels()
  }

  const clear = () => {
    if (currentImageKey && !/^f:[0-9a-f]{64}$/.test(currentImageKey)) deleteBlob(currentImageKey).catch(() => {})
    props.onChange(null)
  }

  const avatarLabel =
    props.avatar?.kind === 'image'
      ? '画像アバター'
      : props.avatar?.kind === 'vrm'
        ? `VRM: ${props.avatar.fileName}`
        : 'アバター未設定'

  return (
    <div class="tc-avatar-picker">
      <div class="tc-avatar-picker__preview">
        <div class="tc-avatar-picker__meta">
          <span class="tc-avatar-picker__meta-name">{avatarLabel}</span>
          <span class="tc-avatar-picker__meta-kind">
            {props.avatar ? '設定済み' : 'デフォルトの頭文字が表示されます'}
          </span>
        </div>
        {props.avatar && (
          <button type="button" class="tc-avatar-picker__btn tc-avatar-picker__btn--danger" onClick={clear}>
            クリア
          </button>
        )}
      </div>

      <div class="tc-avatar-picker__tabs" role="tablist" aria-label="アバターの種類">
        {(['image', 'vrm'] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            role="tab"
            id={`${pickerId}-${mode}-tab`}
            aria-controls={`${pickerId}-${mode}-panel`}
            aria-selected={tab === mode}
            tabIndex={tab === mode ? 0 : -1}
            class={`tc-avatar-picker__tab${tab === mode ? ' tc-avatar-picker__tab--active' : ''}`}
            onClick={() => setTab(mode)}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
              event.preventDefault()
              const next = mode === 'image' ? 'vrm' : 'image'
              setTab(next)
              event.currentTarget.ownerDocument.getElementById(`${pickerId}-${next}-tab`)?.focus()
            }}
          >
            {mode === 'image' ? '画像' : 'VRMモデル'}
          </button>
        ))}
      </div>

      {error && <p class="tc-avatar-picker__error" role="alert">{imports[error]}</p>}
      {props.previewFailed && <p class="tc-avatar-picker__error" role="alert">{imports.avatarPreviewFailed}</p>}

      <div
        role="tabpanel"
        id={`${pickerId}-image-panel`}
        aria-labelledby={`${pickerId}-image-tab`}
        hidden={tab !== 'image'}
        class={tab === 'image' ? 'tc-avatar-picker__panel' : undefined}
      >
        {tab === 'image' && <>
          <div class="tc-avatar-picker__row">
            <button
              type="button"
              class="tc-avatar-picker__btn tc-avatar-picker__btn--primary"
              disabled={busy}
              onClick={() => imageInputRef.current?.click()}
            >
              画像を選択
            </button>
          </div>
          <input
            ref={imageInputRef}
            class="tc-avatar-picker__hidden-input"
            type="file"
            accept={AVATAR_IMAGE_TYPES.join(',')}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void handleImageFile(file)
            }}
          />
        </>}
      </div>
      <div
        role="tabpanel"
        id={`${pickerId}-vrm-panel`}
        aria-labelledby={`${pickerId}-vrm-tab`}
        hidden={tab !== 'vrm'}
        class={tab === 'vrm' ? 'tc-avatar-picker__panel' : undefined}
      >
        {tab === 'vrm' && <>
          <div class="tc-avatar-picker__row">
            <button
              type="button"
              class="tc-avatar-picker__btn tc-avatar-picker__btn--primary"
              disabled={busy}
              onClick={() => vrmInputRef.current?.click()}
            >
              {busy ? imports.importing : imports.importVrm}
            </button>
          </div>
          <input
            ref={vrmInputRef}
            class="tc-avatar-picker__hidden-input"
            type="file"
            accept=".vrm,model/gltf-binary"
            onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) void handleVrmFile(file)
            }}
          />
          {models?.length === 0 && (
            <p class="tc-avatar-picker__empty">{imports.vrmLibraryEmpty}</p>
          )}
          {models && models.length > 0 && (
            <ul class="tc-avatar-picker__list">
              {models.map((model) => {
                const active = props.avatar?.kind === 'vrm' && props.avatar.checksum === model.checksum
                return (
                  <li key={model.id} class="tc-avatar-picker__item">
                    <button
                      type="button"
                      class={`tc-avatar-picker__item-select${active ? ' tc-avatar-picker__item-select--active' : ''}`}
                      aria-label={model.name.trim() || 'VRM'}
                      aria-pressed={active}
                      onClick={() => selectModel(model)}
                    >
                      <span class="tc-avatar-picker__item-name">{model.name}</span>
                      <span class="tc-avatar-picker__item-size">{formatBytes(model.size)}</span>
                    </button>
                    <button
                      type="button"
                      class="tc-avatar-picker__item-remove"
                      aria-label={`${model.name} を削除`}
                      onClick={() => void removeModel(model)}
                    >
                      <X size={14} />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </>}
      </div>
    </div>
  )
}

// A VRM is a GLB with a VRM extension in its JSON chunk.
async function hasVrmManifest(file: File): Promise<boolean> {
  const header = new DataView(await file.slice(0, 20).arrayBuffer())
  if (header.byteLength < 20 ||
      header.getUint32(0, true) !== 0x46546c67 || // glTF
      header.getUint32(4, true) !== 2 ||
      header.getUint32(8, true) !== file.size ||
      header.getUint32(16, true) !== 0x4e4f534a) return false // JSON

  const end = 20 + header.getUint32(12, true)
  if (end > file.size) return false
  const json = await file.slice(20, end).text()
  try {
    const extensions = JSON.parse(json)?.extensions
    return Boolean(extensions?.VRM || extensions?.VRMC_vrm)
  } catch {
    return false
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let size = bytes / 1024
  let index = 0
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024
    index += 1
  }
  return `${size.toFixed(size >= 10 ? 0 : 1)} ${units[index]}`
}
