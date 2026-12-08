import { useContext } from "react";
import { LocaleContext, type LocaleContextValue } from "./localeContext";

export function useTranslation(): LocaleContextValue {
  return useContext(LocaleContext);
}
