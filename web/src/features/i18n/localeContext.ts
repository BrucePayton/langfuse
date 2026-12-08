import { createContext } from "react";
import { type TranslationKey } from "./locales/en";
import {
  DEFAULT_LOCALE,
  translate,
  translateLabel,
  type Locale,
  type TranslationVars,
} from "./translate";

export type LocaleContextValue = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  /** Message by key, with `{name}` placeholders filled from `vars`. */
  t: (key: TranslationKey, vars?: TranslationVars) => string;
  /** English UI label in the active locale; unknown labels pass through. */
  tl: (englishLabel: string) => string;
};

export function createLocaleContextValue(
  locale: Locale,
  setLocale: (locale: Locale) => void,
): LocaleContextValue {
  return {
    locale,
    setLocale,
    t: (key, vars) => translate(locale, key, vars),
    tl: (englishLabel) => translateLabel(locale, englishLabel),
  };
}

// Without a provider (isolated stories and tests) the UI renders in English.
export const LocaleContext = createContext<LocaleContextValue>(
  createLocaleContextValue(DEFAULT_LOCALE, () => {}),
);
