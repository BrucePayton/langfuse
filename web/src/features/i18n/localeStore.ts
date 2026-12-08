import {
  DEFAULT_LOCALE,
  isLocale,
  LOCALE_COOKIE_NAME,
  LOCALE_STORAGE_KEY,
  type Locale,
} from "./translate";

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

/** Reads the locale from a `Cookie` header or `document.cookie` string. */
export function parseLocaleCookie(
  cookieHeader: string | null | undefined,
): Locale | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [rawName, ...rest] = part.trim().split("=");
    if (rawName !== LOCALE_COOKIE_NAME) continue;
    const value = rest.join("=");
    return isLocale(value) ? value : null;
  }
  return null;
}

function readPersistedLocale(): Locale {
  if (typeof window === "undefined") return DEFAULT_LOCALE;
  try {
    const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (isLocale(stored)) return stored;
  } catch {
    // Storage can be unavailable (privacy mode); the cookie still works.
  }
  return parseLocaleCookie(document.cookie) ?? DEFAULT_LOCALE;
}

function persistLocale(locale: Locale) {
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // Ignore: the cookie below is enough to restore the choice.
  }
  document.cookie = `${LOCALE_COOKIE_NAME}=${encodeURIComponent(locale)}; path=/; max-age=${ONE_YEAR_SECONDS}; samesite=lax`;
}

let currentLocale: Locale | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function getLocaleSnapshot(): Locale {
  if (currentLocale === null) currentLocale = readPersistedLocale();
  return currentLocale;
}

/** Server render and hydration always start in the default locale. */
export function getServerLocaleSnapshot(): Locale {
  return DEFAULT_LOCALE;
}

export function setStoredLocale(locale: Locale) {
  if (locale === currentLocale) return;
  currentLocale = locale;
  persistLocale(locale);
  notify();
}

export function subscribeToLocale(listener: () => void): () => void {
  listeners.add(listener);
  // Keep other tabs in sync when the user switches language in one of them.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== LOCALE_STORAGE_KEY || !isLocale(event.newValue)) return;
    currentLocale = event.newValue;
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}
