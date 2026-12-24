import { STRINGS } from "./strings.ts";

export const LANGS = ["en", "ar"] as const;
export type Lang = (typeof LANGS)[number];
export type Key = keyof (typeof STRINGS)["en"];
export type T = (key: Key, vars?: Record<string, string | number>) => string;

export const isLang = (v: unknown): v is Lang => v === "en" || v === "ar";

/** The user's saved choice if any, else Arabic for Arabic Telegram apps, else English. */
export function detect(languageCode: string | null | undefined, saved?: string | null): Lang {
  if (isLang(saved)) return saved;
  return (languageCode ?? "").toLowerCase().startsWith("ar") ? "ar" : "en";
}

export const translator = (lang: Lang): T => (key, vars = {}) =>
  STRINGS[lang][key].replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));

export const esc = (s: unknown): string =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
