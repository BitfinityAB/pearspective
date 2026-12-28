import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { allowedHostsFor, createApp, DEFAULT_ALLOWED_HOSTS, originsOf } from './app';
import { ConfigStore, hiddenPollInterval } from './config';
import { createGhClient, type GhClient } from './gh';
import { SnapshotHub } from './hub';
import { Poller } from './poller';
import { PollLoop, Presence } from './presence';
import { createCodeHost, createIssueTracker } from './providers/registry';
import { openStorage } from './storage/startup';
import { ThemeRegistry, themeDirs } from './themes/registry';
import { TicketSync } from './ticket-sync';
import { serveWebUi } from './web-ui';

const HOST = '127.0.0.1';

export interface ServerOptions {
  configPath: string;
  distDir: string;
  /** The folder that contains the built-in `themes/`. */
  themesRoot: string;
  port: number;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  gh?: GhClient;
}

export interface RunningServer {
  url: string;
  close(): Promise<void>;
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const { configPath } = options;
  const store = await ConfigStore.open(configPath);
  const provider = createCodeHost(store.get(), options.gh ?? createGhClient());
  // Changing issueTracker in config.json takes effect after a server restart.
  const tracker = createIssueTracker(store.get());
  const { store: database, stored, statusCategories } = openStorage(store.get(), configPath);
  // Status categories are global, so they are worth seeding even when this org has no stored state.
  tracker?.seedStatusCategories?.(statusCategories);
  const tickets = tracker ? new TicketSync({ tracker, codeHost: provider, now: Date.now, store: database, stored }) : undefined;
  const themes: ThemeRegistry = new ThemeRegistry({
    ...themeDirs(configPath, options.themesRoot),
    onChange: () => poller.setThemesVersion(themes.version()),
  });
  await themes.load();
  const hub = new SnapshotHub();
  const poller = new Poller({
    provider,
    config: () => store.get(),
    tickets,
    store: database,
    stored,
    onChange: (snapshot) => {
      hub.publish(snapshot);
      // One line per refresh makes it easy to confirm polling slows down or stops when no tab is visible.
      console.log(`[${new Date().toLocaleTimeString()}] ${snapshot.prs.length} PRs, ${snapshot.rateLimit?.remaining ?? '?'} API points left${snapshot.stale ? ', stale' : ''}${snapshot.fromStore ? ', from local database' : ''}`);
    },
  });
  poller.setThemesVersion(themes.version());
  themes.watch();
  const presence = new Presence();
  const loop = new PollLoop({
    poller,
    presence,
    intervalMs: () => (store.get().refreshIntervalSec === 0 ? null : store.get().refreshIntervalSec * 1000),
    hiddenIntervalMs: () => hiddenPollInterval(store.get()),
  });

  const server = createServer();
  const release = () => {
    loop.stop();
    themes.close();
    database.close();
  };
  let port: number;
  try {
    port = await listen(server, options.port);
  } catch (error) {
    release();
    throw error;
  }
  // Built after listening, so a picked free port is the one that is allowed.
  const allowedHosts = options.allowedHosts ?? (options.port === 4100 ? DEFAULT_ALLOWED_HOSTS : allowedHostsFor(port));
  const app = createApp({ poller, presence, loop, provider, store, hub, themes, allowedHosts, allowedOrigins: options.allowedOrigins ?? originsOf(allowedHosts) });
  serveWebUi(app, options.distDir);
  server.on('request', app);
  loop.start();

  return {
    url: `http://${HOST}:${port}`,
    close: () =>
      new Promise((resolve) => {
        release();
        server.close(() => resolve());
        // Open event streams would otherwise keep the server from closing.
        server.closeAllConnections();
      }),
  };
}
