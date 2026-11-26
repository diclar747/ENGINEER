/**
 * Idioma de los mensajes automáticos (cobranza, pagos, OTP, alertas, recordatorios).
 * El usuario elige ES / GN / PT / EN en el registro (`User.language`).
 * PT y EN tienen texto propio; GN usa su texto si existe y, si no, español.
 */
import { AsyncLocalStorage } from 'async_hooks';
import { config } from './index';

export type UiLang = 'es' | 'gn' | 'pt' | 'en';

/** `User.language` (ES/GN/PT/EN, o es/pt-BR…) → es|gn|pt|en. */
export function uiLang(raw?: string | null): UiLang {
  const l = String(raw || '').trim().toLowerCase();
  if (l.startsWith('pt')) return 'pt';
  if (l.startsWith('en')) return 'en';
  if (l.startsWith('gn')) return 'gn';
  return 'es';
}

/** Elige el texto del idioma; GN sin texto propio → ES. */
export function pick(lang: string | null | undefined, m: { es: string; pt: string; en: string; gn?: string }): string {
  const l = uiLang(lang);
  if (l === 'pt') return m.pt;
  if (l === 'en') return m.en;
  if (l === 'gn') return m.gn ?? m.es;
  return m.es;
}

/** Locale de fechas/horas para el idioma. */
export function localeFor(lang?: string | null): string {
  const l = uiLang(lang);
  return l === 'pt' ? 'pt-BR' : l === 'en' ? 'en-GB' : 'es-PY';
}

/** Fecha corta (dd/mm/aaaa, o mm/dd/yyyy en inglés) en la zona del negocio. */
export function fmtDateFor(d: Date, lang?: string | null): string {
  return d.toLocaleDateString(localeFor(lang), { timeZone: config.timezone });
}

/** Hora HH:mm (24 h) en la zona del negocio. */
export function fmtTimeFor(d: Date, lang?: string | null): string {
  return d.toLocaleTimeString(localeFor(lang), { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: config.timezone });
}

/* ---- Idioma del mensaje que se está atendiendo ----
 * El bot fija el idioma del usuario al empezar a procesar cada mensaje
 * (`runWithLang` + `setCurrentLang`); cualquier texto armado durante esa
 * atención — en el bot o en los servicios que llama — usa `T(es, pt, en)` y
 * sale en ese idioma. Fuera de un mensaje (cron, panel) `T` devuelve español.
 */
const langStore = new AsyncLocalStorage<{ lang: UiLang }>();

export function runWithLang<R>(fn: () => R, lang: UiLang = 'es'): R {
  return langStore.run({ lang }, fn);
}

/** Cambia el idioma del mensaje en curso (p. ej. cuando el usuario lo elige). */
export function setCurrentLang(lang: string | null | undefined): void {
  const st = langStore.getStore();
  if (st) st.lang = uiLang(lang);
}

export function currentLang(): UiLang {
  return langStore.getStore()?.lang ?? 'es';
}

/** Texto en el idioma del mensaje en curso (GN → español). */
export function T(es: string, pt: string, en: string): string {
  const l = currentLang();
  return l === 'pt' ? pt : l === 'en' ? en : es;
}
