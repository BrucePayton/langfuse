import { describe, expect, it } from "vitest";

import { en, type TranslationKey } from "./locales/en";
import { zhCN } from "./locales/zh-CN";
import {
  getLocaleSnapshot,
  parseLocaleCookie,
  setStoredLocale,
} from "./localeStore";
import {
  LOCALE_COOKIE_NAME,
  LOCALE_STORAGE_KEY,
  translate,
  translateLabel,
} from "./translate";

describe("locale dictionaries", () => {
  it("have the same keys in en and zh-CN", () => {
    expect(Object.keys(zhCN).sort()).toEqual(Object.keys(en).sort());
  });

  it("have no empty values", () => {
    for (const messages of [en, zhCN]) {
      for (const [key, value] of Object.entries(messages)) {
        expect(value.trim(), key).not.toBe("");
      }
    }
  });

  it("map each English phrase to a single translation", () => {
    const byPhrase = new Map<string, string>();
    for (const key of Object.keys(en) as TranslationKey[]) {
      const previous = byPhrase.get(en[key]);
      if (previous !== undefined) expect(zhCN[key], key).toBe(previous);
      byPhrase.set(en[key], zhCN[key]);
    }
  });
});

describe("translateLabel", () => {
  it("translates known English labels to zh-CN", () => {
    expect(translateLabel("zh-CN", "Tracing")).toBe("链路追踪");
    expect(translateLabel("zh-CN", "Human annotation")).toBe("人工标注");
    expect(translateLabel("zh-CN", "Annotation Queues")).toBe("标注队列");
    expect(translateLabel("zh-CN", "Sign out")).toBe("退出登录");
  });

  it("passes unknown labels through unchanged", () => {
    expect(translateLabel("zh-CN", "my-custom-trace-name")).toBe(
      "my-custom-trace-name",
    );
    expect(translateLabel("zh-CN", "")).toBe("");
  });

  it("returns the input unchanged in English", () => {
    expect(translateLabel("en", "Tracing")).toBe("Tracing");
  });
});

describe("translate", () => {
  it("interpolates variables", () => {
    expect(
      translate("zh-CN", "annotationQueues.deleteItems", { count: 3 }),
    ).toBe("删除 3 个条目");
    expect(translate("en", "annotationQueues.deleteItems", { count: 3 })).toBe(
      "Delete 3 item(s)",
    );
  });
});

describe("locale persistence", () => {
  it("stores the chosen locale in localStorage and a cookie", () => {
    setStoredLocale("zh-CN");
    expect(getLocaleSnapshot()).toBe("zh-CN");
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("zh-CN");
    expect(parseLocaleCookie(document.cookie)).toBe("zh-CN");

    setStoredLocale("en");
    expect(parseLocaleCookie(document.cookie)).toBe("en");
  });

  it("ignores unsupported cookie values", () => {
    expect(parseLocaleCookie(`${LOCALE_COOKIE_NAME}=%ZZ`)).toBeNull();
    expect(parseLocaleCookie(`${LOCALE_COOKIE_NAME}=fr; other=1`)).toBeNull();
    expect(parseLocaleCookie(`other=1; ${LOCALE_COOKIE_NAME}=zh-CN`)).toBe(
      "zh-CN",
    );
  });
});
