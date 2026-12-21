// `npm run feeds:check -- [minutes] [feed ids…]` — runs the real poller against
// the live feeds, without the engine or a database, and reports each feed's
// state and lag. With no minutes it asks every feed once. Lag needs a longer
// run: only items that appear while we watch have a measurable one.
import { config } from '../config';
import { sleep } from '../util/async';
import { FeedMonitor } from './health';
import { DEFAULT_FEED_IDS, FEED_REGISTRY, RssPoller, healthKey, resolveFeed } from './rss';

async function main() {
  const [first, ...rest] = process.argv.slice(2);
  const minutes = Number(first ?? 0) || 0;
  const ids = rest.length ? rest : minutes > 0 ? [...DEFAULT_FEED_IDS, ...config.feeds.extra] : Object.keys(FEED_REGISTRY);
  const monitor = new FeedMonitor();
  const poller = new RssPoller(monitor);
  const start = Date.now();
  let passed = 0;
  let polls = 0;
  const report = () => {
    console.log(`feeds:check ${new Date(start).toISOString()} → ${new Date().toISOString()} rounds=${polls} passed-on=${passed}`);
    const state = new Map(poller.schedule().map(s => [s.feed, s]));
    let healthy = 0;
    for (const id of ids) {
      const f = resolveFeed(id);
      const s = f && state.get(healthKey(f));
      if (!f || !s) continue;
      const m = monitor.stats(healthKey(f));
      if (s.failures === 0) healthy++;
      const lag = m.medianLagSec === undefined ? 'lag –' : `median lag ${Math.round(m.medianLagSec)}s (n=${m.nLag})`;
      console.log(`${s.failures === 0 ? 'ok     ' : 'backoff'} ${healthKey(f).padEnd(22)} items/day ${String(m.itemsDay).padStart(4)}  ${lag}${s.failures ? `  failures ${s.failures}, next try in ${Math.max(0, Math.round((s.nextPollMs - Date.now()) / 1000))}s` : ''}`);
    }
    console.log(`${healthy} of ${ids.length} healthy`);
  };
  process.on('SIGINT', () => (report(), process.exit(130)));
  do {
    passed += (await poller.poll(ids)).length;
    polls++;
    if (minutes > 0) await sleep(config.feeds.pollSec * 1000);
  } while (Date.now() - start < minutes * 60_000);
  report();
}

if (process.argv[1] && /feeds[\\/]check\.ts$/.test(process.argv[1])) await main();
