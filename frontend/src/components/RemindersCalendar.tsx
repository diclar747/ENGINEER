import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CalendarClock, Plus, Trash2, Loader2, Pause, Play,
  ChevronLeft, ChevronRight, Stethoscope, Pill, X, Pencil, Check,
} from 'lucide-react';
import { api } from '../utils/api';
import { useToast } from './ui/Feedback';
import { useLang, type Lang } from '../i18n';

const TZ = 'America/Asuncion';

interface Reminder {
  id: string;
  kind: 'MED' | 'APPOINTMENT';
  scheduleKind?: 'CLOCK' | 'INTERVAL' | null;
  medication: string;
  dose?: string | null;
  times: string[];
  intervalHours?: number | null;
  anchorAt?: string | null;
  nextDoseAt?: string | null;
  leadMinutes?: number | null;
  startsAt?: string | null;
  endsAt?: string | null;
  whenAt?: string | null;
  active: boolean;
}

/** Una ocurrencia puntual (una toma o un turno) ubicada en el calendario. */
interface Occ {
  at: Date;
  kind: 'MED' | 'APPOINTMENT';
  label: string;
  sub?: string;
  r: Reminder;
}

type View = 'month' | 'week' | 'day';
type T = (es: string, pt: string, en: string) => string;

const leadOpts = (t: T): Array<{ v: number; label: string }> => [
  { v: 30, label: t('30 min antes', '30 min antes', '30 min before') },
  { v: 60, label: t('1 hora antes', '1 hora antes', '1 hour before') },
  { v: 120, label: t('2 horas antes', '2 horas antes', '2 hours before') },
  { v: 180, label: t('3 horas antes', '3 horas antes', '3 hours before') },
  { v: 1440, label: t('1 día antes', '1 dia antes', '1 day before') },
];
const INTERVAL_OPTS = [2, 3, 4, 6, 8, 12, 24, 48, 72];
const WEEKDAYS: Record<Lang, string[]> = {
  es: ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'],
  pt: ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'],
  en: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
};
const MONTHS: Record<Lang, string[]> = {
  es: ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'],
  pt: ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'],
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
};
const HOURS = Array.from({ length: 18 }, (_, i) => i + 6); // 06:00 – 23:00 en la grilla horaria

const inp = 'bg-panel border border-line rounded-lg px-2.5 py-1.5 text-xs text-fg outline-none focus:border-teal-500';

// --- Fechas: todo el andamiaje del calendario trabaja con claves "YYYY-MM-DD"
//     y solo se cruza a Date en el borde -03:00 (Paraguay no usa DST desde 2024). ---
const dayKey = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: TZ });
const hhmm = (d: Date) => d.toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const pyHour = (d: Date) => parseInt(hhmm(d).slice(0, 2), 10);
const todayKey = () => dayKey(new Date());
const isoAt = (key: string, time = '00:00') => new Date(`${key}T${time}:00-03:00`);
const isoFromLocal = (key: string, time: string) => isoAt(key, time).toISOString();
const addDaysKey = (key: string, n: number) => {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const addMonthsKey = (key: string, n: number) => {
  const [y, m] = key.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + n, 1));
  return dt.toISOString().slice(0, 10);
};
/** 0 = domingo … 6 = sábado, para la clave dada (sin depender del huso del navegador). */
const weekdayOf = (key: string) => new Date(`${key}T00:00:00Z`).getUTCDay();
const startOfWeekKey = (key: string) => addDaysKey(key, -weekdayOf(key));
const startOfMonthKey = (key: string) => `${key.slice(0, 7)}-01`;
const monthOf = (key: string) => key.slice(0, 7);

const nowLocalInput = () => new Date().toLocaleString('sv-SE', { timeZone: TZ }).slice(0, 16).replace(' ', 'T');
const localInputToIso = (v: string) => new Date(`${v}:00-03:00`).toISOString();
const isoToDateInput = (iso: string) => dayKey(new Date(iso));
const isoToTimeInput = (iso: string) => hhmm(new Date(iso));
const fmtDM = (iso: string, locale: string) => new Date(iso).toLocaleDateString(locale, { timeZone: TZ, day: '2-digit', month: '2-digit' });
const fmtDayLong = (key: string, locale: string) =>
  isoAt(key, '12:00').toLocaleDateString(locale, { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' });
/** "cada 8 h" · "cada 2 días" (intervalo múltiplo de 24 h). */
const intervalLabel = (h: number, t: T) =>
  h % 24 === 0
    ? (h === 24 ? t('cada 24 h', 'a cada 24 h', 'every 24 h') : t(`cada ${h / 24} días`, `a cada ${h / 24} dias`, `every ${h / 24} days`))
    : t(`cada ${h} h`, `a cada ${h} h`, `every ${h} h`);
/** Opción del selector de intervalo: "8 h" · "2 días". */
const intervalOpt = (h: number, t: T) => (h % 24 === 0 && h > 24 ? t(`${h / 24} días`, `${h / 24} dias`, `${h / 24} days`) : `${h} h`);

/**
 * Expande cada recordatorio en ocurrencias puntuales dentro de [from, to]:
 * turno = 1; CLOCK = cada horario fijo de cada día; INTERVAL = pasos de
 * `intervalHours` desde `anchorAt`/`nextDoseAt`. Todo acotado por la vigencia
 * (`startsAt`…`endsAt`): un recordatorio que arranca el 1/10 no se dibuja en
 * septiembre, igual que el bot no avisa antes de esa fecha.
 */
function expandOccurrences(reminders: Reminder[], from: Date, to: Date, t: T): Occ[] {
  const out: Occ[] = [];
  const CAP = 400;
  const fromMs = from.getTime();
  const toMs = to.getTime();

  for (const r of reminders) {
    if (!r.active) continue;

    if (r.kind === 'APPOINTMENT') {
      if (!r.whenAt) continue;
      const at = new Date(r.whenAt);
      if (at.getTime() >= fromMs && at.getTime() <= toMs)
        out.push({ at, kind: 'APPOINTMENT', label: r.medication, sub: t('Turno', 'Consulta', 'Appointment'), r });
      continue;
    }

    const endMs = r.endsAt ? new Date(r.endsAt).getTime() : Infinity;
    const beginMs = r.startsAt ? new Date(r.startsAt).getTime() : -Infinity;
    const stopMs = Math.min(endMs, toMs);
    const startMs = Math.max(beginMs, fromMs);
    if (stopMs < startMs) continue;

    if (r.scheduleKind === 'INTERVAL' && r.intervalHours && (r.anchorAt || r.nextDoseAt)) {
      const stepMs = r.intervalHours * 3600_000;
      const base = new Date(r.anchorAt || r.nextDoseAt!).getTime();
      let k = Math.max(1, Math.ceil((startMs - base) / stepMs));
      for (let i = 0; i < CAP; i++, k++) {
        const tMs = base + k * stepMs;
        if (tMs > stopMs) break;
        if (tMs >= startMs)
          out.push({ at: new Date(tMs), kind: 'MED', label: r.medication, sub: r.dose || intervalLabel(r.intervalHours, t), r });
      }
      continue;
    }

    // CLOCK
    const times = (r.times || []).filter(Boolean);
    if (!times.length) continue;
    for (let d = 0; d < 45; d++) {
      const k = addDaysKey(dayKey(from), d);
      if (isoAt(k, '00:00').getTime() > stopMs) break;
      for (const time of times) {
        const tMs = isoAt(k, time).getTime();
        if (tMs >= startMs && tMs <= stopMs)
          out.push({ at: new Date(tMs), kind: 'MED', label: r.medication, sub: r.dose || t('todos los días', 'todos os dias', 'every day'), r });
      }
      if (out.length > CAP * 4) break;
    }
  }
  return out.sort((a, b) => a.at.getTime() - b.at.getTime());
}

export const RemindersCalendar: React.FC = () => {
  const toast = useToast();
  const { t, lang, locale } = useLang();
  const [reminders, setReminders] = useState<Reminder[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [view, setView] = useState<View>('month');
  const [anchor, setAnchor] = useState<string>(todayKey()); // clave "YYYY-MM-DD" de la vista
  const [selDay, setSelDay] = useState<string>(todayKey());
  const [editing, setEditing] = useState<Reminder | null>(null);
  const dragId = useRef<string | null>(null);

  // Alta rápida
  const [medName, setMedName] = useState('');
  const [medDose, setMedDose] = useState('');
  const [medMode, setMedMode] = useState<'clock' | 'interval'>('interval');
  const [medTimeDraft, setMedTimeDraft] = useState('');
  const [medTimes, setMedTimes] = useState<string[]>([]);
  const [medInterval, setMedInterval] = useState(8);
  const [medLastTaken, setMedLastTaken] = useState(nowLocalInput());
  const [medDays, setMedDays] = useState('');
  const [apptNote, setApptNote] = useState('');
  const [apptDate, setApptDate] = useState('');
  const [apptTime, setApptTime] = useState('');
  const [apptLead, setApptLead] = useState(120);
  const [showAdd, setShowAdd] = useState(false);

  const load = async () => {
    try {
      const { data } = await api.get('/medical/reminders');
      setReminders(data.reminders || []);
    } catch {
      toast.error(t('No se pudo cargar el calendario.', 'Não foi possível carregar o calendário.', 'Could not load the calendar.'));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const detailDay = view === 'day' ? anchor : selDay;

  const range = useMemo(() => {
    if (view === 'day') return { from: isoAt(anchor, '00:00'), to: new Date(isoAt(anchor, '00:00').getTime() + 86400_000 - 1) };
    if (view === 'week') {
      const s = isoAt(startOfWeekKey(anchor), '00:00');
      return { from: s, to: new Date(s.getTime() + 7 * 86400_000 - 1) };
    }
    const s = isoAt(startOfWeekKey(startOfMonthKey(anchor)), '00:00');
    return { from: s, to: new Date(s.getTime() + 42 * 86400_000 - 1) };
  }, [view, anchor]);

  const occsByDay = useMemo(() => {
    const m = new Map<string, Occ[]>();
    for (const o of expandOccurrences(reminders, range.from, range.to, t)) {
      const k = dayKey(o.at);
      m.set(k, [...(m.get(k) || []), o]);
    }
    return m;
  }, [reminders, range, t]);

  const move = (delta: number) => {
    if (view === 'month') setAnchor((a) => addMonthsKey(a, delta));
    else setAnchor((a) => addDaysKey(a, delta * (view === 'week' ? 7 : 1)));
  };
  const goToday = () => { setAnchor(todayKey()); setSelDay(todayKey()); };

  // ---- acciones API ----
  const patch = async (id: string, body: Record<string, unknown>, okMsg = t('Actualizado.', 'Atualizado.', 'Updated.')) => {
    setBusy(true);
    try { await api.patch(`/medical/reminders/${id}`, body); toast.success(okMsg); await load(); }
    catch (e: any) { toast.error(e?.response?.data?.error || t('No se pudo actualizar.', 'Não foi possível atualizar.', 'Could not update.')); }
    finally { setBusy(false); }
  };
  const remove = async (id: string) => {
    setBusy(true);
    try { await api.delete(`/medical/reminders/${id}`); toast.success(t('Eliminado.', 'Excluído.', 'Deleted.')); await load(); }
    catch { toast.error(t('No se pudo eliminar.', 'Não foi possível excluir.', 'Could not delete.')); }
    finally { setBusy(false); }
  };
  const dropOn = async (targetKey: string, targetTime?: string) => {
    const id = dragId.current;
    dragId.current = null;
    if (!id) return;
    const r = reminders.find((x) => x.id === id);
    if (!r || r.kind !== 'APPOINTMENT' || !r.whenAt) return;
    const newIso = isoFromLocal(targetKey, targetTime || isoToTimeInput(r.whenAt));
    if (newIso === new Date(r.whenAt).toISOString()) return;
    await patch(id, { whenAt: newIso }, t('Turno movido.', 'Consulta movida.', 'Appointment moved.'));
  };

  // ---- alta rápida ----
  const addMed = async () => {
    if (!medName.trim() || busy) return;
    if (medMode === 'clock' && !medTimes.length) return;
    const body: Record<string, unknown> = medMode === 'interval'
      ? { kind: 'MED', scheduleKind: 'INTERVAL', medication: medName.trim(), dose: medDose.trim() || undefined, intervalHours: medInterval, anchorAt: localInputToIso(medLastTaken) }
      : { kind: 'MED', scheduleKind: 'CLOCK', medication: medName.trim(), dose: medDose.trim() || undefined, times: medTimes };
    if (medDays && +medDays >= 1) body.durationDays = +medDays;
    setBusy(true);
    try {
      await api.post('/medical/reminders', body);
      toast.success(t('Recordatorio agregado.', 'Lembrete adicionado.', 'Reminder added.'));
      setMedName(''); setMedDose(''); setMedTimes([]); setMedTimeDraft(''); setMedLastTaken(nowLocalInput()); setMedDays('');
      await load();
    } catch (e: any) { toast.error(e?.response?.data?.error || t('No se pudo agregar.', 'Não foi possível adicionar.', 'Could not add.')); }
    finally { setBusy(false); }
  };
  const addAppt = async () => {
    if (!apptNote.trim() || !apptDate || !apptTime || busy) return;
    setBusy(true);
    try {
      await api.post('/medical/reminders', { kind: 'APPOINTMENT', medication: apptNote.trim(), whenAt: `${apptDate}T${apptTime}:00-03:00`, leadMinutes: apptLead });
      toast.success(t('Turno agendado.', 'Consulta agendada.', 'Appointment scheduled.'));
      setApptNote(''); setApptDate(''); setApptTime(''); setApptLead(120);
      await load();
    } catch (e: any) { toast.error(e?.response?.data?.error || t('No se pudo agendar.', 'Não foi possível agendar.', 'Could not schedule.')); }
    finally { setBusy(false); }
  };

  if (loading) {
    return (
      <div className="bg-card border border-line rounded-2xl p-6 shadow-sm text-center py-10">
        <Loader2 className="w-6 h-6 animate-spin inline text-teal-600 dark:text-teal-400" />
      </div>
    );
  }

  const tk = todayKey();
  const title =
    view === 'day' ? fmtDayLong(anchor, locale)
    : view === 'week' ? `${t('Semana del', 'Semana de', 'Week of')} ${fmtDM(isoFromLocal(startOfWeekKey(anchor), '12:00'), locale)}`
    : `${MONTHS[lang][+monthOf(anchor).slice(5) - 1]} ${monthOf(anchor).slice(0, 4)}`;
  const LEAD_OPTS = leadOpts(t);

  const weekDays = Array.from({ length: 7 }, (_, i) => addDaysKey(startOfWeekKey(anchor), i));

  return (
    <div className="bg-card border border-line rounded-2xl p-4 sm:p-5 shadow-sm space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line/80 pb-3">
        <h3 className="text-sm font-black uppercase tracking-wider text-fg-soft flex items-center gap-2">
          <CalendarClock className="w-4 h-4 text-teal-600 dark:text-teal-400" />
          <span>{t('Calendario — turnos y medicación', 'Calendário — consultas e medicação', 'Calendar — appointments and medication')}</span>
        </h3>
        <div className="flex items-center gap-1.5">
          <div className="inline-flex rounded-lg border border-line overflow-hidden text-[11px] font-bold">
            {(['day', 'week', 'month'] as View[]).map((v) => (
              <button key={v} type="button" onClick={() => setView(v)}
                className={`px-2.5 py-1 ${view === v ? 'bg-teal-600 text-white' : 'bg-panel text-fg-soft'}`}>
                {v === 'day' ? t('Día', 'Dia', 'Day') : v === 'week' ? t('Semana', 'Semana', 'Week') : t('Mes', 'Mês', 'Month')}
              </button>
            ))}
          </div>
          <button type="button" onClick={() => move(-1)} title={t('Anterior', 'Anterior', 'Previous')} aria-label={t('Anterior', 'Anterior', 'Previous')} className="p-1.5 rounded-lg bg-muted text-fg-soft"><ChevronLeft className="w-4 h-4" /></button>
          <button type="button" onClick={goToday} className="px-2.5 py-1 rounded-lg bg-muted text-fg-soft text-[11px] font-bold">{t('Hoy', 'Hoje', 'Today')}</button>
          <button type="button" onClick={() => move(1)} title={t('Siguiente', 'Próximo', 'Next')} aria-label={t('Siguiente', 'Próximo', 'Next')} className="p-1.5 rounded-lg bg-muted text-fg-soft"><ChevronRight className="w-4 h-4" /></button>
        </div>
      </div>
      <div className="text-sm font-bold text-fg capitalize -mt-1">{title}</div>

      {/* Leyenda */}
      <div className="flex flex-wrap items-center gap-3 text-[10px] text-fg-muted">
        <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-rose-500" /> {t('Turno', 'Consulta', 'Appointment')}</span>
        <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full bg-teal-500" /> {t('Toma de medicación', 'Dose de medicação', 'Medication dose')}</span>
        <span className="hidden sm:inline">· {t('arrastrá un turno para moverlo de día/hora · tocá cualquiera para editar', 'arraste uma consulta para mudar o dia/hora · toque em qualquer uma para editar', 'drag an appointment to move its day/time · tap any item to edit')}</span>
      </div>

      {view === 'month' && (
        <MonthGrid
          monthKey={monthOf(anchor)} occsByDay={occsByDay} todayK={tk} selDay={selDay}
          onSelDay={setSelDay}
          onDragStart={(id) => { dragId.current = id; }}
          onDrop={(k) => dropOn(k)}
          onEdit={setEditing}
        />
      )}
      {(view === 'week' || view === 'day') && (
        <TimeGrid
          days={view === 'week' ? weekDays : [anchor]}
          occsByDay={occsByDay} todayK={tk}
          onDragStart={(id) => { dragId.current = id; }}
          onDrop={(k, t) => dropOn(k, t)}
          onEdit={setEditing}
        />
      )}

      {/* Agenda del día */}
      <DayAgenda
        dayK={detailDay}
        occs={occsByDay.get(detailDay) || []}
        busy={busy}
        onEdit={setEditing}
        onDelete={remove}
        onToggle={(r) => patch(r.id, { active: !r.active }, r.active ? t('Pausado.', 'Pausado.', 'Paused.') : t('Reactivado.', 'Reativado.', 'Resumed.'))}
        onTaken={(r) => patch(r.id, { anchorAt: new Date().toISOString() }, t('Anotado — próxima toma recalculada.', 'Anotado — próxima dose recalculada.', 'Noted — next dose recalculated.'))}
      />

      {/* Alta rápida */}
      <div className="border-t border-line/80 pt-3">
        <button type="button" onClick={() => setShowAdd((s) => !s)}
          className="w-full flex items-center justify-between text-xs font-black uppercase tracking-wider text-fg-soft">
          <span className="flex items-center gap-1.5"><Plus className="w-3.5 h-3.5 text-teal-600 dark:text-teal-400" /> {t('Agregar recordatorio o turno', 'Adicionar lembrete ou consulta', 'Add reminder or appointment')}</span>
          <ChevronRight className={`w-4 h-4 transition-transform ${showAdd ? 'rotate-90' : ''}`} />
        </button>
        {showAdd && (
          <div className="mt-3 space-y-4">
            {/* Medicación */}
            <div className="space-y-2">
              <div className="inline-flex rounded-lg border border-line overflow-hidden text-[11px] font-bold">
                <button type="button" onClick={() => setMedMode('interval')} className={`px-3 py-1.5 ${medMode === 'interval' ? 'bg-teal-600 text-white' : 'bg-panel text-fg-soft'}`}>{t('Cada X horas', 'A cada X horas', 'Every X hours')}</button>
                <button type="button" onClick={() => setMedMode('clock')} className={`px-3 py-1.5 ${medMode === 'clock' ? 'bg-teal-600 text-white' : 'bg-panel text-fg-soft'}`}>{t('Horarios fijos', 'Horários fixos', 'Fixed times')}</button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input value={medName} onChange={(e) => setMedName(e.target.value)} placeholder={t('Medicamento *', 'Medicamento *', 'Medication *')} className={`${inp} flex-1 min-w-[130px]`} />
                <input value={medDose} onChange={(e) => setMedDose(e.target.value)} placeholder={t('Dosis (ej. 1 comprimido)', 'Dose (ex. 1 comprimido)', 'Dose (e.g. 1 tablet)')} className={`${inp} w-40`} />
                {medMode === 'interval' ? (
                  <>
                    <label className="text-[11px] text-fg-muted flex items-center gap-1">{t('cada', 'a cada', 'every')}
                      <select value={medInterval} onChange={(e) => setMedInterval(+e.target.value)} className={inp}>
                        {INTERVAL_OPTS.map((h) => <option key={h} value={h}>{intervalOpt(h, t)}</option>)}
                      </select>
                    </label>
                    <label className="text-[11px] text-fg-muted flex items-center gap-1">{t('última toma', 'última dose', 'last dose')}
                      <input type="datetime-local" value={medLastTaken} onChange={(e) => setMedLastTaken(e.target.value)} className={inp} />
                    </label>
                  </>
                ) : (
                  <>
                    <input type="time" value={medTimeDraft} onChange={(e) => setMedTimeDraft(e.target.value)} className={inp} />
                    <button type="button" onClick={() => { if (medTimeDraft && !medTimes.includes(medTimeDraft)) { setMedTimes([...medTimes, medTimeDraft].sort()); setMedTimeDraft(''); } }}
                      disabled={!medTimeDraft} className="px-2.5 py-2 rounded-lg bg-muted text-fg-soft text-xs font-bold disabled:opacity-40">{t('+ horario', '+ horário', '+ time')}</button>
                    {medTimes.map((tm) => (
                      <span key={tm} className="text-[10px] font-bold px-1.5 py-1 rounded bg-teal-500/10 text-teal-600 dark:text-teal-300 inline-flex items-center gap-1">
                        {tm}<button type="button" onClick={() => setMedTimes(medTimes.filter((x) => x !== tm))} title={t('Quitar', 'Remover', 'Remove')} aria-label={t('Quitar', 'Remover', 'Remove')} className="text-teal-600/70 hover:text-rose-500">×</button>
                      </span>
                    ))}
                  </>
                )}
                <label className="text-[11px] text-fg-muted flex items-center gap-1">{t('por', 'por', 'for')}
                  <input type="number" min={1} max={1095} value={medDays} onChange={(e) => setMedDays(e.target.value)} placeholder={t('días', 'dias', 'days')} className={`${inp} w-16`} />
                </label>
                <button type="button" onClick={addMed} disabled={busy || !medName.trim() || (medMode === 'clock' && !medTimes.length)}
                  className="px-3.5 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white font-bold text-xs flex items-center gap-1.5 disabled:opacity-50">
                  {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}{t('Agregar', 'Adicionar', 'Add')}
                </button>
              </div>
              <p className="text-[10px] text-fg-muted">{t('También podés cargar todo esto por WhatsApp con un audio:', 'Você também pode cadastrar tudo isso pelo WhatsApp com um áudio:', 'You can also add all of this via WhatsApp with a voice note:')} <span className="italic">{t('"ibuprofeno cada 6 horas, tomé hace 1 hora, por 5 días"', '"ibuprofeno a cada 6 horas, tomei há 1 hora, por 5 dias"', '"ibuprofen every 6 hours, took it 1 hour ago, for 5 days"')}</span>.</p>
            </div>
            {/* Turno */}
            <div className="flex flex-wrap items-center gap-2 border-t border-line/60 pt-3">
              <input value={apptNote} onChange={(e) => setApptNote(e.target.value)} placeholder={t('Turno (ej. Cardiólogo) *', 'Consulta (ex. Cardiologista) *', 'Appointment (e.g. Cardiologist) *')} className={`${inp} flex-1 min-w-[130px]`} />
              <input type="date" value={apptDate} onChange={(e) => setApptDate(e.target.value)} className={inp} />
              <input type="time" value={apptTime} onChange={(e) => setApptTime(e.target.value)} className={inp} />
              <label className="text-[11px] text-fg-muted flex items-center gap-1">{t('avisar', 'avisar', 'remind')}
                <select value={apptLead} onChange={(e) => setApptLead(+e.target.value)} className={inp}>
                  {LEAD_OPTS.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}
                </select>
              </label>
              <button type="button" onClick={addAppt} disabled={busy || !apptNote.trim() || !apptDate || !apptTime}
                className="px-3.5 py-2 rounded-lg bg-teal-600 hover:bg-teal-500 text-white font-bold text-xs flex items-center gap-1.5 disabled:opacity-50">
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}{t('Agendar', 'Agendar', 'Schedule')}
              </button>
            </div>
          </div>
        )}
      </div>

      {editing && (
        <EditModal
          reminder={editing}
          busy={busy}
          onClose={() => setEditing(null)}
          onSave={async (body) => { await patch(editing.id, body, t('Guardado.', 'Salvo.', 'Saved.')); setEditing(null); }}
          onDelete={async () => { await remove(editing.id); setEditing(null); }}
        />
      )}
    </div>
  );
};

/* ---------------- Vista Mes ---------------- */
const MonthGrid: React.FC<{
  monthKey: string; // "YYYY-MM"
  occsByDay: Map<string, Occ[]>;
  todayK: string;
  selDay: string;
  onSelDay: (k: string) => void;
  onDragStart: (id: string) => void;
  onDrop: (k: string) => void;
  onEdit: (r: Reminder) => void;
}> = ({ monthKey, occsByDay, todayK, selDay, onSelDay, onDragStart, onDrop, onEdit }) => {
  const { t, lang } = useLang();
  const start = startOfWeekKey(`${monthKey}-01`);
  const cells = Array.from({ length: 42 }, (_, i) => addDaysKey(start, i));

  return (
    <div className="grid grid-cols-7 gap-1">
      {WEEKDAYS[lang].map((w) => <div key={w} className="text-[10px] font-bold text-fg-muted py-1 text-center">{w}</div>)}
      {cells.map((k) => {
        const day = occsByDay.get(k) || [];
        const inMonth = k.slice(0, 7) === monthKey;
        return (
          <div key={k}
            onClick={() => onSelDay(k)}
            onDragOver={(e) => e.preventDefault()}
            onDrop={() => onDrop(k)}
            className={`min-h-[76px] rounded-lg border p-1 text-left cursor-pointer transition-colors ${
              k === selDay ? 'border-teal-500 bg-teal-500/10' : 'border-line/60 hover:bg-muted/50'
            } ${!inMonth ? 'opacity-40' : ''}`}>
            <div className={`text-[11px] font-bold mb-0.5 ${k === todayK ? 'text-teal-600 dark:text-teal-300' : 'text-fg-soft'}`}>
              {k.slice(8)}{k === todayK && ' •'}
            </div>
            <div className="space-y-0.5">
              {day.slice(0, 3).map((o, i) => (
                <div key={i}
                  draggable={o.kind === 'APPOINTMENT'}
                  onDragStart={() => o.kind === 'APPOINTMENT' && onDragStart(o.r.id)}
                  onClick={(e) => { e.stopPropagation(); onEdit(o.r); }}
                  title={`${hhmm(o.at)} ${o.label}`}
                  className={`text-[9px] leading-tight px-1 py-0.5 rounded truncate ${
                    o.kind === 'APPOINTMENT' ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300 font-bold cursor-grab' : 'bg-teal-500/12 text-teal-700 dark:text-teal-300'
                  }`}>
                  {hhmm(o.at)} {o.label}
                </div>
              ))}
              {day.length > 3 && <div className="text-[9px] text-fg-muted pl-1">+{day.length - 3} {t('más', 'mais', 'more')}</div>}
            </div>
          </div>
        );
      })}
    </div>
  );
};

/* ---------------- Vista Semana / Día (grilla horaria) ---------------- */
const TimeGrid: React.FC<{
  days: string[];
  occsByDay: Map<string, Occ[]>;
  todayK: string;
  onDragStart: (id: string) => void;
  onDrop: (k: string, time: string) => void;
  onEdit: (r: Reminder) => void;
}> = ({ days, occsByDay, todayK, onDragStart, onDrop, onEdit }) => {
  const { lang } = useLang();
  return (
  <div className="overflow-x-auto">
    <div className={days.length > 1 ? 'min-w-[560px]' : ''}>
      <div className="grid" style={{ gridTemplateColumns: `44px repeat(${days.length}, 1fr)` }}>
        <div />
        {days.map((k) => (
          <div key={k} className={`text-center text-[10px] font-bold py-1 ${k === todayK ? 'text-teal-600 dark:text-teal-300' : 'text-fg-muted'}`}>
            {WEEKDAYS[lang][weekdayOf(k)]} {k.slice(8)}
          </div>
        ))}
        {HOURS.map((h) => (
          <React.Fragment key={h}>
            <div className="text-[9px] text-fg-muted text-right pr-1 border-t border-line/40 h-12">{String(h).padStart(2, '0')}:00</div>
            {days.map((k) => {
              const items = (occsByDay.get(k) || []).filter((o) => pyHour(o.at) === h);
              return (
                <div key={k + h}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => onDrop(k, `${String(h).padStart(2, '0')}:00`)}
                  className="border-t border-l border-line/40 h-12 p-0.5 space-y-0.5">
                  {items.map((o, i) => (
                    <div key={i}
                      draggable={o.kind === 'APPOINTMENT'}
                      onDragStart={() => o.kind === 'APPOINTMENT' && onDragStart(o.r.id)}
                      onClick={() => onEdit(o.r)}
                      title={`${hhmm(o.at)} ${o.label}`}
                      className={`text-[9px] leading-tight px-1 py-0.5 rounded truncate cursor-pointer ${
                        o.kind === 'APPOINTMENT' ? 'bg-rose-500/20 text-rose-600 dark:text-rose-300 font-bold' : 'bg-teal-500/15 text-teal-700 dark:text-teal-300'
                      }`}>
                      {hhmm(o.at)} {o.label}
                    </div>
                  ))}
                </div>
              );
            })}
          </React.Fragment>
        ))}
      </div>
    </div>
  </div>
  );
};

/* ---------------- Agenda del día ---------------- */
const DayAgenda: React.FC<{
  dayK: string;
  occs: Occ[];
  busy: boolean;
  onEdit: (r: Reminder) => void;
  onDelete: (id: string) => void;
  onToggle: (r: Reminder) => void;
  onTaken: (r: Reminder) => void;
}> = ({ dayK, occs, busy, onEdit, onDelete, onToggle, onTaken }) => {
  const { t, locale } = useLang();
  const LEAD_OPTS = leadOpts(t);
  return (
  <div className="bg-panel border border-line rounded-2xl p-3">
    <div className="text-[11px] font-black uppercase tracking-wider text-fg-soft mb-2 capitalize">{fmtDayLong(dayK, locale)}</div>
    {occs.length === 0 ? (
      <p className="text-xs text-fg-muted italic py-2">{t('Nada agendado para este día.', 'Nada agendado para este dia.', 'Nothing scheduled for this day.')}</p>
    ) : (
      <ul className="space-y-1.5">
        {occs.map((o, i) => (
          <li key={i} className="flex items-center gap-2.5 p-2 rounded-xl bg-card border border-line/70">
            <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${o.kind === 'APPOINTMENT' ? 'bg-rose-500/12 text-rose-500' : 'bg-teal-500/12 text-teal-600 dark:text-teal-400'}`}>
              {o.kind === 'APPOINTMENT' ? <Stethoscope className="w-4 h-4" /> : <Pill className="w-4 h-4" />}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-bold text-fg truncate">{hhmm(o.at)} · {o.label}</div>
              {o.sub && (
                <div className="text-[10px] text-fg-muted">
                  {o.sub}
                  {o.kind === 'MED' && o.r.startsAt && new Date(o.r.startsAt).getTime() > Date.now() ? ` · ${t('desde', 'desde', 'from')} ${fmtDM(o.r.startsAt, locale)}` : ''}
                  {o.r.endsAt ? ` · ${t('hasta', 'até', 'until')} ${fmtDM(o.r.endsAt, locale)}` : ''}
                  {o.kind === 'APPOINTMENT' && o.r.leadMinutes ? ` · ${t('aviso', 'aviso', 'reminder')} ${LEAD_OPTS.find((l) => l.v === o.r.leadMinutes)?.label || t(`${o.r.leadMinutes} min antes`, `${o.r.leadMinutes} min antes`, `${o.r.leadMinutes} min before`)}` : ''}
                </div>
              )}
            </div>
            {o.kind === 'MED' && o.r.scheduleKind === 'INTERVAL' && (
              <button type="button" onClick={() => onTaken(o.r)} disabled={busy}
                className="px-2 py-1 rounded-lg bg-teal-600/15 text-teal-600 dark:text-teal-300 text-[10px] font-bold border border-teal-500/30 shrink-0 disabled:opacity-50">{t('Ya tomé', 'Já tomei', 'Taken')}</button>
            )}
            <button type="button" onClick={() => onToggle(o.r)} disabled={busy} title={o.r.active ? t('Pausar', 'Pausar', 'Pause') : t('Reactivar', 'Reativar', 'Resume')}
              className="p-1.5 rounded-lg bg-muted text-fg-muted border border-line shrink-0 disabled:opacity-50">
              {o.r.active ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            </button>
            <button type="button" onClick={() => onEdit(o.r)} disabled={busy} title={t('Editar', 'Editar', 'Edit')}
              className="p-1.5 rounded-lg bg-muted text-fg-muted border border-line shrink-0 disabled:opacity-50"><Pencil className="w-3.5 h-3.5" /></button>
            <button type="button" onClick={() => onDelete(o.r.id)} disabled={busy} title={t('Eliminar', 'Excluir', 'Delete')}
              className="p-1.5 rounded-lg bg-muted hover:bg-rose-500/10 text-fg-muted hover:text-rose-500 border border-line shrink-0 disabled:opacity-50"><Trash2 className="w-3.5 h-3.5" /></button>
          </li>
        ))}
      </ul>
    )}
  </div>
  );
};

/* ---------------- Modal de edición ---------------- */
const EditModal: React.FC<{
  reminder: Reminder;
  busy: boolean;
  onClose: () => void;
  onSave: (body: Record<string, unknown>) => void;
  onDelete: () => void;
}> = ({ reminder: r, busy, onClose, onSave, onDelete }) => {
  const { t } = useLang();
  const LEAD_OPTS = leadOpts(t);
  const isAppt = r.kind === 'APPOINTMENT';
  const [name, setName] = useState(r.medication);
  const [dose, setDose] = useState(r.dose || '');
  const [date, setDate] = useState(r.whenAt ? isoToDateInput(r.whenAt) : '');
  const [time, setTime] = useState(r.whenAt ? isoToTimeInput(r.whenAt) : '08:00');
  const [lead, setLead] = useState(r.leadMinutes || (isAppt ? 120 : 10));
  const [mode, setMode] = useState<'clock' | 'interval'>(r.scheduleKind === 'INTERVAL' ? 'interval' : 'clock');
  const [interval, setIntervalH] = useState(r.intervalHours || 8);
  const [anchorTs, setAnchorTs] = useState(r.anchorAt ? isoToDateInput(r.anchorAt) + 'T' + isoToTimeInput(r.anchorAt) : nowLocalInput());
  const [times, setTimes] = useState<string[]>(r.times || []);
  const [timeDraft, setTimeDraft] = useState('');
  const [starts, setStarts] = useState(r.startsAt ? isoToDateInput(r.startsAt) : '');
  const [ends, setEnds] = useState(r.endsAt ? isoToDateInput(r.endsAt) : '');
  // Vigencia: vacío = sin límite por ese lado. Es el mismo par desde/hasta que
  // pide el bot, y es lo que hace que el aviso pare solo al llegar al final.
  const vigencia = () => ({
    startsAt: starts ? `${starts}T00:00:00-03:00` : null,
    endsAt: ends ? `${ends}T23:59:00-03:00` : null,
  });

  const save = () => {
    if (isAppt) {
      if (!name.trim() || !date || !time) return;
      onSave({ medication: name.trim(), whenAt: `${date}T${time}:00-03:00`, leadMinutes: lead, ...vigencia() });
      return;
    }
    const body: Record<string, unknown> = { medication: name.trim(), dose: dose.trim() || null, leadMinutes: lead };
    if (mode === 'interval') {
      body.intervalHours = interval;
      body.anchorAt = localInputToIso(anchorTs);
    } else {
      if (!times.length) return;
      body.times = times;
    }
    Object.assign(body, vigencia());
    onSave(body);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50" onClick={onClose}>
      <div className="bg-card border border-line rounded-2xl shadow-2xl w-full max-w-md p-5 space-y-4 max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-black text-fg flex items-center gap-2">
            {isAppt ? <Stethoscope className="w-4 h-4 text-rose-500" /> : <Pill className="w-4 h-4 text-teal-600 dark:text-teal-400" />}
            {isAppt ? t('Editar turno', 'Editar consulta', 'Edit appointment') : t('Editar recordatorio', 'Editar lembrete', 'Edit reminder')}
          </h4>
          <button type="button" onClick={onClose} title={t('Cerrar', 'Fechar', 'Close')} aria-label={t('Cerrar', 'Fechar', 'Close')} className="p-1 rounded-lg bg-muted text-fg-muted"><X className="w-4 h-4" /></button>
        </div>

        <label className="block text-[11px] font-bold text-fg-soft">{isAppt ? t('Turno', 'Consulta', 'Appointment') : t('Medicamento', 'Medicamento', 'Medication')}
          <input value={name} onChange={(e) => setName(e.target.value)} className={`${inp} w-full mt-1`} />
        </label>

        {isAppt ? (
          <>
            <div className="flex gap-2">
              <label className="flex-1 text-[11px] font-bold text-fg-soft">{t('Fecha', 'Data', 'Date')}
                <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={`${inp} w-full mt-1`} />
              </label>
              <label className="flex-1 text-[11px] font-bold text-fg-soft">{t('Hora', 'Hora', 'Time')}
                <input type="time" value={time} onChange={(e) => setTime(e.target.value)} className={`${inp} w-full mt-1`} />
              </label>
            </div>
            <label className="block text-[11px] font-bold text-fg-soft">{t('Avisarme', 'Avisar-me', 'Remind me')}
              <select value={lead} onChange={(e) => setLead(+e.target.value)} className={`${inp} w-full mt-1`}>
                {LEAD_OPTS.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}
              </select>
            </label>
          </>
        ) : (
          <>
            <label className="block text-[11px] font-bold text-fg-soft">{t('Dosis', 'Dose', 'Dose')}
              <input value={dose} onChange={(e) => setDose(e.target.value)} placeholder={t('ej. 1 comprimido', 'ex. 1 comprimido', 'e.g. 1 tablet')} className={`${inp} w-full mt-1`} />
            </label>
            <div className="inline-flex rounded-lg border border-line overflow-hidden text-[11px] font-bold">
              <button type="button" onClick={() => setMode('interval')} className={`px-3 py-1.5 ${mode === 'interval' ? 'bg-teal-600 text-white' : 'bg-panel text-fg-soft'}`}>{t('Cada X horas', 'A cada X horas', 'Every X hours')}</button>
              <button type="button" onClick={() => setMode('clock')} className={`px-3 py-1.5 ${mode === 'clock' ? 'bg-teal-600 text-white' : 'bg-panel text-fg-soft'}`}>{t('Horarios fijos', 'Horários fixos', 'Fixed times')}</button>
            </div>
            {mode === 'interval' ? (
              <div className="flex gap-2">
                <label className="text-[11px] font-bold text-fg-soft">{t('Cada', 'A cada', 'Every')}
                  <select value={interval} onChange={(e) => setIntervalH(+e.target.value)} className={`${inp} w-full mt-1`}>
                    {INTERVAL_OPTS.map((h) => <option key={h} value={h}>{intervalOpt(h, t)}</option>)}
                  </select>
                </label>
                <label className="flex-1 text-[11px] font-bold text-fg-soft">{t('Última toma', 'Última dose', 'Last dose')}
                  <input type="datetime-local" value={anchorTs} onChange={(e) => setAnchorTs(e.target.value)} className={`${inp} w-full mt-1`} />
                </label>
              </div>
            ) : (
              <div>
                <div className="flex items-center gap-2">
                  <input type="time" value={timeDraft} onChange={(e) => setTimeDraft(e.target.value)} className={inp} />
                  <button type="button" onClick={() => { if (timeDraft && !times.includes(timeDraft)) { setTimes([...times, timeDraft].sort()); setTimeDraft(''); } }}
                    className="px-2.5 py-2 rounded-lg bg-muted text-fg-soft text-xs font-bold">{t('+ horario', '+ horário', '+ time')}</button>
                </div>
                <div className="flex flex-wrap gap-1 mt-1.5">
                  {times.map((tm) => (
                    <span key={tm} className="text-[10px] font-bold px-1.5 py-1 rounded bg-teal-500/10 text-teal-600 dark:text-teal-300 inline-flex items-center gap-1">
                      {tm}<button type="button" onClick={() => setTimes(times.filter((x) => x !== tm))} title={t('Quitar', 'Remover', 'Remove')} aria-label={t('Quitar', 'Remover', 'Remove')} className="text-teal-600/70 hover:text-rose-500">×</button>
                    </span>
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        {/* Vigencia de los avisos, para medicación Y para turnos: llegada la fecha
            de fin, el recordatorio para solo (lo mismo que hace el bot por chat). */}
        <div className="flex gap-2">
          <label className="flex-1 text-[11px] font-bold text-fg-soft">{t('Empieza el (opcional)', 'Começa em (opcional)', 'Starts on (optional)')}
            <input type="date" value={starts} onChange={(e) => setStarts(e.target.value)} className={`${inp} w-full mt-1`} />
          </label>
          <label className="flex-1 text-[11px] font-bold text-fg-soft">{t('Termina el (opcional)', 'Termina em (opcional)', 'Ends on (optional)')}
            <input type="date" value={ends} onChange={(e) => setEnds(e.target.value)} className={`${inp} w-full mt-1`} />
          </label>
        </div>
        <p className="text-[10px] text-fg-muted -mt-2">
          {t('Sin fechas, el aviso sigue hasta que lo pares o lo borres. Con fecha de fin, para solo al llegar.', 'Sem datas, o aviso continua até você pausar ou excluir. Com data de término, para sozinho ao chegar.', 'Without dates, the reminder keeps going until you pause or delete it. With an end date, it stops on its own when it arrives.')}
        </p>

        <div className="flex items-center justify-between pt-1">
          <button type="button" onClick={onDelete} disabled={busy}
            className="text-xs font-bold text-rose-500 hover:text-rose-400 flex items-center gap-1 disabled:opacity-50">
            <Trash2 className="w-3.5 h-3.5" /> {t('Eliminar', 'Excluir', 'Delete')}
          </button>
          <button type="button" onClick={save} disabled={busy}
            className="px-4 py-2 rounded-xl bg-teal-600 hover:bg-teal-500 text-white font-bold text-xs flex items-center gap-1.5 disabled:opacity-50">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />} {t('Guardar', 'Salvar', 'Save')}
          </button>
        </div>
      </div>
    </div>
  );
};
