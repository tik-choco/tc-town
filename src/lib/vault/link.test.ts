import { afterEach, describe, expect, it, vi } from 'vitest';

const code = 'tcv1-aaaaaaaaaaaaaaaaaaaaaaaaaa';

async function openLink(hash: string) {
  const location = { href: `https://example.test/town/${hash}` };
  const history = {
    state: { existing: true },
    replaceState: vi.fn((_state: unknown, _title: string, url: string | URL | null) => {
      location.href = String(url);
    }),
  };
  vi.stubGlobal('window', { location, history });
  return { location, history, link: await import('./link') };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('device links', () => {
  it('removes the code on load, preserves catalog links, and imports only on confirmation', async () => {
    const { location, history, link } = await openLink(`#catalog=bafy123&tc-vault=${code}`);
    const controller = { importCode: vi.fn(() => true), enable: vi.fn() };

    expect(location.href).toBe('https://example.test/town/#catalog=bafy123');
    expect(history.replaceState).toHaveBeenCalledOnce();
    expect(link.hasPendingVaultLink()).toBe(true);
    expect(controller.importCode).not.toHaveBeenCalled();
    expect(controller.enable).not.toHaveBeenCalled();
    expect(link.confirmPendingVaultLink(controller)).toBe(true);
    expect(controller.importCode).toHaveBeenCalledWith(code);
    expect(controller.enable).toHaveBeenCalledOnce();
    expect(link.hasPendingVaultLink()).toBe(false);
  });

  it('leaves other fragments alone and removes invalid codes without importing', async () => {
    const first = await openLink('#catalog=bafy123');
    expect(first.location.href).toBe('https://example.test/town/#catalog=bafy123');
    expect(first.history.replaceState).not.toHaveBeenCalled();
    expect(first.link.hasPendingVaultLink()).toBe(false);

    vi.resetModules();
    const second = await openLink('#catalog=bafy123&tc-vault=invalid');
    expect(second.location.href).toBe('https://example.test/town/#catalog=bafy123');
    expect(second.link.hasPendingVaultLink()).toBe(false);
  });

  it('retains a rejected import for retry and discards it on cancellation', async () => {
    const { link } = await openLink(`#tc-vault=${code}`);
    const controller = { importCode: vi.fn(() => false), enable: vi.fn() };
    expect(link.confirmPendingVaultLink(controller)).toBe(false);
    expect(link.hasPendingVaultLink()).toBe(true);
    link.discardPendingVaultLink();
    expect(link.confirmPendingVaultLink(controller)).toBe(false);
    expect(controller.importCode).toHaveBeenCalledOnce();
    expect(controller.enable).not.toHaveBeenCalled();
  });
});
