// Cross-view navigation requests — lets a view (e.g. a CTA button inside
// CatalogView's empty state) ask the app shell to switch to a different
// view, without threading a setView callback down through every view's
// props. Same same-tab request-channel pattern as lib/onboarding.ts.

/** The set of top-level views the app shell can switch between. */
export type AppView = 'characters' | 'worlds' | 'chat' | 'voice' | 'settings' | 'catalog'

// --- Navigation requests (any view -> app shell) ----------------------------

type NavigationOptions = { focusCharacterName?: boolean };
type NavigationListener = (view: AppView, options?: NavigationOptions) => void;

export function requestCharacterCreation(): void {
  requestNavigate("characters", { focusCharacterName: true });
}

const listeners = new Set<NavigationListener>();

/** App shell subscribes once; returns an unsubscribe fn. */
export function subscribeNavigationRequests(listener: NavigationListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Asks the app shell to switch to the given view (e.g. from a CTA button). */
export function requestNavigate(...args: Parameters<NavigationListener>): void {
  for (const listener of listeners) {
    try {
      listener(...args);
    } catch (error) {
      console.warn("navigation: listener threw", error);
    }
  }
}
