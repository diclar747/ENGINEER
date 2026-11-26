/**
 * Idioma de la web (ES / PT / EN).
 *
 * - La elección se guarda en localStorage `biopass_lang` (la misma clave que usa
 *   la Landing). Sin elección: idioma del navegador; si no, español.
 * - Al iniciar sesión se toma el idioma del perfil (`User.language`; GN → ES).
 * - Cada pedido al backend lleva `X-Lang` (ver utils/api) para que los mensajes
 *   de error también salgan en el idioma elegido.
 *
 * Uso en componentes:
 *   const { t, lang, locale } = useLang();
 *   <h1>{t('Mi Pasaporte', 'Meu Passaporte', 'My Passport')}</h1>
 *   fecha.toLocaleDateString(locale)
 * Fuera de React (utils, constantes): `tr(es, pt, en)` / `currentLang()`.
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export type Lang = 'es' | 'pt' | 'en';

export const LANGS: { id: Lang; flag: string; label: string }[] = [
  { id: 'es', flag: '🇵🇾', label: 'Español' },
  { id: 'pt', flag: '🇧🇷', label: 'Português' },
  { id: 'en', flag: '🇬🇧', label: 'English' },
];

const KEY = 'biopass_lang';

/** ES/GN/PT/EN, es, pt-BR, en-US… → es|pt|en. */
export function normLang(raw?: string | null): Lang | null {
  const l = String(raw || '').trim().toLowerCase();
  if (l.startsWith('pt')) return 'pt';
  if (l.startsWith('en')) return 'en';
  if (l.startsWith('es') || l.startsWith('gn')) return 'es';
  return null;
}

export function detectLang(): Lang {
  try {
    const saved = normLang(localStorage.getItem(KEY));
    if (saved) return saved;
  } catch { /* ignore */ }
  return normLang(typeof navigator !== 'undefined' ? navigator.language : '') || 'es';
}

let current: Lang = detectLang();

/** Idioma actual, para código fuera de React (interceptor de axios, utils). */
export function currentLang(): Lang {
  return current;
}

/** Texto en el idioma actual, para código fuera de React. */
export function tr(es: string, pt: string, en: string): string {
  return current === 'pt' ? pt : current === 'en' ? en : es;
}

/** Locale de fechas: dd/mm en los tres idiomas. */
export function localeOf(l: Lang): string {
  return l === 'pt' ? 'pt-BR' : l === 'en' ? 'en-GB' : 'es-PY';
}

type Ctx = { lang: Lang; setLang: (l: Lang) => void };
const LangCtx = createContext<Ctx>({ lang: current, setLang: () => {} });

const listeners = new Set<(l: Lang) => void>();

/** Cambia el idioma desde cualquier lado (p. ej. después del login, con el del perfil). */
export function setAppLang(l: Lang | string | null | undefined): void {
  const n = typeof l === 'string' ? normLang(l) : null;
  if (!n) return;
  current = n;
  try { localStorage.setItem(KEY, n); } catch { /* ignore */ }
  try { document.documentElement.lang = n; } catch { /* ignore */ }
  listeners.forEach((fn) => fn(n));
}

export const LangProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [lang, setState] = useState<Lang>(current);
  useEffect(() => {
    const fn = (l: Lang) => setState(l);
    listeners.add(fn);
    try { document.documentElement.lang = current; } catch { /* ignore */ }
    return () => { listeners.delete(fn); };
  }, []);
  const value = useMemo<Ctx>(() => ({ lang, setLang: (l: Lang) => setAppLang(l) }), [lang]);
  return <LangCtx.Provider value={value}>{children}</LangCtx.Provider>;
};

export function useLang() {
  const { lang, setLang } = useContext(LangCtx);
  const t = useCallback((es: string, pt: string, en: string) => (lang === 'pt' ? pt : lang === 'en' ? en : es), [lang]);
  return { lang, setLang, t, locale: localeOf(lang) };
}

/** Selector de idioma con banderas. `className` para ubicarlo; `tone="light"` sobre fondos oscuros. */
export const LangSwitcher: React.FC<{ className?: string; tone?: 'default' | 'light' }> = ({ className = '', tone = 'default' }) => {
  const { lang, setLang } = useLang();
  const base = tone === 'light' ? 'bg-white/10 border-white/20' : 'bg-muted border-line';
  return (
    <div role="group" aria-label="Idioma / Language" className={`inline-flex items-center gap-0.5 rounded-xl border p-0.5 ${base} ${className}`}>
      {LANGS.map((l) => (
        <button
          key={l.id}
          type="button"
          title={l.label}
          aria-label={l.label}
          aria-pressed={lang === l.id}
          onClick={() => setLang(l.id)}
          className={`px-1.5 py-0.5 rounded-lg text-base leading-none transition-opacity ${lang === l.id ? 'bg-white/90 dark:bg-white/20 shadow-sm opacity-100' : 'opacity-55 hover:opacity-100'}`}
        >
          <span aria-hidden="true">{l.flag}</span>
        </button>
      ))}
    </div>
  );
};
