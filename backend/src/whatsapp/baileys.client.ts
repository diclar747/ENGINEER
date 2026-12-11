import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
  WASocket,
  proto,
  downloadMediaMessage,
  normalizeMessageContent,
  isJidBroadcast,
  isJidStatusBroadcast,
} from '@whiskeysockets/baileys';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import QRCode from 'qrcode';
import { config } from '../config';
import { BotStateMachine } from './bot-state-machine';
import { NiroService } from '../services/niro.service';
import { prisma } from '../database/prisma';

/**
 * Vacía la carpeta de sesión de Baileys SIN borrar la carpeta en sí — `authDir`
 * suele ser un mount point de un volumen de Docker y `rmdir` sobre él tira EBUSY.
 */
function clearAuthDir(dir: string): void {
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      return;
    }
    for (const entry of fs.readdirSync(dir)) {
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    }
  } catch (e: any) {
    console.warn('⚠️ [WHATSAPP BOT] No se pudo limpiar authDir:', e?.message);
  }
}

export interface BotEvent {
  id: string;
  ts: number;
  dir: 'in' | 'out' | 'sys';
  jid?: string;
  phone?: string;
  kind?: string; // text | image | audio | document | connection
  preview?: string;
  status?: 'received' | 'sent' | 'delivered' | 'read' | 'failed' | 'skipped';
  msgId?: string;
  error?: string;
}

export class BaileysClient {
  private sock: WASocket | null = null;
  private qrCodeDataUrl: string | null = null;
  private qrRaw: string | null = null;
  private isConnected: boolean = false;
  private isConnecting: boolean = false;
  private reconnectAttempts = 0;
  private lastError: string | null = null;
  private gaveUp = false;
  private slowRetryTimer: NodeJS.Timeout | null = null;
  private lastLogoutAt = 0;
  private sessionSince: number | null = null;
  /** Ventana del último corte: desde cuándo estuvo caído (`from`) y cuándo volvió
   *  (`to`). Lo que el usuario escribió en ese lapso WhatsApp lo entrega al
   *  reconectar con timestamp "viejo"; NO es historial → se atiende igual. */
  private offlineFrom: number | null = null;
  private offlineTo: number | null = null;
  /** control de los 428 ("Connection Terminated") seguidos. */
  private last428At = 0;
  private count428 = 0;
  /** IDs de mensajes ya atendidos — evita procesar dos veces el mismo (append + notify, replays al reconectar). */
  private seenMsgIds = new Set<string>();
  /** Nº de generación del socket. Los listeners de un socket viejo (fugado tras un
   *  reconnect que no lo destruyó) comparan contra esto y se abortan solos, así no
   *  hay doble procesado del mismo inbound. */
  private socketGen = 0;
  /** (chat|firma-de-contenido) → timestamp. Dedup por CONTENIDO: la sesión @lid
   *  reentrega el mismo mensaje con id distinto y a >2 s; esto lo corta igual. */
  private recentContent = new Map<string, number>();
  /** chat → cola de procesamiento. Los mensajes de un mismo chat se atienden de a
   *  uno y en orden (una ráfaga de 20 fotos entra entera, sin pisarse el estado);
   *  chats distintos siguen en paralelo. */
  private chatQueues = new Map<string, Promise<void>>();
  /** chat → cuántos mensajes de ese chat están esperando turno en la cola. */
  private chatQueueDepth = new Map<string, number>();
  /** epoch del último QR mostrado — solo tras un pareo FRESCO hay ráfaga de historial. */
  private lastQrAt = 0;
  /** control del bucle de "restart required" (515). */
  private last515At = 0;
  private restart515Count = 0;
  /** Últimos envíos (jid|texto → timestamp) — evita mandar DOS VECES el mismo mensaje
   *  al mismo chat en pocos segundos (re-entrega de WhatsApp, replay tras reinicio,
   *  listener duplicado momentáneo). Es la última red de seguridad del doble mensaje. */
  private lastOutbound = new Map<string, number>();
  private static readonly OUTBOUND_DEDUP_MS = 20_000;

  /** ¿Ya mandamos este texto exacto a este chat hace <20 s? (y registra el envío) */
  private isDuplicateOutbound(jid: string, text: string): boolean {
    const now = Date.now();
    // limpieza barata
    if (this.lastOutbound.size > 400) {
      for (const [k, t] of this.lastOutbound) if (now - t > 120_000) this.lastOutbound.delete(k);
    }
    const key = `${jid}|${text}`;
    const prev = this.lastOutbound.get(key) || 0;
    if (now - prev < BaileysClient.OUTBOUND_DEDUP_MS) return true;
    this.lastOutbound.set(key, now);
    return false;
  }

  /**
   * Cierre ordenado para el apagado del proceso (SIGTERM en un redeploy): suelta ya
   * la conexión de WhatsApp para que el contenedor NUEVO no quede solapado con el
   * viejo sobre la misma sesión (esa ventana de solape es la que producía respuestas
   * dobles durante los despliegues). NO hace logout (no invalida la sesión).
   */
  public stop(): void {
    this.socketGen++; // invalida los listeners del socket actual
    this.isConnected = false;
    try { this.teardownSocket(); } catch { /* noop */ }
  }

  /** Cierra y desengancha el socket actual antes de crear uno nuevo (evita listeners fugados). */
  private teardownSocket(): void {
    const s = this.sock;
    this.sock = null;
    if (!s) return;
    try { s.ev.removeAllListeners('messages.upsert'); } catch { /* noop */ }
    try { s.ev.removeAllListeners('messages.update'); } catch { /* noop */ }
    try { s.ev.removeAllListeners('connection.update'); } catch { /* noop */ }
    try { s.ev.removeAllListeners('creds.update'); } catch { /* noop */ }
    try { (s as any).end?.(undefined); } catch { /* noop */ }
    try { (s as any).ws?.close?.(); } catch { /* noop */ }
  }

  /** Búfer en memoria de los últimos eventos del bot (para el panel admin). Se pierde al reiniciar. */
  private events: BotEvent[] = [];
  private static readonly MAX_EVENTS = 500;

  private logEvent(e: Omit<BotEvent, 'id' | 'ts'> & { ts?: number }): void {
    const fullText = e.preview;
    const ev: BotEvent = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: e.ts ?? Date.now(),
      ...e,
      // El buffer en memoria (panel "en vivo") recorta el preview a 160 chars;
      // el texto completo se guarda sin recortar en BotMessageLog (historial).
      preview: e.preview ? String(e.preview).replace(/\s+/g, ' ').slice(0, 160) : e.preview,
    };
    this.events.unshift(ev);
    if (this.events.length > BaileysClient.MAX_EVENTS) this.events.length = BaileysClient.MAX_EVENTS;
    this.persistEvent(ev, fullText).catch(() => {});
  }

  /** Guarda el mensaje en BotMessageLog (historial persistente para el panel admin). */
  private async persistEvent(ev: BotEvent, fullText?: string): Promise<void> {
    try {
      await prisma.botMessageLog.create({
        data: {
          id: ev.id,
          ts: new Date(ev.ts),
          dir: ev.dir,
          jid: ev.jid || null,
          phone: ev.phone || null,
          kind: ev.kind || null,
          text: fullText ?? ev.preview ?? null,
          status: ev.status || null,
          msgId: ev.msgId || null,
          error: ev.error || null,
        },
      });
    } catch (e: any) {
      console.warn('[WHATSAPP BOT] no se pudo guardar el mensaje en BotMessageLog:', e?.message);
    }
  }

  private setEventStatus(msgId: string | null | undefined, status: BotEvent['status']): void {
    if (!msgId) return;
    const ev = this.events.find((x) => x.msgId === msgId && x.dir === 'out');
    if (ev) ev.status = status;
    prisma.botMessageLog.updateMany({ where: { msgId, dir: 'out' }, data: { status } }).catch(() => {});
  }

  /** Eventos recientes, con filtros opcionales. */
  public getEvents(opts: { limit?: number; dir?: string; phone?: string; status?: string } = {}): BotEvent[] {
    let list = this.events;
    if (opts.dir) list = list.filter((e) => e.dir === opts.dir);
    if (opts.phone) list = list.filter((e) => (e.phone || '').includes(opts.phone!) || (e.jid || '').includes(opts.phone!));
    if (opts.status) list = list.filter((e) => e.status === opts.status);
    return list.slice(0, Math.min(opts.limit || 100, BaileysClient.MAX_EVENTS));
  }

  /** Métricas agregadas de las últimas 24 h para los tiles del panel. */
  public getMetrics() {
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const recent = this.events.filter((e) => e.ts >= dayAgo);
    const out = recent.filter((e) => e.dir === 'out');
    const delivered = out.filter((e) => e.status === 'delivered' || e.status === 'read').length;
    const failed = out.filter((e) => e.status === 'failed').length;
    return {
      inbound24h: recent.filter((e) => e.dir === 'in').length,
      outbound24h: out.length,
      delivered24h: delivered,
      failed24h: failed,
      deliveryRate: out.length ? Math.round((delivered / out.length) * 100) : null,
    };
  }

  /** ¿Está un número en WhatsApp? Devuelve su jid/lid. Para la herramienta del panel. */
  public async lookupNumber(phone: string): Promise<{ exists: boolean; jid?: string; lid?: string } | null> {
    const clean = (phone || '').replace(/[^0-9]/g, '');
    if (!this.sock || !/^\d{7,15}$/.test(clean)) return null;
    try {
      const res = await this.sock.onWhatsApp(clean);
      const hit: any = Array.isArray(res) ? res[0] : undefined;
      if (!hit) return { exists: false };
      return { exists: hit.exists !== false, jid: hit.jid, lid: hit.lid };
    } catch {
      return null;
    }
  }

  private markSeen(id: string): boolean {
    if (this.seenMsgIds.has(id)) return false;
    this.seenMsgIds.add(id);
    if (this.seenMsgIds.size > 8000) {
      // recorta el más viejo (orden de inserción)
      this.seenMsgIds.delete(this.seenMsgIds.values().next().value as string);
    }
    return true;
  }

  /**
   * Encola el trabajo de UN mensaje detrás de lo que ya haya pendiente de ESE chat.
   * Antes los inbound se procesaban en paralelo y los frenos por tiempo (3 s de
   * cortafuegos, 600 ms de anti-rebote) eran lo único que evitaba que dos mensajes
   * del mismo usuario se pisaran el estado — al precio de tirar a la basura casi
   * toda una ráfaga de cargas. Con la cola no se descarta nada: se atiende de a uno,
   * en orden de llegada, y el estado (`onboardingState`/`onboardingData`) se lee y
   * escribe sin carreras. Chats distintos siguen avanzando en paralelo.
   */
  private enqueueForChat(jid: string, job: () => Promise<void>): void {
    const depth = (this.chatQueueDepth.get(jid) || 0) + 1;
    this.chatQueueDepth.set(jid, depth);
    if (depth > 1) console.log(`[WHATSAPP BOT] En cola para ${jid}: ${depth} mensaje(s) pendiente(s).`);
    const prev = this.chatQueues.get(jid) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(job)
      .catch((e) => console.error(`[WHATSAPP BOT] Error atendiendo mensaje de ${jid}:`, e))
      .finally(() => {
        const left = (this.chatQueueDepth.get(jid) || 1) - 1;
        if (left <= 0) {
          this.chatQueueDepth.delete(jid);
          if (this.chatQueues.get(jid) === next) this.chatQueues.delete(jid);
        } else {
          this.chatQueueDepth.set(jid, left);
        }
      });
    this.chatQueues.set(jid, next);
  }

  /** Espera (hasta `ms`) a que el socket vuelva, para reintentar un envío que falló por un corte. */
  private async waitForConnection(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (this.sock && this.isConnected) return true;
      await new Promise((r) => setTimeout(r, 500));
    }
    return !!(this.sock && this.isConnected);
  }

  /** ¿Quedan mensajes de este chat esperando turno? (una ráfaga todavía entrando). */
  private hasQueuedAfter(jid: string): boolean {
    return (this.chatQueueDepth.get(jid) || 0) > 1;
  }

  public async start(): Promise<void> {
    if (this.isConnecting || this.isConnected) return;
    this.isConnecting = true;
    this.gaveUp = false;
    // Un reconnect anterior pudo dejar un socket vivo con sus listeners → destruílo.
    this.teardownSocket();
    const myGen = ++this.socketGen;

    try {
      const authDir = config.baileys.authDir;
      if (!fs.existsSync(authDir)) {
        fs.mkdirSync(authDir, { recursive: true });
      }

      const { state, saveCreds } = await useMultiFileAuthState(authDir);

      // Baileys' internal logger. Default 'silent' — it floods "failed to decrypt message"
      // for history-sync artifacts that don't affect inbound handling. Our own
      // connection.update logging below is independent. Set WHATSAPP_LOG_LEVEL=warn to debug.
      const logger = pino({ level: process.env.WHATSAPP_LOG_LEVEL || 'silent' });

      // Announce the CURRENT WhatsApp Web protocol version — WhatsApp servers
      // terminate connections that claim an outdated version ("Connection Terminated by Server").
      let version: [number, number, number] | undefined;
      try {
        const res = await fetchLatestBaileysVersion();
        version = res.version;
        console.log(`📲 [WHATSAPP BOT] Using WA Web version ${version.join('.')}${res.isLatest ? ' (latest)' : ''}`);
      } catch (e: any) {
        console.warn('⚠️ [WHATSAPP BOT] Could not fetch latest WA version, using bundled default:', e?.message);
      }

      this.sock = makeWASocket({
        version,
        auth: state,
        logger,
        browser: Browsers.ubuntu('Chrome'),
        qrTimeout: 60_000,
        connectTimeoutMs: 60_000,
        keepAliveIntervalMs: 15_000,
        // ONLINE al conectar: si el bot figura offline, WhatsApp no da por
        // entregados los mensajes y los REEMPUJA sin parar (bucle de "historial"
        // que reprocesaba cada respuesta vieja del registro). Online + acuse
        // explícito de cada mensaje corta ese reenvío en origen.
        markOnlineOnConnect: true,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        // El bot no usa los Estados (historias) de los contactos. Procesarlos
        // terminaba en "Stream Errored (ack)" — WhatsApp rechazaba el acuse de
        // un estado con foto/video y cortaba la conexión cada ~50 min (7-8/12).
        // Ignorados, Baileys solo les manda el ack mínimo, sin descifrar.
        shouldIgnoreJid: (jid: string) => isJidStatusBroadcast(jid) || !!isJidBroadcast(jid),
      });

      this.sock.ev.on('creds.update', saveCreds);

      this.sock.ev.on('connection.update', async (update) => {
        if (this.socketGen !== myGen) return; // listener de un socket viejo
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          const firstOfSession = !this.qrRaw;
          this.qrRaw = qr;
          this.lastQrAt = Date.now();
          this.qrCodeDataUrl = await QRCode.toDataURL(qr);
          if (firstOfSession) {
            console.log('📲 [WHATSAPP BOT] Pairing QR ready — open /bot-connect in the web app or GET /api/bot/status. (auto-refreshes until scanned)');
            this.logEvent({ dir: 'sys', kind: 'connection', preview: 'QR de vinculación generado', status: 'skipped' });
          }
        }

        if (connection === 'close') {
          const err = lastDisconnect?.error as any;
          const statusCode = err?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut;
          this.lastError = `${err?.message || 'close'} [${statusCode ?? 'unknown'}]`;
          console.warn(
            `⚠️ [WHATSAPP BOT] close · status=${statusCode} · msg="${err?.message}" · data=${JSON.stringify(err?.data || err?.output?.payload || {})}`
          );
          this.logEvent({ dir: 'sys', kind: 'connection', preview: `Desconectado (${err?.message || 'close'} [${statusCode ?? '?'}])`, status: 'failed' });
          const wasUpFor = this.sessionSince ? Date.now() - this.sessionSince : 0;
          // Arranca (o continúa) la ventana de corte: si ya veníamos caídos de un
          // reintento anterior, se conserva el inicio original.
          if (this.offlineFrom === null || this.offlineTo !== null) {
            this.offlineFrom = Date.now();
            this.offlineTo = null;
          }
          this.isConnected = false;
          this.isConnecting = false;
          this.sessionSince = null;

          if (loggedOut) {
            // WhatsApp cerró la sesión (401). Reconectar sin credenciales devuelve 401 al
            // instante: sin freno esto era un loop que martillaba a WhatsApp (riesgo de baneo
            // del número), y el contador de reintentos no servía porque un 'open' transitorio
            // lo reseteaba en cada vuelta. Guard por tiempo: si volvió a desloguear en < 2 min
            // es un loop → se frena y espera re-vinculado manual (/bot-connect + POST
            // /api/bot/reconnect). Si pasó más, limpia la sesión y reintenta UNA vez para
            // mostrar un QR nuevo.
            const now = Date.now();
            const loopingFast = now - this.lastLogoutAt < 120_000;
            this.lastLogoutAt = now;
            try { this.sock?.ev.removeAllListeners('connection.update'); } catch { /* noop */ }
            if (loopingFast) {
              this.gaveUp = true;
              console.warn(
                '⚠️ [WHATSAPP BOT] Logout en loop — freno la reconexión. ' +
                  'Escaneá el QR en /bot-connect y luego POST /api/bot/reconnect.'
              );
              return;
            }
            // Sesión nueva → lo que llegue después es el volcado de historial del pareo.
            this.offlineFrom = null;
            this.offlineTo = null;
            console.warn('⚠️ [WHATSAPP BOT] Logged out. Clearing session — re-pair from /bot-connect.');
            clearAuthDir(authDir);
            this.qrRaw = null;
            this.reconnectAttempts = 0;
            setTimeout(() => this.start(), 3_000);
            return;
          }

          // 515 (restartRequired) fires una vez tras escanear el QR — es esperado.
          // Si se REPITE seguido (sesión inestable), NO reconectar a 1 s en bucle
          // (eso martilla a WhatsApp y deja el bot inservible): backoff progresivo.
          if (statusCode === DisconnectReason.restartRequired) {
            const now = Date.now();
            this.restart515Count = now - this.last515At < 180_000 ? this.restart515Count + 1 : 1;
            this.last515At = now;
            const delay = this.restart515Count <= 1 ? 1_000 : Math.min(60_000, 4_000 * this.restart515Count);
            console.log(`🔄 [WHATSAPP BOT] Restart required (${this.restart515Count}x) — reconecto en ${Math.round(delay / 1000)}s…`);
            setTimeout(() => this.start(), delay);
            return;
          }

          // 428 "Connection Terminated": WhatsApp corta el socket (pasa 1-2 veces por
          // hora) y SIEMPRE vuelve al primer intento. Antes se trataba como
          // "rate-limit" y se esperaba 5 MINUTOS → el bot quedaba sordo y lo escrito
          // en ese lapso se perdía (11/12: "se trancó" tras cargar Clorofila). Ahora
          // reconecta en segundos; solo si se repite seguido SIN llegar a
          // estabilizarse (sesión < 60 s) frena progresivamente para no martillar.
          if (statusCode === 428) {
            const now = Date.now();
            const unstable = now - this.last428At < 10 * 60_000 && wasUpFor < 60_000;
            this.count428 = unstable ? this.count428 + 1 : 1;
            this.last428At = now;
            if (this.count428 >= 6) {
              this.gaveUp = true;
              this.count428 = 0;
              console.warn(
                '⚠️ [WHATSAPP BOT] 428 repetido sin estabilizar — reintento en 10 min ' +
                  '(o cerrá dispositivos vinculados viejos y POST /api/bot/reconnect).'
              );
              this.scheduleSlowRetry(10 * 60_000);
              return;
            }
            const delay = [3_000, 3_000, 10_000, 30_000, 60_000][this.count428 - 1];
            console.warn(`⚠️ [WHATSAPP BOT] Connection Terminated (428) ${this.count428}x — reconecto en ${delay / 1000}s.`);
            setTimeout(() => this.start(), delay);
            return;
          }

          this.reconnectAttempts += 1;
          if (this.reconnectAttempts > config.whatsappMaxReconnect) {
            // Antes acá se rendía PARA SIEMPRE: el 1/12/2026 una racha de 405
            // ("Connection Failure", transitorio del lado de WhatsApp) dejó el bot
            // mudo 6 días hasta que alguien tocó "Reconectar" en /admin. Ahora, tras
            // agotar los reintentos rápidos, sigue probando cada 10 min (pocas
            // conexiones por hora → no martilla a WhatsApp ni arriesga el número).
            this.gaveUp = true;
            console.warn(
              `⚠️ [WHATSAPP BOT] Sin conexión tras ${this.reconnectAttempts} intentos — ` +
                `reintento lento cada 10 min (POST /api/bot/reconnect para forzar ya).`
            );
            this.scheduleSlowRetry(10 * 60_000);
            return;
          }
          const delay = Math.min(30_000, 3_000 * this.reconnectAttempts);
          console.warn(`⚠️ [WHATSAPP BOT] Connection closed (${this.lastError}). Retry ${this.reconnectAttempts}/${config.whatsappMaxReconnect} in ${delay / 1000}s.`);
          setTimeout(() => this.start(), delay);
        } else if (connection === 'open') {
          console.log('✅ [WHATSAPP BOT] Connected to WhatsApp via Baileys.');
          this.isConnected = true;
          this.isConnecting = false;
          this.reconnectAttempts = 0;
          this.lastError = null;
          this.qrCodeDataUrl = null;
          this.qrRaw = null;
          this.sessionSince = Date.now();
          if (this.offlineFrom !== null && this.offlineTo === null) {
            this.offlineTo = Date.now();
            console.log(`[WHATSAPP BOT] Estuve caído ${Math.round((this.offlineTo - this.offlineFrom) / 1000)}s — atiendo lo que escribieron en ese lapso.`);
          }
          this.logEvent({ dir: 'sys', kind: 'connection', preview: `Conectado como ${(this.sock as any)?.user?.id?.split(':')[0] || '?'}`, status: 'delivered' });
        }
      });

      // Acuses de entrega / lectura → actualizan el estado del evento saliente.
      this.sock.ev.on('messages.update', (updates) => {
        if (this.socketGen !== myGen) return;
        for (const u of updates) {
          const st = (u.update as any)?.status;
          if (st == null) continue;
          // proto Status: 1=SERVER_ACK(enviado) 2=DELIVERY_ACK(entregado) 3=READ 4=PLAYED
          const mapped: BotEvent['status'] =
            st >= 4 ? 'read' : st === 3 ? 'read' : st === 2 ? 'delivered' : 'sent';
          this.setEventStatus(u.key?.id, mapped);
        }
      });

      // Handle inbound messages — 1:1 DMs only.
      // `notify` = mensaje en vivo. `append` = mensajes que WhatsApp agrega al chat:
      // normalmente historial, PERO esta sesión @lid entrega MUCHOS mensajes reales
      // como `append` (los del registro de Juan se perdían). Se procesan también los
      // `append` RECIENTES (ts < 90 s); el historial viejo lo filtra el chequeo de
      // timestamp + el dedup por contenido + el cortafuegos anti-ráfaga.
      this.sock.ev.on('messages.upsert', async (m) => {
        if (this.socketGen !== myGen) return; // listener de un socket viejo → ignorar
        if (m.type !== 'notify' && m.type !== 'append') return;
        const nowSec = Math.floor(Date.now() / 1000);
        // Ventana de gracia SOLO tras un pareo FRESCO (QR escaneado): ahí WhatsApp
        // vuelca el historial como `notify`. En una RECONEXIÓN normal NO hay ráfaga
        // (markOnlineOnConnect + ack ya lo cortan) → aplicar gracia ahí dejaba al
        // bot sin responder si el usuario escribía justo después de reconectar.
        const freshPair = this.lastQrAt > 0 && Date.now() - this.lastQrAt < 90_000;
        const sinceConnect = this.sessionSince ? Date.now() - this.sessionSince : Number.MAX_SAFE_INTEGER;
        if (freshPair && sinceConnect < 20_000) {
          console.log(`[WHATSAPP BOT] Gracia post-pareo (${Math.round(sinceConnect / 1000)}s) — ignoro ${m.messages?.length ?? 0} msg(s).`);
          return;
        }

        for (const msg of m.messages) {
          if (!msg.key) continue;
          const ts = Number(msg.messageTimestamp) || 0;

          // Mensaje viejo (historial que llegó como notify): un mensaje EN VIVO tiene
          // timestamp de hace segundos, no de hace minutos.
          if (ts && nowSec - ts > 90 && !this.sentWhileOffline(ts)) {
            console.log(`[WHATSAPP BOT] Ignoro mensaje viejo (${nowSec - ts}s) de ${msg.key.remoteJid} — historial.`);
            continue;
          }

          // Replay del MISMO mensaje físico (mismo key.id) → ya atendido.
          //
          // Antes había además un dedup por `ts` (segundo de envío) y un cortafuegos
          // que ignoraba 3 s de ese chat tras atender un mensaje. Los dos se sacaron:
          // el timestamp de WhatsApp viene en SEGUNDOS, así que al mandar varias
          // fotos de la galería de una vez, todas las que caían en el mismo segundo
          // se descartaban como "duplicadas", y el cortafuegos se comía el resto de
          // la ráfaga. Resultado: de 20 estudios cargados se guardaban 6 o 7 — los
          // demás nunca llegaban a la bóveda y por eso después "no se podían
          // descargar". Ahora NADA se descarta por tiempo: los mensajes de un mismo
          // chat se encolan y se procesan de a uno, en orden de llegada (ver
          // `enqueueForChat`). Las reentregas del @lid las sigue filtrando el dedup
          // por CONTENIDO (fileSha256 / texto) de `processIncomingMessage`.
          if (msg.key.id && !this.markSeen(`id:${msg.key.id}`)) {
            continue; // ya atendido (replay del mismo mensaje)
          }

          if (msg.key.fromMe && this.isSelfPaymentOk(msg)) {
            // Única excepción a "ignorar lo propio": el encargado de cobranzas usa el
            // MISMO teléfono del bot y confirma un pago por alias escribiendo
            // "OK BIO-…" en su chat consigo mismo (ahí le llega el comprobante).
            this.enqueueForChat(msg.key.remoteJid || '', () => this.handleSelfPaymentOk(msg));
            continue;
          }

          if (msg.key.fromMe) {
            // Messages sent FROM the bot's own linked account (e.g. testing by writing
            // to yourself from the same phone the bot is paired to) are ignored on
            // purpose — otherwise the bot would reply to its own messages in a loop.
            // Test the real flow from a DIFFERENT phone number.
            const dbgTxt =
              msg.message?.conversation ||
              msg.message?.extendedTextMessage?.text ||
              '[media/otro]';
            console.log(
              `[WHATSAPP BOT] Ignorando mensaje propio (fromMe) · remoteJid="${msg.key.remoteJid}" · participant="${msg.key.participant || ''}" · texto="${String(dbgTxt).slice(0, 40)}"`
            );
            this.logEvent({
              dir: 'in',
              jid: msg.key.remoteJid || undefined,
              phone: (msg.key.remoteJid || '').split('@')[0],
              kind: 'text',
              preview: `[IGNORADO fromMe] ${String(dbgTxt).slice(0, 120)}`,
              status: 'skipped',
              msgId: msg.key.id || undefined,
            });
            continue;
          }
          const jid = msg.key.remoteJid || '';
          // 1:1 DMs arrive either as "<phone>@s.whatsapp.net" or, for contacts WhatsApp
          // routes through its privacy-preserving "linked id" scheme, "<lid>@lid" — both
          // are valid individual chats. Groups ("@g.us") carry a `participant` (the
          // sender within the group) even when @lid-addressed; broadcasts/status/channels
          // use their own suffixes. Only true 1:1s (no participant) are handled here.
          const isDm = (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) && !msg.key.participant;
          if (!isDm) {
            console.log(`[WHATSAPP BOT] Ignorando jid no-DM: "${jid}" (participant="${msg.key.participant || ''}")`);
            continue;
          }
          // Acuse explícito: le decimos a WhatsApp que este mensaje ya llegó y se
          // leyó → deja de reempujarlo (era la fuente del bucle de "historial").
          this.sock?.readMessages([msg.key]).catch(() => {});
          // En cola por chat: una ráfaga de 20 fotos se procesa entera, de a una y
          // en orden, sin pisarse el estado del usuario entre medio.
          this.enqueueForChat(jid, () => this.processIncomingMessage(msg));
        }
      });
    } catch (err) {
      console.error('❌ [WHATSAPP BOT] Error initializing Baileys socket:', err);
      this.isConnecting = false;
    }
  }

  /** Confirmación exacta de pago ("OK BIO-123-456"), nada más en el mensaje. */
  static readonly SELF_OK_RE = /^\s*(ok|confirmar|confirmo|confirmado|pagado|acreditar|acreditado|aprobar)\s+BIO-\d+-\d+\s*$/i;

  /**
   * ¿Es un "OK BIO-…" tecleado en el chat del bot CONSIGO MISMO? Los avisos que manda
   * el bot nunca calzan (son de varias líneas), así que no puede auto-confirmarse.
   */
  private isSelfPaymentOk(msg: proto.IWebMessageInfo): boolean {
    const content = normalizeMessageContent(msg.message) || msg.message || undefined;
    const txt = String(content?.conversation || content?.extendedTextMessage?.text || '');
    if (!BaileysClient.SELF_OK_RE.test(txt)) return false;
    const me: any = this.sock?.user;
    const mine = [me?.id, me?.lid].filter(Boolean).map((x) => String(x).split('@')[0].split(':')[0]);
    const chat = (msg.key.remoteJid || '').split('@')[0].split(':')[0];
    return !msg.key.participant && mine.includes(chat);
  }

  private async handleSelfPaymentOk(msg: proto.IWebMessageInfo): Promise<void> {
    const remoteJid = msg.key.remoteJid || '';
    const content = normalizeMessageContent(msg.message) || msg.message || undefined;
    const body = String(content?.conversation || content?.extendedTextMessage?.text || '').trim();
    const own = this.botNumber();
    const { PaymentService } = await import('../services/payment.service');
    const { adminWhatsapp } = await PaymentService.getPaymentMethods();
    // Solo si el número del bot está cargado como cobranzas; si no, se ignora como siempre
    // (y nunca se le arma una cuenta de titular al propio bot).
    if (!adminWhatsapp.includes(own)) return;
    console.log(`[WHATSAPP BOT] Confirmación de pago desde el chat propio: ${JSON.stringify(body)}`);
    try {
      const response = await BotStateMachine.handleMessage({ from: own, body, channel: 'whatsapp' });
      if (response?.replyText) await this.sendMessage(remoteJid, response.replyText);
    } catch (e: any) {
      console.error('[WHATSAPP BOT] Error confirmando pago desde el chat propio:', e?.message || e);
    }
  }

  private async processIncomingMessage(msg: proto.IWebMessageInfo): Promise<void> {
    const remoteJid = msg.key.remoteJid || '';
    // remoteJid is "<phone>@s.whatsapp.net" for normal contacts, or "<lid>@lid" for
    // contacts WhatsApp only exposes via a linked-id (no real number in the stanza).
    const rawId = remoteJid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
    const isLid = remoteJid.endsWith('@lid');

    if (!/^\d{7,15}$/.test(rawId)) {
      console.warn(`[WHATSAPP BOT] Ignoring message from unparseable JID: ${remoteJid}`);
      return;
    }

    const nowMs = Date.now();
    // BotStateMachine keys users by "phone number". For @lid contacts we don't have
    // their real MSISDN (this Baileys version has no lid->phone resolver), so the lid
    // itself becomes their identity — they can still use the bot fully over WhatsApp;
    // only logging into the *web* dashboard needs a real phone number, which they won't
    // have unless they also register from the web with their actual number.
    const rawPhone = rawId;

    // WhatsApp nests the real payload for several common cases the web simulator
    // never hits: disappearing-messages chats (ephemeralMessage), "ver una vez"
    // media (viewOnceMessage / viewOnceMessageV2), and — muy habitual con una
    // cédula — la foto enviada como *archivo adjunto* con epígrafe
    // (documentWithCaptionMessage). Sin desanidar, `msg.message.imageMessage` /
    // `documentMessage` quedan undefined y el bot actúa como si no hubiera llegado
    // nada. normalizeMessageContent los desenvuelve para que el manejo de
    // imagen/documento/audio sea idéntico al del simulador.
    const content = normalizeMessageContent(msg.message) || msg.message || undefined;
    const normMsg = { ...msg, message: content } as proto.IWebMessageInfo;
    const imageMessage = content?.imageMessage;
    const documentMessage = content?.documentMessage;
    const audioMessage = content?.audioMessage;

    // Extract text
    let body =
      content?.conversation ||
      content?.extendedTextMessage?.text ||
      imageMessage?.caption ||
      documentMessage?.caption ||
      '';

    const inKind = audioMessage ? 'audio' : imageMessage ? 'image' : documentMessage ? 'document' : 'text';

    // Dedup principal: por CONTENIDO. Esta sesión @lid reentrega el MISMO mensaje
    // muchísimas veces (key.id distinto, hasta con varios segundos entre medio) y
    // también reentrega mensajes de rato atrás. Firmamos por (chat + contenido):
    // media = fileSha256 del protocolo (sin descargar); texto = el texto. Si esa
    // firma ya se atendió hace <120 s, se ignora. Preciso: NO descarta un mensaje
    // legítimo distinto aunque llegue pegado al anterior (antes el freno por tiempo
    // de 1,5 s se comía el "1" de confirmar la cédula durante la lluvia de reentregas).
    const sha =
      (imageMessage?.fileSha256 as Uint8Array | undefined) ||
      (documentMessage?.fileSha256 as Uint8Array | undefined) ||
      (audioMessage?.fileSha256 as Uint8Array | undefined);
    const bodyNorm = body.trim().toLowerCase();
    // Texto: la firma lleva además la HORA DE ENVÍO original del mensaje. Una
    // reentrega trae la misma hora; si el usuario vuelve a escribir lo mismo, la
    // hora es otra. Sin esto, el 7/12 un "ACEITO" escrito 22 s después de "aceito"
    // se descartó como duplicado y el registro quedó trabado en los Términos.
    const sentTs = Number(msg.messageTimestamp) || 0;
    const contentSig = sha ? `${inKind}:${Buffer.from(sha).toString('base64')}` : `text:${sentTs}:${bodyNorm}`;
    // Clave de dedup por contenido para ESTE arribo. Si es media, se recuerda para
    // poder BORRARLA si la descarga/descifrado falla (así el reenvío del usuario —o
    // la reentrega natural de WhatsApp— del MISMO archivo tiene otra oportunidad de
    // descifrarse en vez de rebotar como "duplicado" durante 2 min).
    const contentDedupKey = `${remoteJid}|${contentSig}`;
    const mediaDedupKey = sha ? contentDedupKey : undefined;
    if (body || sha) {
      // Respuestas cortas ("1", "si", "no", "ok") se repiten de verdad en un flujo
      // por pasos → ventana chica (4 s, solo mata la ráfaga de reentregas). Media y
      // textos largos casi nunca se repiten a propósito → ventana larga (2 min).
      const shortAnswer = !sha && bodyNorm.length <= 4;
      const windowMs = shortAnswer ? 4_000 : 120_000;
      const seenAt = this.recentContent.get(contentDedupKey) || 0;
      if (nowMs - seenAt < windowMs) {
        console.warn(`[WHATSAPP BOT] Inbound duplicado por contenido, ignoro (${remoteJid}, ${inKind}, ${nowMs - seenAt}ms)`);
        return;
      }
      this.recentContent.set(contentDedupKey, nowMs);
      if (this.recentContent.size > 800) {
        for (const [k, t] of this.recentContent) if (nowMs - t > 180_000) this.recentContent.delete(k);
      }
    }

    this.logEvent({
      dir: 'in',
      jid: remoteJid,
      phone: rawPhone,
      kind: inKind,
      preview: body || `[${inKind}]`,
      status: 'received',
      msgId: msg.key.id || undefined,
    });

    let mediaBuffer: Buffer | undefined;
    let mediaMimeType: string | undefined;
    let mediaFilename: string | undefined;
    let audioTranscriptionFailed = false;

    // Nota de voz / audio → transcribir con Niro y tratarlo como si el usuario hubiera escrito.
    // Así el audio funciona en TODO el flujo (registro, menú, preguntas) sin tocar el motor.
    if (audioMessage) {
      try {
        const audioBuf = await this.downloadWithRetry(normMsg);
        const mime = audioMessage.mimetype || 'audio/ogg';
        const ext = mime.includes('mp4') || mime.includes('m4a')
          ? 'm4a'
          : mime.includes('mpeg') || mime.includes('mp3')
            ? 'mp3'
            : mime.includes('wav')
              ? 'wav'
              : 'ogg';
        const transcript = audioBuf
          ? await NiroService.transcribeAudio(audioBuf, `wa_audio_${Date.now()}.${ext}`)
          : null;
        if (transcript) {
          body = body ? `${body} ${transcript}` : transcript;
          console.log('[WHATSAPP BOT] audio transcrito:', transcript.slice(0, 140));
        } else {
          console.warn('[WHATSAPP BOT] no se pudo transcribir el audio (descarga vacía o Niro sin texto)');
          audioTranscriptionFailed = true;
        }
      } catch (e) {
        console.warn('Could not download/transcribe audio message:', e);
        audioTranscriptionFailed = true;
      }
    }

    // Imagen o documento (foto de cédula, PDF escaneado, estudio médico…).
    if (imageMessage || documentMessage) {
      const isDoc = !imageMessage;
      const declaredMime =
        (isDoc ? documentMessage?.mimetype : imageMessage?.mimetype) ||
        (isDoc ? 'application/pdf' : 'image/jpeg');
      try {
        mediaBuffer = await this.downloadWithRetry(normMsg);
      } catch (e) {
        console.warn('[WHATSAPP BOT] no se pudo descargar el adjunto:', (e as any)?.message || e);
      }

      // Un buffer vacío / minúsculo = descarga fallida (media vencida en los
      // servers de WhatsApp, error de descifrado, etc.). Antes esto se guardaba
      // igual y el OCR devolvía texto vacío → "no transcribe nada". Ahora se
      // descarta y, si no vino texto junto, se le pide al usuario que reenvíe.
      if (mediaBuffer && mediaBuffer.length > 512) {
        mediaMimeType = declaredMime;
        const ext = extFromMime(declaredMime);
        mediaFilename = isDoc
          ? documentMessage?.fileName || `wa_doc_${Date.now()}.${ext}`
          : `wa_img_${Date.now()}.${ext}`;
      } else {
        console.warn(
          `[WHATSAPP BOT] adjunto ${isDoc ? 'documento' : 'imagen'} sin bytes utilizables ` +
            `(len=${mediaBuffer?.length ?? 0}) — pido reenvío`
        );
        mediaBuffer = undefined;
        // La descarga falló (media vencida en el CDN, sesión @lid con el descifrado
        // roto…). Sacamos la firma de contenido para que un reenvío del MISMO archivo
        // no rebote como "duplicado" y pueda reintentar el descifrado.
        if (mediaDedupKey) this.recentContent.delete(mediaDedupKey);
        if (!body.trim()) {
          await this.sendMessage(
            remoteJid,
            '📷 Recibí tu archivo pero no pude abrirlo. Por favor reenviá la *foto de la cédula* ' +
              '(mejor como foto, no como documento), o escribí tu *Nombre Completo y Número de Cédula*.'
          );
          this.sock?.sendPresenceUpdate('paused', remoteJid).catch(() => {});
          return;
        }
      }
    }

    // Sin texto, sin adjunto, y no fue un audio que falló al transcribir → no es un
    // mensaje real del usuario (una reacción, un "mensaje eliminado", un evento de
    // protocolo — WhatsApp los entrega igual como "mensajes" pero no traen nada
    // procesable). Antes esto SEGUÍA de largo con body='' y el motor lo trataba como
    // un silencio real ("hola"/smalltalk) — confirmado en vivo: llegó vacío justo en
    // medio de un timeout de inactividad y el bot contestó "seguimos" sin que la
    // persona hubiera escrito nada. Se ignora del todo, sin responder.
    if (!body.trim() && !mediaBuffer && !audioTranscriptionFailed) {
      console.log(`[WHATSAPP BOT] Evento sin contenido procesable de ${remoteJid} — ignorado (no es un mensaje real).`);
      return;
    }

    // Best-effort "escribiendo…" indicator while the engine works (OCR/vision calls can
    // take several seconds) — never let a presence hiccup break la respuesta.
    this.sock?.sendPresenceUpdate('composing', remoteJid).catch(() => {});

    // Sin esto no había forma de ver, después del hecho, QUÉ mandó realmente un
    // usuario (solo se logueaba el audio transcripto, nunca el texto tecleado) —
    // hacía imposible diagnosticar "el bot respondió cualquier cosa" sin poder
    // reproducirlo en el momento.
    console.log(`\n📩 [WHATSAPP INBOUND <- ${remoteJid}]: ${JSON.stringify(body)}${audioTranscriptionFailed ? ' (audio sin transcribir)' : ''}${mediaBuffer ? ' [+adjunto]' : ''}\n----------------------------------`);

    try {
      const response = await BotStateMachine.handleMessage({
        from: rawPhone,
        body,
        mediaBuffer,
        mediaMimeType,
        mediaFilename,
        isLid,
        audioTranscriptionFailed,
        channel: 'whatsapp',
      });

      // Reply to the exact JID the message arrived on (correct for both @s.whatsapp.net
      // and @lid) rather than reconstructing one from the bare phone/lid digits.
      // Ráfaga de cargas: mientras queden mensajes de ESTE chat esperando turno, los
      // acuses intermedios sin adjunto no se mandan. Cargar 20 estudios devolvía 20
      // veces "✅ Guardado en tu bóveda"; ahora sale el del último, que ya refleja el
      // estado final. Todo lo que lleve archivo adjunto se manda siempre.
      const sendReplyText = async () => {
        if (this.hasQueuedAfter(remoteJid) && !response.mediaAttachment && !(response.extraAttachments || []).length) {
          console.log(`[WHATSAPP BOT] Acuse intermedio omitido (ráfaga en curso) -> ${remoteJid}`);
          return true;
        }
        return this.sendMessage(remoteJid, response.replyText);
      };
      const sendAttachment = async () => {
        if (!response.mediaAttachment) return;
        if (response.mediaAttachment.kind === 'image') {
          await this.sendImage(
            remoteJid,
            response.mediaAttachment.buffer,
            response.mediaAttachment.caption,
            response.mediaAttachment.mimetype
          );
        } else {
          await this.sendDocument(
            remoteJid,
            response.mediaAttachment.buffer,
            response.mediaAttachment.filename,
            response.mediaAttachment.mimetype,
            response.mediaAttachment.caption
          );
        }
      };

      // mediaFirst: el adjunto (p. ej. el QR de pago de Bancard) va ANTES del texto,
      // así "escaneá el QR de arriba" queda literal en el chat.
      if (response.mediaFirst && response.mediaAttachment) {
        await sendAttachment();
        await sendReplyText();
      } else {
        await sendReplyText();
        await sendAttachment();
      }
      // Varios adjuntos (ej. "descargar todos mis documentos"): uno por mensaje, en
      // orden y con una pausa corta — WhatsApp castiga ráfagas de envíos seguidos.
      //
      // Cada envío va aislado y con UN reintento: antes, si uno fallaba (o el socket
      // se caía a mitad de la tanda) se cortaba la lista entera en silencio y la
      // persona recibía solo los primeros archivos sin enterarse de que faltaban.
      // Al final se avisa explícitamente qué no se pudo mandar.
      const extras = response.extraAttachments || [];
      const failed: string[] = [];
      for (let i = 0; i < extras.length; i++) {
        const extra = extras[i];
        await new Promise((r) => setTimeout(r, 900));
        let ok = false;
        for (let attempt = 1; attempt <= 2 && !ok; attempt++) {
          try {
            ok =
              extra.kind === 'image'
                ? await this.sendImage(remoteJid, extra.buffer, extra.caption, extra.mimetype)
                : await this.sendDocument(remoteJid, extra.buffer, extra.filename, extra.mimetype, extra.caption);
          } catch (e: any) {
            console.error(`[WHATSAPP BOT] Adjunto ${i + 1}/${extras.length} falló (intento ${attempt}/2):`, e?.message || e);
            ok = false;
          }
          if (!ok && attempt === 1) {
            // Puede ser un corte momentáneo del socket: esperamos a que vuelva.
            await this.waitForConnection(15_000);
            await new Promise((r) => setTimeout(r, 1_500));
          }
        }
        if (!ok) failed.push(extra.filename || extra.caption || `archivo ${i + 1}`);
      }
      if (failed.length) {
        await this.sendMessage(
          remoteJid,
          `⚠️ *No pude mandarte ${failed.length} de ${extras.length} archivo(s):*\n` +
            failed.map((f) => `• ${f}`).join('\n') +
            `\n\nVolvé a pedirlos y los reintento.`
        );
      }

      // Best-effort: remember the exact JID so later async messages (payment
      // confirmations, cron reminders) can reach @lid-only contacts too.
      prisma.user
        .updateMany({ where: { phoneNumber: rawPhone }, data: { whatsappJid: remoteJid } })
        .catch(() => {});
    } catch (err: any) {
      console.error(`Error processing message from ${rawPhone}${isLid ? ' (lid)' : ''}:`, err);
    } finally {
      this.sock?.sendPresenceUpdate('paused', remoteJid).catch(() => {});
    }
  }

  /**
   * Descarga el adjunto de un mensaje a un Buffer, con UN reintento. La primera
   * descarga después de recibir un mensaje falla de vez en cuando
   * ("failed to decrypt" / media aún no replicada en el CDN de WhatsApp); un
   * segundo intento con `reuploadRequest` la recupera. Devuelve undefined si
   * ambos intentos fallan o el resultado viene vacío.
   */
  private async downloadWithRetry(msg: proto.IWebMessageInfo): Promise<Buffer | undefined> {
    const opts = {
      logger: pino({ level: 'silent' }),
      reuploadRequest: this.sock!.updateMediaMessage,
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const buf = (await downloadMediaMessage(msg, 'buffer', {}, opts)) as Buffer;
        if (buf && buf.length) return buf;
        console.warn(`[WHATSAPP BOT] descarga de media vacía (intento ${attempt}/2)`);
      } catch (e) {
        console.warn(`[WHATSAPP BOT] descarga de media falló (intento ${attempt}/2):`, (e as any)?.message || e);
      }
      if (attempt === 1) await new Promise((r) => setTimeout(r, 800));
    }
    return undefined;
  }

  /**
   * Accepts either a bare phone number ("595981123456") or an already-suffixed JID
   * ("595981123456@s.whatsapp.net" / "<lid>@lid" — as captured from an inbound message
   * or stored on `user.whatsappJid`) and returns a JID ready for `sock.sendMessage`, or
   * null if it's not a recognizable target.
   */
  private resolveJid(target: string): string | null {
    const raw = (target || '').trim();
    if (raw.includes('@')) {
      return /^\d{7,20}@(s\.whatsapp\.net|lid)$/.test(raw) ? raw : null;
    }
    const cleanPhone = raw.replace(/[^0-9]/g, '');
    return /^\d{7,15}$/.test(cleanPhone) ? `${cleanPhone}@s.whatsapp.net` : null;
  }

  private jidCache = new Map<string, string>();

  /**
   * Resuelve un target a un JID válido para ENVIAR. Si es un número pelado, consulta
   * `onWhatsApp`: WhatsApp está migrando a direccionamiento LID y en varias cuentas los
   * envíos a `<num>@s.whatsapp.net` NO se entregan (sin lanzar error) — hay que usar el
   * `jid`/`lid` que devuelve la API. Si el número no está en WhatsApp, devuelve null.
   */
  private async resolveJidForSend(target: string): Promise<string | null> {
    const raw = (target || '').trim();
    if (raw.includes('@')) {
      return /^\d{7,20}@(s\.whatsapp\.net|lid)$/.test(raw) ? raw : null;
    }
    const cleanPhone = raw.replace(/[^0-9]/g, '');
    if (!/^\d{7,15}$/.test(cleanPhone)) return null;

    const cached = this.jidCache.get(cleanPhone);
    if (cached) return cached;

    const fallback = `${cleanPhone}@s.whatsapp.net`;
    // A socket can still exist while pairing or reconnecting. Querying it then
    // may hang the request that generated an OTP until WhatsApp times out.
    if (!this.sock || !this.isConnected) return fallback;
    try {
      const res = await this.sock.onWhatsApp(cleanPhone);
      const hit: any = Array.isArray(res) ? res[0] : undefined;
      console.log(`[WHATSAPP BOT] onWhatsApp(${cleanPhone}) -> ${JSON.stringify(hit || null)}`);
      if (!hit || hit.exists === false) {
        console.warn(`[WHATSAPP BOT] ${cleanPhone} NO está en WhatsApp — no se envía.`);
        return null;
      }
      const jid = hit.lid || hit.jid || fallback;
      this.jidCache.set(cleanPhone, jid);
      return jid;
    } catch (e: any) {
      console.warn(`[WHATSAPP BOT] onWhatsApp(${cleanPhone}) falló (${e?.message}) — uso ${fallback}`);
      return fallback;
    }
  }

  /**
   * Sends a plain text WhatsApp message
   */
  public async sendMessage(target: string, text: string): Promise<boolean> {
    const phone = (target || '').replace(/[^0-9@.]/g, '').split('@')[0];
    const jid = await this.resolveJidForSend(target);
    if (!jid) {
      console.warn(`[WHATSAPP BOT] Refusing to send to invalid target "${target}"`);
      this.logEvent({ dir: 'out', phone, kind: 'text', preview: text, status: 'failed', error: 'destino inválido o no está en WhatsApp' });
      return false;
    }

    // Última red contra el doble mensaje: si ya mandamos ESTE texto exacto a ESTE
    // chat hace menos de 20 s, no lo repetimos (re-entrega de WhatsApp / replay tras
    // reinicio / listener duplicado). No afecta el uso normal: el bot nunca manda el
    // mismo texto dos veces seguidas al mismo chat a propósito.
    if (this.isDuplicateOutbound(jid, text)) {
      console.warn(`[WHATSAPP BOT] Envío duplicado evitado -> ${jid}: ${text.slice(0, 60)}…`);
      this.logEvent({ dir: 'out', jid, phone, kind: 'text', preview: text, status: 'skipped', error: 'duplicado (anti doble mensaje)' });
      return true;
    }

    console.log(`\n📨 [WHATSAPP OUTBOUND -> ${jid}]:\n${text}\n----------------------------------`);

    if (this.sock && this.isConnected) {
      try {
        const sent = await this.sock.sendMessage(jid, { text });
        this.logEvent({ dir: 'out', jid, phone, kind: 'text', preview: text, status: 'sent', msgId: sent?.key?.id || undefined });
        return true;
      } catch (err: any) {
        console.error(`Failed to send real WhatsApp message to ${jid}:`, err);
        this.logEvent({ dir: 'out', jid, phone, kind: 'text', preview: text, status: 'failed', error: err?.message || String(err) });
        return false;
      }
    }

    this.logEvent({ dir: 'out', jid, phone, kind: 'text', preview: text, status: 'skipped', error: 'bot desconectado' });
    return true; // Logged and handled
  }

  /**
   * Sends an inline photo (e.g. a payment QR code) rather than a file attachment.
   */
  public async sendImage(
    target: string,
    buffer: Buffer,
    caption?: string,
    mimetype = 'image/png'
  ): Promise<boolean> {
    const jid = await this.resolveJidForSend(target);
    if (!jid) {
      console.warn(`[WHATSAPP BOT] Refusing to send image to invalid target "${target}"`);
      return false;
    }

    console.log(`🖼️ [WHATSAPP IMAGE -> ${jid}]: (${buffer.length} bytes)`);
    const phone = jid.split('@')[0];

    if (this.sock && this.isConnected) {
      try {
        const sent = await this.sock.sendMessage(jid, { image: buffer, mimetype, caption });
        this.logEvent({ dir: 'out', jid, phone, kind: 'image', preview: caption || '[imagen]', status: 'sent', msgId: sent?.key?.id || undefined });
        return true;
      } catch (err: any) {
        console.error(`Failed to send image to ${jid}:`, err);
        this.logEvent({ dir: 'out', jid, phone, kind: 'image', preview: caption || '[imagen]', status: 'failed', error: err?.message || String(err) });
        return false;
      }
    }

    // Sin socket no se mandó nada: devolver `true` hacía que el que llama diera el
    // envío por bueno y siguiera con el resto de la tanda (los archivos "se
    // enviaban" sin salir nunca del servidor).
    this.logEvent({ dir: 'out', jid, phone, kind: 'image', preview: caption || '[imagen]', status: 'failed', error: 'bot desconectado' });
    return false;
  }

  /**
   * Sends a document (like 3x3cm Sticker PDF or medical study)
   */
  public async sendDocument(
    target: string,
    buffer: Buffer,
    fileName: string,
    mimetype = 'application/pdf',
    caption?: string
  ): Promise<boolean> {
    const jid = await this.resolveJidForSend(target);
    if (!jid) {
      console.warn(`[WHATSAPP BOT] Refusing to send document to invalid target "${target}"`);
      return false;
    }

    console.log(`📎 [WHATSAPP ATTACHMENT -> ${jid}]: Document ${fileName} (${buffer.length} bytes)`);
    const phone = jid.split('@')[0];

    if (this.sock && this.isConnected) {
      try {
        const sent = await this.sock.sendMessage(jid, {
          document: buffer,
          mimetype,
          fileName,
          caption,
        });
        this.logEvent({ dir: 'out', jid, phone, kind: 'document', preview: caption || fileName, status: 'sent', msgId: sent?.key?.id || undefined });
        return true;
      } catch (err: any) {
        console.error(`Failed to send document to ${jid}:`, err);
        this.logEvent({ dir: 'out', jid, phone, kind: 'document', preview: caption || fileName, status: 'failed', error: err?.message || String(err) });
        return false;
      }
    }

    this.logEvent({ dir: 'out', jid, phone, kind: 'document', preview: caption || fileName, status: 'failed', error: 'bot desconectado' });
    return false;
  }

  private lastMeNumber: string | null = null;

  /**
   * Número REAL del WhatsApp vinculado (el que escaneó el QR). Es el que tiene que
   * ir en los links wa.me: la variable WHATSAPP_BOT_NUMBER puede haber quedado con
   * un número anterior si se re-vinculó el bot con otro teléfono.
   */
  public botNumber(): string {
    const me: any = this.sock?.user;
    const n = me?.id ? String(me.id).split(':')[0].split('@')[0].replace(/\D/g, '') : '';
    if (n.length >= 7) this.lastMeNumber = n;
    return this.lastMeNumber || config.baileys.botNumber;
  }

  public getStatus() {
    const me: any = this.sock?.user;
    return {
      connected: this.isConnected,
      connecting: this.isConnecting,
      qrCode: this.qrCodeDataUrl,
      reconnectAttempts: this.reconnectAttempts,
      gaveUp: this.gaveUp,
      lastError: this.lastError,
      meNumber: me?.id ? String(me.id).split(':')[0].split('@')[0] : null,
      meName: me?.name || me?.verifiedName || null,
      sessionSince: this.sessionSince,
      metrics: this.getMetrics(),
    };
  }

  /**
   * ¿Este mensaje (ts en segundos) se mandó mientras el bot estaba desconectado?
   * WhatsApp los entrega al reconectar con su hora original, así que el filtro de
   * "mensaje viejo" los tiraba. Se aceptan si caen dentro del último corte (con
   * margen) y llegan dentro de los 10 min de haber vuelto; cortes de más de 2 h no
   * se recuperan (responder a algo de hace horas confunde más de lo que ayuda).
   */
  private sentWhileOffline(tsSec: number): boolean {
    if (this.offlineFrom === null) return false;
    const now = Date.now();
    const to = this.offlineTo ?? now;
    if (this.offlineTo !== null && now - this.offlineTo > 10 * 60_000) return false;
    if (to - this.offlineFrom > 2 * 60 * 60_000) return false;
    const t = tsSec * 1000;
    return t >= this.offlineFrom - 30_000 && t <= to + 90_000;
  }

  /**
   * Reintento lento tras agotar los rápidos: el bot nunca queda caído para siempre
   * por un corte transitorio. Un solo timer a la vez; si alguien reconecta a mano
   * antes, `start()` ve la conexión en curso/abierta y no hace nada.
   */
  private scheduleSlowRetry(ms: number): void {
    if (this.slowRetryTimer) clearTimeout(this.slowRetryTimer);
    this.slowRetryTimer = setTimeout(() => {
      this.slowRetryTimer = null;
      if (this.isConnected || this.isConnecting) return;
      console.log('🔄 [WHATSAPP BOT] Reintento lento de conexión…');
      this.start().catch((e) => console.error('❌ [WHATSAPP BOT] Reintento lento falló:', e));
    }, ms);
  }

  /** Force a fresh connection attempt (used after the client has given up). */
  public async reconnect(): Promise<void> {
    if (this.slowRetryTimer) {
      clearTimeout(this.slowRetryTimer);
      this.slowRetryTimer = null;
    }
    this.reconnectAttempts = 0;
    this.gaveUp = false;
    this.lastLogoutAt = 0; // re-vinculado manual: no lo cuentes como "loop"
    if (this.isConnected || this.isConnecting) return;

    // Si la última caída fue un logout / 401, las credenciales en disco ya no
    // sirven. El guard de "logout en loop" frena la reconexión pero NO limpia la
    // carpeta, así que un `start()` posterior vuelve a cargar esas credenciales
    // muertas → Baileys intenta *reanudar* la sesión (no emite QR) → 401 de nuevo.
    // Resultado: el botón "Generar nuevo QR" nunca mostraba un QR. Acá, en el
    // reintento manual, borramos la sesión para arrancar una vinculación limpia.
    const err = (this.lastError || '').toLowerCase();
    if (err.includes('401') || err.includes('logged out') || err.includes('logout')) {
      clearAuthDir(config.baileys.authDir);
      console.log('🧹 [WHATSAPP BOT] Sesión inválida (401) borrada — se generará un QR nuevo para vincular.');
      this.qrRaw = null;
      this.qrCodeDataUrl = null;
      this.lastError = null;
    }

    await this.start();
  }
}

/**
 * Extensión de archivo a partir del mimetype real que declara WhatsApp. Antes el
 * nombre se fijaba siempre a `.jpg`, así que un PNG o un PDF de la cédula llegaban
 * al OCR con la extensión equivocada y `OcrAiService.guessMime()` los mandaba como
 * image/jpeg (o Tesseract intentaba rasterizar un PDF).
 */
function extFromMime(mime: string): string {
  const m = (mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('pdf')) return 'pdf';
  if (m.includes('heic') || m.includes('heif')) return 'heic';
  return 'jpg';
}

export const whatsappBot = new BaileysClient();
