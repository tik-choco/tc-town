export type VaultVrmModel = {
  id: string;
  name: string;
  checksum: string;
  size: number;
  createdAt: string;
  part: string;
};

export const PENDING_MODELS_KEY = 'tc-town:vault-pending-vrm-v1';

export function pendingVrmModels(): VaultVrmModel[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PENDING_MODELS_KEY) ?? '[]');
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is VaultVrmModel => item && typeof item === 'object'
      && typeof item.id === 'string' && item.id.length > 0
      && typeof item.name === 'string' && typeof item.createdAt === 'string'
      && typeof item.checksum === 'string' && /^[0-9a-f]{64}$/.test(item.checksum)
      && item.part === `f:${item.checksum}` && Number.isSafeInteger(item.size) && item.size >= 0);
  } catch { return []; }
}

export function savePendingVrmModels(models: VaultVrmModel[]): void {
  if (models.length) localStorage.setItem(PENDING_MODELS_KEY, JSON.stringify(models));
  else localStorage.removeItem(PENDING_MODELS_KEY);
}
