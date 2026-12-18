import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { loadSettings, setSettings } from '../config/settings';
import { openStore } from '../clients/entity-store';
import { initDependencies } from '../config/dependencies';
import { loadOrCreateVapidKeys } from '../config/vapid';
import { consoleContext } from '../http/types';
import { pollOnce } from '../jobs/poll';
import { ladenOnce } from '../jobs/laden';
import { createApp } from './app';
import { startScheduler } from './scheduler';

/**
 * Process entry point of a self-hosted instance (spec 004): check settings, open the data file,
 * load the push keys, then serve the API + PWA and start the 5-minute Zonneplan poll.
 * Exits 1 on bad settings or a failed migration.
 */
async function main(): Promise<void> {
  const { settings, errors, warnings } = loadSettings();
  warnings.forEach((w) => console.warn(w));
  if (errors.length) {
    errors.forEach((e) => console.error(e));
    process.exit(1);
  }
  setSettings(settings);

  let store;
  try {
    fs.mkdirSync(settings.dataDir, { recursive: true });
    store = openStore(path.join(settings.dataDir, 'charger.db'));
  } catch (error: any) {
    console.error(`[server] cannot open data in ${settings.dataDir}: ${error.message}`);
    // Docker creates a missing bind-mount folder as root, which the node user cannot write to
    console.error(`[server] the folder must be writable by uid ${process.getuid?.()}; create it before the first start: mkdir data`);
    process.exit(1);
  }
  initDependencies(store);
  await loadOrCreateVapidKeys(store, settings);

  const server = serve({ fetch: createApp(settings).fetch, port: settings.port }, () => {
    console.log(`[server] listening on :${settings.port}, data in ${settings.dataDir}`);
  });
  let stopScheduler = () => {};
  if (settings.laden) {
    // Laadsturing via Home Assistant: every minute, instead of the Zonneplan charge plans.
    // With POLLING_ENABLED=false it only reads (dry run), so a laptop next to the Pi never touches the charger.
    console.log(`[server] laadsturing via Home Assistant at ${settings.laden.haUrl}${settings.pollingEnabled ? '' : ' (dry run: the charger is never changed)'}`);
    stopScheduler = startScheduler({ pollOnce: () => ladenOnce(consoleContext()), buildTime: settings.buildTime, intervalMs: 60_000 });
  } else if (settings.pollingEnabled) {
    stopScheduler = startScheduler({ pollOnce: () => pollOnce(consoleContext()), buildTime: settings.buildTime });
  } else {
    console.log('[server] polling is off (POLLING_ENABLED=false): no Zonneplan polls, no automatic plans');
  }

  const shutdown = (signal: string) => {
    console.log(`[server] ${signal} received, shutting down`);
    stopScheduler();
    server.close(() => {
      store.close();
      process.exit(0);
    });
    // Do not hang on open keep-alive connections
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error) => {
  console.error(`[server] start-up failed: ${error?.message ?? error}`);
  process.exit(1);
});
