import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// config reads the environment once, at import
async function load(env: Record<string, string>) {
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  vi.resetModules();
  return (await import('../src/config')).config;
}

describe('boolean settings', () => {
  beforeEach(() => vi.stubEnv('MIDAS_LIVE_TRADING', ''));
  afterEach(() => vi.unstubAllEnvs());

  it('reads the usual spellings, in any case and with stray spaces', async () => {
    for (const v of ['1', 'true', 'yes', 'on', 'TRUE', ' On ']) expect((await load({ MIDAS_LIVE_TRADING: v })).live.enabled).toBe(true);
    for (const v of ['0', 'false', 'no', 'off', 'False', ' OFF ']) expect((await load({ MIDAS_LIVE_TRADING: v })).live.enabled).toBe(false);
  });

  it('keeps live trading off and its readiness gate on when nothing is set', async () => {
    const c = await load({ MIDAS_LIVE_TRADING: '', MIDAS_LIVE_REQUIRE_READINESS: '' });
    expect(c.live.enabled).toBe(false);
    expect(c.live.requireReadiness).toBe(true);
  });

  it('refuses to start on a value it does not know, for either flag', async () => {
    // a typo must not quietly choose a side: "flase" could switch a safety flag off
    for (const v of ['flase', 'ture', '2', 'enabled', 'null']) {
      await expect(load({ MIDAS_LIVE_TRADING: v })).rejects.toThrow('MIDAS_LIVE_TRADING must be true or false');
    }
    await expect(load({ MIDAS_LIVE_TRADING: '', MIDAS_LIVE_REQUIRE_READINESS: 'flase' })).rejects.toThrow('MIDAS_LIVE_REQUIRE_READINESS must be true or false');
  });

  it('refuses a number that is not one', async () => {
    await expect(load({ MIDAS_LIVE_MAX_ORDER_USD: '25usd' })).rejects.toThrow('must be a number');
  });
});
