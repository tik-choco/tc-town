let persistenceRequest: Promise<void> | undefined;

export function requestStoragePersistence(): void {
  persistenceRequest ??= (async () => {
    try {
      await globalThis.navigator?.storage?.persist?.();
    } catch {
      // Saving still works when the browser cannot grant persistence.
    }
  })();
}

export async function isStoragePersistent(): Promise<boolean> {
  await persistenceRequest;
  try {
    return (await globalThis.navigator?.storage?.persisted?.()) === true;
  } catch {
    return false;
  }
}
