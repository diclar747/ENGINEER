import { describe, it, expect, vi } from 'vitest';

vi.mock('../whatsapp/baileys.client', () => ({ whatsappBot: { sendMessage: vi.fn(), getStatus: () => ({ connected: false }) } }));
vi.mock('../services/niro.service', () => ({ NiroService: { enabled: false, chat: vi.fn() } }));

import { AppointmentService } from '../services/appointment.service';

const H = 3600_000;

describe('AppointmentService.payDeadline (reserva impaga)', () => {
  const c = new Date('2026-12-08T12:00:00Z');
  it('consulta lejana → 24 h para pagar', () => {
    expect(AppointmentService.payDeadline(c, new Date(c.getTime() + 5 * 24 * H)).getTime()).toBe(c.getTime() + 24 * H);
  });
  it('consulta en 10 h → hasta 2 h antes', () => {
    expect(AppointmentService.payDeadline(c, new Date(c.getTime() + 10 * H)).getTime()).toBe(c.getTime() + 8 * H);
  });
  it('consulta en 1 h → mínimo 30 min', () => {
    expect(AppointmentService.payDeadline(c, new Date(c.getTime() + 1 * H)).getTime()).toBe(c.getTime() + 0.5 * H);
  });
  it('consulta en 20 min → nunca después de la consulta', () => {
    expect(AppointmentService.payDeadline(c, new Date(c.getTime() + 20 * 60_000)).getTime()).toBe(c.getTime() + 20 * 60_000);
  });
});
