import { tr } from '../i18n';

/** Correo de soporte que se muestra en toda la app (mismo que usa el bot de WhatsApp). */
export const SUPPORT_EMAIL = 'doorway.cortex.bio.pass@cardnet-ltda.com';

export const supportMailto = (subject = tr('Consulta Bio-Pass', 'Dúvida Bio-Pass', 'Bio-Pass inquiry')) =>
  `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}`;
