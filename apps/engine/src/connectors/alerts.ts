// Outbound alerts: Telegram, Discord, Slack and generic JSON webhooks.
import { config } from '../config';
import { logger } from '../log';

const log = logger('alerts');

export type AlertKind = 'trade' | 'risk' | 'lesson' | 'evolution' | 'error' | 'info' | 'digest';

/** Whether the channel accepted the message. */
async function post(url: string, body: unknown): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) log.warn('alert delivery failed', { host: new URL(url).host, status: res.status });
    return res.ok;
  } finally {
    clearTimeout(timer);
  }
}

export class Alerts {
  private sentAt: number[] = [];

  /** Is there anywhere to send to? */
  configured(): boolean {
    const c = config.connectors;
    return Boolean((c.telegramToken && c.telegramChats.length) || c.discordWebhook || c.slackWebhook || c.webhooks.length);
  }

  /** Returns how many channels accepted the message. */
  async send(kind: AlertKind, text: string): Promise<number> {
    const c = config.connectors;
    // the digest has its own switch (MIDAS_DIGEST_UTC_HOUR), so it is not filtered by kind
    if (!c.alertKinds.includes(kind) && kind !== 'error' && kind !== 'digest') return 0;
    const now = Date.now();
    this.sentAt = this.sentAt.filter(t => now - t < 60_000);
    // flood guard; the one message a day is not what it is there for
    if (this.sentAt.length >= 20 && kind !== 'digest') return 0;
    this.sentAt.push(now);
    const line = `[MIDAS ${kind}] ${text}`.slice(0, 3500);
    const jobs: Promise<boolean>[] = [];
    if (c.telegramToken) {
      for (const chat of c.telegramChats) {
        jobs.push(post(`https://api.telegram.org/bot${c.telegramToken}/sendMessage`, { chat_id: chat, text: line, disable_web_page_preview: true }));
      }
    }
    // Discord refuses anything longer than 2,000 characters
    if (c.discordWebhook) jobs.push(post(c.discordWebhook, { content: line.slice(0, 2000) }));
    if (c.slackWebhook) jobs.push(post(c.slackWebhook, { text: line }));
    for (const url of c.webhooks) jobs.push(post(url, { source: 'midas', kind, text, ts: new Date(now).toISOString() }));
    return (await Promise.allSettled(jobs)).filter(r => r.status === 'fulfilled' && r.value).length;
  }
}
