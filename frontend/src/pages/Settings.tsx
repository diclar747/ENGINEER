import React, { useEffect, useState } from 'react';
import { api } from '../utils/api';
import { useToast } from '../components/ui/Feedback';
import { Section, Btn, inputCls } from '../components/ui/Layout';
import { PushOptIn } from '../components/PushOptIn';
import { ClientCrypto } from '../utils/crypto';
import { Lock, Phone, MapPin, MapPinned, Loader2, Save, Send, CheckCircle2, LifeBuoy, Mail, Copy } from 'lucide-react';
import { SUPPORT_EMAIL, supportMailto } from '../utils/support';
import { setSessionPin } from '../utils/pinSession';
import { useLang } from '../i18n';

type GeoState = 'unknown' | 'granted' | 'denied' | 'prompt' | 'unsupported';

export const Settings: React.FC = () => {
  const toast = useToast();
  const { t } = useLang();
  const [user, setUser] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    api
      .get('/auth/profile')
      .then((r) => setUser(r.data.user))
      .catch(() => toast.error(t('No se pudo cargar tu cuenta.', 'Não foi possível carregar sua conta.', 'Could not load your account.')))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ───────────────────────────── Domicilio ───────────────────────────── */
  const [address, setAddress] = useState('');
  useEffect(() => {
    if (user) setAddress(user.address || '');
  }, [user]);
  const [savingAddress, setSavingAddress] = useState(false);
  const saveAddress = async () => {
    setSavingAddress(true);
    try {
      await api.put('/medical/profile', { address });
      toast.success(t('Domicilio actualizado.', 'Endereço atualizado.', 'Address updated.'));
    } catch (e: any) {
      toast.error(e?.response?.data?.error || t('No se pudo guardar el domicilio.', 'Não foi possível salvar o endereço.', 'Could not save the address.'));
    } finally {
      setSavingAddress(false);
    }
  };

  /* ───────────────────────────── Teléfono ───────────────────────────── */
  const [newPhone, setNewPhone] = useState('');
  const [phoneOtpSent, setPhoneOtpSent] = useState(false);
  const [phoneCode, setPhoneCode] = useState('');
  const [phoneBusy, setPhoneBusy] = useState(false);

  const requestPhoneOtp = async () => {
    const clean = newPhone.replace(/\D/g, '');
    if (clean.length < 7) {
      toast.error(t('Ingresá el número completo, con código de país (ej: 595981123456).', 'Digite o número completo, com código do país (ex: 5511987654321).', 'Enter the full number, with country code (e.g. 595981123456).'));
      return;
    }
    setPhoneBusy(true);
    try {
      await api.post('/auth/phone/request-otp', { newPhone: clean });
      setPhoneOtpSent(true);
      toast.success(t('Código enviado por WhatsApp al número nuevo.', 'Código enviado pelo WhatsApp para o número novo.', 'Code sent on WhatsApp to the new number.'));
    } catch (e: any) {
      toast.error(e?.response?.data?.error || t('No se pudo enviar el código.', 'Não foi possível enviar o código.', 'Could not send the code.'));
    } finally {
      setPhoneBusy(false);
    }
  };

  const confirmPhoneChange = async () => {
    setPhoneBusy(true);
    try {
      const clean = newPhone.replace(/\D/g, '');
      const { data } = await api.put('/auth/phone', { newPhone: clean, code: phoneCode });
      setUser((u: any) => ({ ...u, phoneNumber: data.phoneNumber }));
      try {
        const stored = JSON.parse(localStorage.getItem('biopass_user') || '{}');
        localStorage.setItem('biopass_user', JSON.stringify({ ...stored, phoneNumber: data.phoneNumber }));
      } catch {
        /* noop */
      }
      toast.success(t('Teléfono actualizado. Usalo la próxima vez que inicies sesión.', 'Telefone atualizado. Use-o da próxima vez que entrar.', 'Phone updated. Use it the next time you sign in.'));
      setNewPhone('');
      setPhoneOtpSent(false);
      setPhoneCode('');
    } catch (e: any) {
      toast.error(e?.response?.data?.error || t('Código incorrecto o vencido.', 'Código incorreto ou expirado.', 'Incorrect or expired code.'));
    } finally {
      setPhoneBusy(false);
    }
  };

  /* ───────────────────────── PIN de seguridad ───────────────────────── */
  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [pinBusy, setPinBusy] = useState(false);

  const changePin = async () => {
    if (!/^\d{4}$/.test(currentPin)) { toast.error(t('Ingresá tu PIN actual (4 dígitos).', 'Digite seu PIN atual (4 dígitos).', 'Enter your current PIN (4 digits).')); return; }
    if (!/^\d{4}$/.test(newPin)) { toast.error(t('El PIN nuevo debe tener 4 dígitos.', 'O PIN novo deve ter 4 dígitos.', 'The new PIN must have 4 digits.')); return; }
    if (newPin !== confirmPin) { toast.error(t('La confirmación no coincide con el PIN nuevo.', 'A confirmação não coincide com o PIN novo.', 'The confirmation does not match the new PIN.')); return; }
    setPinBusy(true);
    try {
      // Si hay bóveda cifrada, se descifra con el PIN actual (esto YA valida que sea
      // correcto del lado del cliente) y se reencripta con el PIN nuevo, misma sal —
      // el server igual reverifica el PIN actual contra el hash antes de aplicar nada.
      let encryptedMedicalBlob: string | undefined;
      if (user?.encryptedMedicalBlob && user?.encryptionSalt) {
        const data = await ClientCrypto.decryptMedicalBlob(user.encryptedMedicalBlob, currentPin, user.encryptionSalt);
        encryptedMedicalBlob = await ClientCrypto.encryptMedicalBlob(data, newPin, user.encryptionSalt);
      }
      await api.put('/auth/pin', { currentPin, newPin, encryptedMedicalBlob });
      setUser((u: any) => (encryptedMedicalBlob ? { ...u, encryptedMedicalBlob } : u));
      // El caché en memoria de la exportación tenía el PIN viejo — actualizarlo,
      // si no la próxima descarga fallaría contra el PIN nuevo hasta re-loguear.
      setSessionPin(newPin);
      toast.success(t('PIN actualizado.', 'PIN atualizado.', 'PIN updated.'));
      setCurrentPin('');
      setNewPin('');
      setConfirmPin('');
    } catch (e: any) {
      toast.error(e?.message || e?.response?.data?.error || t('No se pudo cambiar el PIN.', 'Não foi possível alterar o PIN.', 'Could not change the PIN.'));
    } finally {
      setPinBusy(false);
    }
  };

  /* ─────────────────────────────  Ubicación  ────────────────────────────
   * Simple estado de permiso del navegador, mismo patrón que las notificaciones
   * push — no hay todavía una función que use la ubicación del titular, pero
   * activarla acá deja el permiso listo para cuando la haya (recordatorios
   * por cercanía, ficha con dirección georreferenciada, etc.). */
  const [geoState, setGeoState] = useState<GeoState>('unknown');
  const [geoBusy, setGeoBusy] = useState(false);

  useEffect(() => {
    if (!('geolocation' in navigator)) {
      setGeoState('unsupported');
      return;
    }
    if ('permissions' in navigator) {
      (navigator as any).permissions
        .query({ name: 'geolocation' })
        .then((p: any) => {
          setGeoState(p.state);
          p.onchange = () => setGeoState(p.state);
        })
        .catch(() => setGeoState('prompt'));
    } else {
      setGeoState('prompt');
    }
  }, []);

  const requestGeo = () => {
    setGeoBusy(true);
    navigator.geolocation.getCurrentPosition(
      () => {
        setGeoState('granted');
        setGeoBusy(false);
        toast.success(t('Ubicación activada en este dispositivo.', 'Localização ativada neste dispositivo.', 'Location enabled on this device.'));
      },
      () => {
        setGeoState('denied');
        setGeoBusy(false);
        toast.error(t('No se pudo activar — revisá los permisos del navegador.', 'Não foi possível ativar — verifique as permissões do navegador.', 'Could not enable it — check your browser permissions.'));
      },
      { enableHighAccuracy: false, timeout: 8000 }
    );
  };

  if (loading) {
    return (
      <div className="flex justify-center py-16">
        <Loader2 className="w-6 h-6 animate-spin text-teal-500" />
      </div>
    );
  }

  return (
    <div className="space-y-5 sm:space-y-6 max-w-2xl">
      <div>
        <h1 className="text-2xl sm:text-3xl font-black text-fg tracking-tight">{t('Configuración', 'Configurações', 'Settings')}</h1>
        <p className="text-xs sm:text-sm text-fg-muted mt-1">{t('Tu cuenta, seguridad y notificaciones.', 'Sua conta, segurança e notificações.', 'Your account, security and notifications.')}</p>
      </div>

      {/* Domicilio */}
      <Section title={t('Domicilio', 'Endereço', 'Address')} icon={<MapPin className="w-4 h-4" />}>
        <label className="text-xs font-semibold text-fg-muted">{t('Dirección completa', 'Endereço completo', 'Full address')}</label>
        <textarea
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          rows={2}
          placeholder={t('Calle, número, barrio y ciudad', 'Rua, número, bairro e cidade', 'Street, number, neighborhood and city')}
          className={`${inputCls} w-full mt-1.5 resize-none`}
        />
        <Btn variant="primary" icon={savingAddress ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} onClick={saveAddress} disabled={savingAddress} className="mt-3">
          {t('Guardar domicilio', 'Salvar endereço', 'Save address')}
        </Btn>
      </Section>

      {/* Teléfono */}
      <Section title={t('Número de teléfono', 'Número de telefone', 'Phone number')} icon={<Phone className="w-4 h-4" />}>
        <p className="text-xs text-fg-muted mb-3">
          {t('Actual:', 'Atual:', 'Current:')} <span className="font-mono text-fg font-bold">{user?.phoneNumber}</span>
        </p>
        {!phoneOtpSent ? (
          <>
            <label className="text-xs font-semibold text-fg-muted">{t('Número nuevo', 'Número novo', 'New number')}</label>
            <input
              value={newPhone}
              onChange={(e) => setNewPhone(e.target.value)}
              inputMode="numeric"
              placeholder="595981123456"
              className={`${inputCls} w-full mt-1.5`}
            />
            <p className="mt-1.5 text-[11px] text-fg-muted">{t('Te mandamos un código por WhatsApp al número nuevo para confirmarlo.', 'Enviamos um código pelo WhatsApp para o número novo para confirmá-lo.', 'We send a code on WhatsApp to the new number to confirm it.')}</p>
            <Btn variant="primary" icon={phoneBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />} onClick={requestPhoneOtp} disabled={phoneBusy} className="mt-3">
              {t('Enviar código', 'Enviar código', 'Send code')}
            </Btn>
          </>
        ) : (
          <>
            <label className="text-xs font-semibold text-fg-muted">{t('Código recibido en', 'Código recebido em', 'Code received at')} {newPhone}</label>
            <input
              value={phoneCode}
              onChange={(e) => setPhoneCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              inputMode="numeric"
              placeholder="000000"
              className={`${inputCls} w-full mt-1.5 tracking-[0.3em] font-mono text-center`}
            />
            <div className="mt-3 flex flex-wrap gap-2">
              <Btn variant="primary" icon={phoneBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />} onClick={confirmPhoneChange} disabled={phoneBusy || phoneCode.length !== 6}>
                {t('Confirmar', 'Confirmar', 'Confirm')}
              </Btn>
              <Btn variant="ghost" onClick={() => { setPhoneOtpSent(false); setPhoneCode(''); }} disabled={phoneBusy}>
                {t('Cancelar', 'Cancelar', 'Cancel')}
              </Btn>
            </div>
          </>
        )}
      </Section>

      {/* PIN */}
      <Section title={t('Cambiar PIN de seguridad', 'Alterar PIN de segurança', 'Change security PIN')} icon={<Lock className="w-4 h-4" />}>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="text-xs font-semibold text-fg-muted">{t('PIN actual', 'PIN atual', 'Current PIN')}</label>
            <input
              value={currentPin}
              onChange={(e) => setCurrentPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
              inputMode="numeric"
              type="password"
              placeholder="••••"
              className={`${inputCls} w-full mt-1.5 tracking-[0.4em] text-center`}
            />
          </div>
          <div>
            <label className="text-xs font-semibold text-fg-muted">{t('PIN nuevo', 'PIN novo', 'New PIN')}</label>
            <input
              value={newPin}
              onChange={(e) => setNewPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
              inputMode="numeric"
              type="password"
              placeholder="••••"
              className={`${inputCls} w-full mt-1.5 tracking-[0.4em] text-center`}
            />
          </div>
          <div>
            <label className="text-xs font-semibold text-fg-muted">{t('Confirmar PIN nuevo', 'Confirmar PIN novo', 'Confirm new PIN')}</label>
            <input
              value={confirmPin}
              onChange={(e) => setConfirmPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
              inputMode="numeric"
              type="password"
              placeholder="••••"
              className={`${inputCls} w-full mt-1.5 tracking-[0.4em] text-center`}
            />
          </div>
        </div>
        <Btn variant="primary" icon={pinBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Lock className="w-3.5 h-3.5" />} onClick={changePin} disabled={pinBusy} className="mt-3.5">
          {t('Cambiar PIN', 'Alterar PIN', 'Change PIN')}
        </Btn>
      </Section>

      {/* Notificaciones push */}
      <PushOptIn />

      {/* Ubicación */}
      <Section title={t('Ubicación', 'Localização', 'Location')} icon={<MapPinned className="w-4 h-4" />}>
        {geoState === 'unsupported' && (
          <p className="text-xs text-fg-muted">{t('Este navegador no soporta ubicación.', 'Este navegador não suporta localização.', 'This browser does not support location.')}</p>
        )}
        {geoState === 'granted' && (
          <p className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center gap-1.5 font-semibold">
            <CheckCircle2 className="w-4 h-4" /> {t('Ubicación activada en este dispositivo.', 'Localização ativada neste dispositivo.', 'Location enabled on this device.')}
          </p>
        )}
        {geoState === 'denied' && (
          <p className="text-xs text-amber-600 dark:text-amber-400">
            {t('Bloqueada en el navegador — habilitala desde el ícono de candado / ajustes del sitio.', 'Bloqueada no navegador — habilite-a pelo ícone de cadeado / configurações do site.', 'Blocked in the browser — enable it from the padlock icon / site settings.')}
          </p>
        )}
        {(geoState === 'prompt' || geoState === 'unknown') && (
          <>
            <p className="text-xs text-fg-soft mb-3">{t('Dejá lista la ubicación de este dispositivo para futuras funciones (recordatorios cercanos, ficha georreferenciada).', 'Deixe a localização deste dispositivo pronta para funções futuras (lembretes por proximidade, ficha georreferenciada).', 'Get this device’s location ready for upcoming features (nearby reminders, geo-referenced record).')}</p>
            <Btn variant="primary" icon={geoBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <MapPinned className="w-3.5 h-3.5" />} onClick={requestGeo} disabled={geoBusy}>
              {t('Activar ubicación', 'Ativar localização', 'Enable location')}
            </Btn>
          </>
        )}
      </Section>

      {/* Soporte */}
      <Section title={t('Ayuda y soporte', 'Ajuda e suporte', 'Help and support')} icon={<LifeBuoy className="w-4 h-4" />}>
        <p className="text-xs text-fg-soft mb-3">
          {t('¿Tenés un problema con tu cuenta, tus pagos o necesitás asistencia? Escribinos y te respondemos por correo.', 'Tem um problema com sua conta, seus pagamentos ou precisa de ajuda? Escreva para nós e respondemos por e-mail.', 'Having a problem with your account or payments, or need help? Write to us and we’ll reply by email.')}
        </p>
        <p className="text-sm font-bold text-fg break-all mb-3">{SUPPORT_EMAIL}</p>
        <div className="flex flex-wrap gap-2">
          <a href={supportMailto(t('Soporte Bio-Pass', 'Suporte Bio-Pass', 'Bio-Pass Support'))}>
            <Btn variant="primary" icon={<Mail className="w-3.5 h-3.5" />}>{t('Escribir a soporte', 'Escrever ao suporte', 'Email support')}</Btn>
          </a>
          <Btn
            icon={<Copy className="w-3.5 h-3.5" />}
            onClick={() => {
              navigator.clipboard?.writeText(SUPPORT_EMAIL).then(() => toast.success(t('Correo copiado', 'E-mail copiado', 'Email copied'))).catch(() => {});
            }}
          >
            {t('Copiar correo', 'Copiar e-mail', 'Copy email')}
          </Btn>
        </div>
      </Section>
    </div>
  );
};
