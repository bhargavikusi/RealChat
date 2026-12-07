// The parts of Telegram's Mini App object (window.Telegram.WebApp) the panel uses.
// See https://core.telegram.org/bots/webapps#initializing-mini-apps.

interface BackButton {
  show(): void;
  hide(): void;
  onClick(callback: () => void): void;
  offClick(callback: () => void): void;
}

interface HapticFeedback {
  impactOccurred(style: "light" | "medium" | "heavy" | "rigid" | "soft"): void;
  notificationOccurred(type: "error" | "success" | "warning"): void;
  selectionChanged(): void;
}

interface WebApp {
  /** The signed launch data, sent to the server with every request. */
  initData: string;
  colorScheme: "light" | "dark";
  BackButton?: BackButton;
  HapticFeedback?: HapticFeedback;
  ready(): void;
  expand(): void;
  showConfirm?(message: string, callback: (confirmed: boolean) => void): void;
  onEvent?(event: "themeChanged", callback: () => void): void;
  offEvent?(event: "themeChanged", callback: () => void): void;
}

declare global {
  interface Window {
    Telegram?: { WebApp?: WebApp };
  }
}

/** Telegram's Mini App object, or undefined outside Telegram. */
export function webApp(): WebApp | undefined {
  return window.Telegram?.WebApp;
}

/** Ask before an action: Telegram's own confirmation popup, or the browser's outside
 * Telegram. */
export function confirmAction(message: string): Promise<boolean> {
  const app = webApp();
  if (app?.showConfirm) {
    const show = app.showConfirm.bind(app);
    return new Promise((resolve) => show(message, resolve));
  }
  return Promise.resolve(window.confirm(message));
}

/** A light tap of the phone's haptics where Telegram offers them: `select` for moving
 * between screens, `tap` for a button, and `success` or `error` for an outcome. */
export function haptic(kind: "select" | "tap" | "success" | "error"): void {
  const feedback = webApp()?.HapticFeedback;
  if (!feedback) return;
  if (kind === "select") feedback.selectionChanged();
  else if (kind === "tap") feedback.impactOccurred("light");
  else feedback.notificationOccurred(kind);
}

/** Follow Telegram's light or dark mode: sets `data-theme` on the page, now and when
 * the user changes it. Outside Telegram the CSS follows the system setting instead. */
export function followTheme(): () => void {
  const app = webApp();
  if (!app) return () => undefined;
  const apply = () => {
    document.documentElement.dataset.theme = app.colorScheme === "dark" ? "dark" : "light";
  };
  apply();
  app.onEvent?.("themeChanged", apply);
  return () => app.offEvent?.("themeChanged", apply);
}
