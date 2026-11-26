import React, { useState, useEffect } from 'react';
import { api } from '../utils/api';
import { Lock, Globe, CheckCircle2, Clock } from 'lucide-react';
import { useLang } from '../i18n';

type AuditLog = {
  id: string;
  scannedAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  mode: 'EMERGENCY_NO_PIN' | 'CONSULTATION_PIN';
  city: string | null;
  country: string | null;
  gpsFixed: boolean;
  alertSentViaWhatsApp: boolean;
};

export const AuditLogs: React.FC = () => {
  const { t, locale } = useLang();
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    fetchLogs();
  }, []);

  const fetchLogs = async () => {
    try {
      const res = await api.get('/audit-logs');
      setLogs(res.data.logs || []);
    } catch (err) {
      console.error(err);
      setError(t('No se pudo cargar el historial de accesos.', 'Não foi possível carregar o histórico de acessos.', 'Could not load the access history.'));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-5 sm:space-y-6">
      <div>
        <h1 className="text-2xl sm:text-3xl font-black text-fg tracking-tight flex items-center gap-3">
          <Lock className="w-7 h-7 sm:w-8 sm:h-8 text-teal-600 dark:text-teal-400" />
          <span>{t('Registro Forense de Auditoría & Trazabilidad', 'Registro Forense de Auditoria & Rastreabilidade', 'Forensic Audit & Traceability Log')}</span>
        </h1>
        <p className="text-xs sm:text-sm text-fg-muted mt-1">
          {t('Historial de escaneos del QR y aperturas médicas, con ubicación disponible y estado de la alerta por WhatsApp.', 'Histórico de leituras do QR e aberturas médicas, com a localização disponível e o status do alerta pelo WhatsApp.', 'History of QR scans and medical openings, with available location and WhatsApp alert status.')}
        </p>
      </div>

      {/* Audit Card: Mobile Cards + Desktop Table */}
      <div className="bg-card border border-line rounded-3xl p-4 sm:p-8 shadow-2xl overflow-hidden">
        {loading && <p className="text-sm text-fg-muted py-8 text-center">{t('Cargando accesos…', 'Carregando acessos…', 'Loading access log…')}</p>}
        {error && <p role="alert" className="text-sm text-rose-600 py-8 text-center">{error}</p>}
        {!loading && !error && logs.length === 0 && <p className="text-sm text-fg-muted py-8 text-center">{t('Todavía no hay escaneos ni accesos médicos registrados.', 'Ainda não há leituras nem acessos médicos registrados.', 'No scans or medical accesses recorded yet.')}</p>}
        {!loading && !error && logs.length > 0 && <>
        
        {/* Mobile View: Cards (< md) */}
        <div className="md:hidden space-y-3.5">
          {logs.map((log) => (
            <div key={log.id} className="p-4 rounded-2xl bg-panel border border-line space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs text-fg-muted">
                  <Clock className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                  <span>{new Date(log.scannedAt).toLocaleString(locale)}</span>
                </div>
                {log.mode === 'EMERGENCY_NO_PIN' ? (
                  <span className="px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-300 border border-rose-500/30 font-bold text-[10px]">
                    🚨 {t('Emergencia', 'Emergência', 'Emergency')}
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded-full bg-teal-500/15 text-teal-600 dark:text-teal-300 border border-teal-500/30 font-bold text-[10px]">
                    🩺 {t('Consulta (PIN)', 'Consulta (PIN)', 'Consultation (PIN)')}
                  </span>
                )}
              </div>

              <div className="flex items-center justify-between text-xs pt-1 border-t border-line/80">
                <div className="flex items-center gap-1.5 text-fg">
                  <Globe className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                  <span className="font-semibold">{log.city}, {log.country}</span>
                </div>
                <span className="font-mono text-[11px] text-fg-muted">{log.ipAddress}</span>
              </div>

              <div className="text-[11px] text-fg-muted truncate">
                {log.userAgent}
              </div>

              <div className="flex items-center justify-between pt-1 text-[11px]">
                <span className="text-fg-muted">{t('Alerta WhatsApp:', 'Alerta WhatsApp:', 'WhatsApp alert:')}</span>
                {log.alertSentViaWhatsApp ? (
                  <span className="flex items-center gap-1 text-emerald-600 dark:text-emerald-400 font-semibold">
                    <CheckCircle2 className="w-3.5 h-3.5" /> {t('Bot confirmó envío', 'Bot confirmou envio', 'Bot confirmed delivery')}
                  </span>
                ) : (
                  <span className="text-fg-muted">{t('No enviada', 'Não enviado', 'Not sent')}</span>
                )}
              </div>
            </div>
          ))}
        </div>

        {/* Desktop View: Table (>= md) */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-line text-[11px] font-black uppercase tracking-wider text-fg-muted">
                <th className="pb-4">{t('Fecha & Hora', 'Data & Hora', 'Date & Time')}</th>
                <th className="pb-4">{t('Modo de Acceso', 'Modo de Acesso', 'Access Mode')}</th>
                <th className="pb-4">{t('Ubicación Geolocalizada', 'Localização Geolocalizada', 'Geolocated Location')}</th>
                <th className="pb-4">{t('Dirección IP & Dispositivo', 'Endereço IP & Dispositivo', 'IP Address & Device')}</th>
                <th className="pb-4">{t('Alerta WhatsApp', 'Alerta WhatsApp', 'WhatsApp Alert')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/60 text-xs">
              {logs.map((log) => (
                <tr key={log.id} className="hover:bg-muted/30 transition-colors">
                  <td className="py-4 font-mono text-fg-soft">
                    <div className="flex items-center space-x-2">
                      <Clock className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                      <span>{new Date(log.scannedAt).toLocaleString(locale)}</span>
                    </div>
                  </td>
                  <td className="py-4">
                    {log.mode === 'EMERGENCY_NO_PIN' ? (
                      <span className="px-2.5 py-1 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-300 border border-rose-500/30 font-bold text-[10px]">
                        🚨 {t('Emergencia (Público)', 'Emergência (Público)', 'Emergency (Public)')}
                      </span>
                    ) : (
                      <span className="px-2.5 py-1 rounded-full bg-teal-500/15 text-teal-600 dark:text-teal-300 border border-teal-500/30 font-bold text-[10px]">
                        🩺 {t('Consulta Médica (PIN)', 'Consulta Médica (PIN)', 'Medical Consultation (PIN)')}
                      </span>
                    )}
                  </td>
                  <td className="py-4">
                    <div className="flex items-center space-x-1.5 text-fg font-medium">
                      <Globe className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" />
                      <span>{log.city}, {log.country}</span>
                    </div>
                  </td>
                  <td className="py-4">
                    <div>
                      <span className="font-mono text-fg-soft">{log.ipAddress}</span>
                      <p className="text-[10px] text-fg-muted mt-0.5">{log.userAgent}</p>
                    </div>
                  </td>
                  <td className="py-4">
                    {log.alertSentViaWhatsApp ? (
                      <span className="flex items-center space-x-1 text-emerald-600 dark:text-emerald-400 font-semibold text-[11px]">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{t('Bot confirmó envío', 'Bot confirmou envio', 'Bot confirmed delivery')}</span>
                      </span>
                    ) : (
                      <span className="text-fg-muted">{t('No enviada', 'Não enviado', 'Not sent')}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        </>}
      </div>
    </div>
  );
};
