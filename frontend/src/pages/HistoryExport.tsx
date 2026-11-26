import React, { useState } from 'react';
import { api } from '../utils/api';
import { Download, ShieldCheck, Lock, Clock, FileArchive, CheckCircle2, AlertTriangle, KeyRound, Loader2 } from 'lucide-react';
import { PinModal } from '../components/PinModal';
import { getSessionPin, setSessionPin, clearSessionPin } from '../utils/pinSession';
import { useLang } from '../i18n';

export const HistoryExport: React.FC = () => {
  const { t, locale } = useLang();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [exportData, setExportData] = useState<any>(null);
  const [autoLoading, setAutoLoading] = useState(false);

  // Forzar la descarga de una: antes había que generar el ZIP y DESPUÉS tocar un
  // segundo link más abajo para bajarlo de verdad — mucha gente se quedaba en el
  // primer paso pensando que ya había descargado algo. Trayendo el archivo como
  // blob y disparando el <a download> nosotros mismos, queda todo en un solo clic
  // (y evita que el navegador solo "navegue" al archivo en vez de guardarlo).
  const triggerDownload = async (downloadUrl: string, filename: string) => {
    const res = await fetch(downloadUrl);
    if (!res.ok) throw new Error(t('No se pudo descargar el archivo generado.', 'Não foi possível baixar o arquivo gerado.', 'Could not download the generated file.'));
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10000);
  };

  const handleExport = async (pin: string) => {
    const res = await api.post('/export/full-vault', { pin });
    setExportData(res.data);
    setSessionPin(pin);
    try {
      await triggerDownload(res.data.downloadUrl, res.data.filename);
    } catch {
      // El ZIP se generó bien igual — si falla solo la descarga automática (red,
      // etc.), queda el link manual de la tarjeta de abajo como respaldo.
    }
  };

  // Ya escribió el PIN correcto al iniciar sesión en esta pestaña — no hace
  // falta repedirlo para generar el ZIP. Si el servidor lo rechaza (p. ej. lo
  // cambió en otra pestaña), se descarta el caché y se pide de nuevo.
  const handleDownloadClick = async () => {
    const cachedPin = getSessionPin();
    if (!cachedPin) {
      setIsModalOpen(true);
      return;
    }
    setAutoLoading(true);
    try {
      await handleExport(cachedPin);
    } catch {
      clearSessionPin();
      setIsModalOpen(true);
    } finally {
      setAutoLoading(false);
    }
  };

  return (
    <div className="max-w-3xl space-y-5 sm:space-y-6">
      <div>
        <h1 className="text-2xl sm:text-3xl font-black text-fg tracking-tight flex items-center gap-3">
          <Download className="w-7 h-7 sm:w-8 sm:h-8 text-teal-600 dark:text-teal-400" />
          <span>{t('Exportación de Historial Médico (Data Portability)', 'Exportação do Histórico Médico (Portabilidade de Dados)', 'Medical History Export (Data Portability)')}</span>
        </h1>
        <p className="text-xs sm:text-sm text-fg-muted mt-1">
          {t('Portabilidad de datos clínica y legal garantizada bajo el protocolo internacional GDPR y LGPD.', 'Portabilidade de dados clínica e legal garantida pelo protocolo internacional GDPR e LGPD.', 'Clinical and legal data portability guaranteed under the international GDPR and LGPD frameworks.')}
        </p>
      </div>

      {/* Hero Card */}
      <div className="bg-card border border-line rounded-3xl p-6 sm:p-12 shadow-2xl text-center space-y-6">
        <div className="w-20 h-20 rounded-3xl bg-teal-500/10 text-teal-600 dark:text-teal-400 border border-teal-500/20 mx-auto flex items-center justify-center shadow-inner">
          <FileArchive className="w-10 h-10" />
        </div>

        <div className="max-w-xl mx-auto">
          <h2 className="text-xl sm:text-2xl font-bold text-fg">{t('Descargar Bóveda Clínica Completa', 'Baixar Cofre Clínico Completo', 'Download Full Clinical Vault')}</h2>
          <p className="text-xs sm:text-sm text-fg-soft mt-2 leading-relaxed">
            {t('Empaqueta todos tus documentos de identidad, estudios de laboratorio, radiografías, registros de escaneo forense y fichas de rescate en un único archivo', 'Reúne todos os seus documentos de identidade, exames de laboratório, radiografias, registros forenses de leitura e fichas de resgate em um único arquivo', 'Bundles all your ID documents, lab test results, X-rays, forensic scan logs and rescue records into a single')}{' '}<strong>{t('ZIP protegido con tu PIN de 4 dígitos', 'ZIP protegido com seu PIN de 4 dígitos', 'ZIP file protected with your 4-digit PIN')}</strong>.
          </p>
          <p className="text-[11px] text-fg-muted mt-2">
            {t('Requiere', 'Requer', 'Requires')} <strong>7-Zip</strong> (Windows) {t('o', 'ou', 'or')} <strong>Keka</strong> (Mac) {t('para abrirlo — el descompresor nativo del sistema no soporta el cifrado AES-256.', 'para abri-lo — o descompactador nativo do sistema não suporta a criptografia AES-256.', 'to open it — the system’s built-in unzipper does not support AES-256 encryption.')}
          </p>
        </div>

        {/* Big Button */}
        <div>
          <button
            onClick={handleDownloadClick}
            disabled={autoLoading}
            className="w-full sm:w-auto px-8 py-4 sm:py-5 rounded-2xl bg-gradient-to-r from-teal-600 to-emerald-600 hover:from-teal-500 hover:to-emerald-500 disabled:opacity-60 text-white font-black text-sm sm:text-base shadow-2xl shadow-teal-500/25 hover:scale-105 active:scale-95 transition-all flex items-center justify-center gap-3 mx-auto"
          >
            {autoLoading ? <Loader2 className="w-5 h-5 sm:w-6 sm:h-6 animate-spin" /> : <Download className="w-5 h-5 sm:w-6 sm:h-6" />}
            <span>{autoLoading ? t('GENERANDO ZIP…', 'GERANDO ZIP…', 'GENERATING ZIP…') : t('DESCARGAR HISTORIAL COMPLETO', 'BAIXAR HISTÓRICO COMPLETO', 'DOWNLOAD FULL HISTORY')}</span>
          </button>
        </div>

        {/* Security Specs */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-left pt-6 border-t border-line">
          <div className="flex items-start space-x-3 p-3.5 rounded-2xl bg-panel border border-line">
            <Lock className="w-5 h-5 text-teal-600 dark:text-teal-400 shrink-0 mt-0.5" />
            <div>
              <span className="text-xs font-bold text-fg block">{t('Cifrado AES-256', 'Criptografia AES-256', 'AES-256 encryption')}</span>
              <span className="text-[11px] text-fg-muted">{t('La clave del ZIP es tu PIN', 'A senha do ZIP é seu PIN', 'The ZIP password is your PIN')}</span>
            </div>
          </div>
          <div className="flex items-start space-x-3 p-3.5 rounded-2xl bg-panel border border-line">
            <Clock className="w-5 h-5 text-cyan-600 dark:text-cyan-400 shrink-0 mt-0.5" />
            <div>
              <span className="text-xs font-bold text-fg block">{t('Enlace Temporal', 'Link Temporário', 'Temporary Link')}</span>
              <span className="text-[11px] text-fg-muted">{t('Expira en 24 horas', 'Expira em 24 horas', 'Expires in 24 hours')}</span>
            </div>
          </div>
          <div className="flex items-start space-x-3 p-3.5 rounded-2xl bg-panel border border-line">
            <ShieldCheck className="w-5 h-5 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
            <div>
              <span className="text-xs font-bold text-fg block">GDPR / LGPD</span>
              <span className="text-[11px] text-fg-muted">{t('100% Autoservicio', '100% Autoatendimento', '100% Self-service')}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Export Output */}
      {exportData && (
        <div className="bg-emerald-50 dark:bg-emerald-950/50 border-2 border-emerald-500/40 rounded-3xl p-5 sm:p-6 shadow-xl space-y-4 animate-fadeIn">
          <div className="flex items-center space-x-3">
            <div className="p-2.5 rounded-2xl bg-emerald-500/20 text-emerald-600 dark:text-emerald-300">
              <CheckCircle2 className="w-6 h-6" />
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-bold text-fg">{t('¡Listo! La descarga ya arrancó sola.', 'Pronto! O download já começou sozinho.', 'Done! The download started automatically.')}</h3>
              <p className="text-xs text-emerald-600 dark:text-emerald-300">
                {t('Archivo:', 'Arquivo:', 'File:')} {exportData.filename} • {t('Expira el:', 'Expira em:', 'Expires on:')} {new Date(exportData.expiresAt).toLocaleString(locale)}
              </p>
            </div>
          </div>

          <div className="p-4 bg-panel rounded-2xl border border-line flex flex-col sm:flex-row items-center justify-between gap-3">
            <span className="text-xs text-fg-muted">{t('¿No bajó nada a tu carpeta de Descargas? Probá de nuevo acá:', 'Nada foi baixado na sua pasta de Downloads? Tente de novo aqui:', 'Nothing landed in your Downloads folder? Try again here:')}</span>
            <button
              onClick={() => triggerDownload(exportData.downloadUrl, exportData.filename)}
              className="w-full sm:w-auto px-6 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-md shadow-emerald-600/30 shrink-0 flex items-center justify-center gap-2 transition-colors"
            >
              <Download className="w-4 h-4" />
              <span>{t('Descargar ZIP', 'Baixar ZIP', 'Download ZIP')}</span>
            </button>
          </div>

          <div className="p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-500/30 flex items-start gap-2.5 text-[11px] text-amber-800 dark:text-amber-300 leading-relaxed">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>
              {t('Este ZIP usa cifrado', 'Este ZIP usa criptografia', 'This ZIP uses')} <strong>AES-256</strong>
              {t(
                ', más fuerte que el clásico. Si tu computadora dice que el archivo está "dañado" al abrirlo, es porque el descompresor nativo de Windows o Mac no soporta AES-256 — no es un error de la descarga. Instalá',
                ', mais forte que a clássica. Se o seu computador disser que o arquivo está "corrompido" ao abri-lo, é porque o descompactador nativo do Windows ou Mac não suporta AES-256 — não é um erro do download. Instale o',
                ' encryption, stronger than the classic one. If your computer says the file is "damaged" when opening it, that is because the built-in Windows or Mac unzipper does not support AES-256 — it is not a download error. Install',
              )}{' '}
              <strong>7-Zip</strong> (Windows) {t('o', 'ou', 'or')} <strong>Keka</strong> (Mac),{' '}
              {t('ambos gratis, y abrilo con esa app usando tu PIN.', 'ambos gratuitos, e abra-o com esse app usando seu PIN.', 'both free, and open it with that app using your PIN.')}
            </span>
          </div>
        </div>
      )}

      {/* Modal */}
      <PinModal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        onSubmit={handleExport}
        title={t('Confirmar con PIN de Seguridad', 'Confirmar com PIN de Segurança', 'Confirm with Security PIN')}
        description={t('El archivo ZIP descargado estará protegido con tu PIN mediante cifrado criptográfico AES-256.', 'O arquivo ZIP baixado estará protegido com seu PIN por criptografia AES-256.', 'The downloaded ZIP file will be protected with your PIN using AES-256 encryption.')}
      />
    </div>
  );
};
