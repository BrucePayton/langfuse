import { en, type Messages, type TranslationKey } from "./locales/en";
import { zhCN } from "./locales/zh-CN";

export const SUPPORTED_LOCALES = ["en", "zh-CN"] as const;

export type Locale = (typeof SUPPORTED_LOCALES)[number];

export const DEFAULT_LOCALE: Locale = "en";

/** Shared by localStorage and the cookie so server and client agree. */
export const LOCALE_STORAGE_KEY = "langfuse_locale";
export const LOCALE_COOKIE_NAME = "langfuse_locale";

/** Native names: a language is listed in its own script in every locale. */
export const LOCALE_LABELS: Record<Locale, string> = {
  en: en["language.english"],
  "zh-CN": en["language.zhCN"],
};

const MESSAGES: Record<Locale, Messages> = {
  en,
  "zh-CN": zhCN,
};

export function isLocale(value: unknown): value is Locale {
  return (
    typeof value === "string" &&
    (SUPPORTED_LOCALES as readonly string[]).includes(value)
  );
}

export type TranslationVars = Record<string, string | number>;

function interpolate(template: string, vars?: TranslationVars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in vars ? String(vars[name]) : match,
  );
}

/** Looks up a message by key, falling back to English for empty values. */
export function translate(
  locale: Locale,
  key: TranslationKey,
  vars?: TranslationVars,
): string {
  const message = MESSAGES[locale][key] || en[key];
  return interpolate(message, vars);
}

// English phrase -> key, so an English UI label can be resolved to the active
// locale without the caller knowing its key.
const PHRASE_TO_KEY: ReadonlyMap<string, TranslationKey> = new Map(
  (Object.keys(en) as TranslationKey[]).map((key) => [en[key], key]),
);

/**
 * Translates an English UI label. Labels without an entry are returned
 * unchanged, so untranslated or user-provided text always renders as-is.
 */
export function translateLabel(locale: Locale, label: string): string {
  if (locale === DEFAULT_LOCALE) return label;
  const key = PHRASE_TO_KEY.get(label);
  if (!key) return label;
  return MESSAGES[locale][key] || label;
}
