import { describe, it, expect, vi } from 'vitest';

vi.mock('../whatsapp/baileys.client', () => ({ whatsappBot: { sendMessage: vi.fn(), getStatus: () => ({ connected: false }) } }));
vi.mock('../services/niro.service', () => ({ NiroService: { enabled: false, chat: vi.fn() } }));

import { normContactPhone } from '../whatsapp/bot-state-machine';

describe('normContactPhone', () => {
  it('móvil PY local → 595…', () => {
    expect(normContactPhone('0981123456', '595986000000')).toBe('595981123456');
    expect(normContactPhone('0981 123 456', '595986000000')).toBe('595981123456');
  });
  it('con + → sin +', () => {
    expect(normContactPhone('+5511987654321', '595986000000')).toBe('5511987654321');
  });
  it('titular de Brasil: no toca formatos locales', () => {
    expect(normContactPhone('0981123456', '5511987654321')).toBe('0981123456');
  });
  it('ya internacional queda igual', () => {
    expect(normContactPhone('595981123456', '595986000000')).toBe('595981123456');
  });
});
