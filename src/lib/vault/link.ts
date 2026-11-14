import { consumeVaultLink, type VaultController } from '@tik-choco/mistvault';

let pendingCode = (() => {
  try { return typeof window === 'undefined' ? null : consumeVaultLink(); }
  catch { return null; }
})();

export function hasPendingVaultLink(): boolean {
  return pendingCode !== null;
}

export function confirmPendingVaultLink(controller: Pick<VaultController, 'importCode' | 'enable'>): boolean {
  if (!pendingCode || !controller.importCode(pendingCode)) return false;
  controller.enable();
  pendingCode = null;
  return true;
}

export function discardPendingVaultLink(): void {
  pendingCode = null;
}
