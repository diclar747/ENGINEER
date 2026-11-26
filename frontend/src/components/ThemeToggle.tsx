import React from 'react';
import { Sun, Moon } from 'lucide-react';
import { useTheme } from '../theme';
import { useLang } from '../i18n';

/** Compact light ⇄ dark switch. */
export const ThemeToggle: React.FC<{ className?: string }> = ({ className = '' }) => {
  const { resolved, toggle } = useTheme();
  const { t } = useLang();
  const dark = resolved === 'dark';
  return (
    <button
      onClick={toggle}
      aria-label={dark ? t('Cambiar a modo claro', 'Mudar para modo claro', 'Switch to light mode') : t('Cambiar a modo oscuro', 'Mudar para modo escuro', 'Switch to dark mode')}
      title={dark ? t('Modo claro', 'Modo claro', 'Light mode') : t('Modo oscuro', 'Modo escuro', 'Dark mode')}
      className={`p-2 rounded-xl border border-line bg-muted/60 text-fg-soft hover:text-fg hover:border-teal-500/40 transition-colors ${className}`}
    >
      {dark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
    </button>
  );
};
