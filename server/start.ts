import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import { allowedHostsFor, createApp, DEFAULT_ALLOWED_HOSTS, originsOf } from './app';
import { ConfigStore, hiddenPollInterval } from './config';
import { createGhClient, type GhClient } from './gh';
import { SnapshotHub } from './hub';
import { Poller } from './poller';
import { PollLoop, Presence } from './presence';
import { createCodeHost, createIssueTracker } from './providers/registry';
import { createSetupApp, ghScopes } from './setup/app';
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
  /** `if-missing` serves the setup screen instead of failing when there is no config. */
  setup?: 'never' | 'if-missing';
  /** Told when a switch between setup and dashboard fails; setup is served again. */
  onError?: (error: unknown) => void;
}

export interface RunningServer {
  url: string;
  runSetup(): Promise<void>;
  close(): Promise<void>;
}

/** One of the two apps the port can serve, with what has to stop when it is replaced. */
interface Stage {
  kind: 'setup' | 'dashboard';
  app: Express;
  release(): void;
}

interface Access {
  allowedHosts: string[];
  allowedOrigins: string[];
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

async function openDashboard(options: ServerOptions, access: Access): Promise<Stage> {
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
  const app = createApp({ poller, presence, loop, provider, store, hub, themes, ...access });
  serveWebUi(app, options.distDir);
  loop.start();
  return {
    kind: 'dashboard',
    app,
    release: () => {
      loop.stop();
      themes.close();
      database.close();
    },
  };
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  let stage: Stage | null = null;
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();

  const server = createServer((req, res) => {
    if (stage) stage.app(req, res);
    else res.writeHead(503).end();
  });
  const port = await listen(server, options.port);
  // Decided after listening, so a picked free port is the one that is allowed.
  const allowedHosts = options.allowedHosts ?? (options.port === 4100 ? DEFAULT_ALLOWED_HOSTS : allowedHostsFor(port));
  const access: Access = { allowedHosts, allowedOrigins: options.allowedOrigins ?? originsOf(allowedHosts) };

  // Switches run one at a time, so two of them cannot each leave a poller running.
  const enqueue = (change: () => Promise<void>) => {
    const result = queue.then(async () => {
      if (!closed) await change();
    });
    queue = result.catch(() => undefined);
    return result;
  };

  const openSetup = (): Stage => {
    const app = express();
    app.use(createSetupApp({
      configPath: options.configPath,
      gh: options.gh ?? createGhClient(),
      scopes: () => ghScopes(),
      ...access,
      onDone: () => void enqueue(showDashboard),
    }));
    serveWebUi(app, options.distDir);
    return { kind: 'setup', app, release: () => undefined };
  };

  async function showDashboard(): Promise<void> {
    if (stage?.kind === 'dashboard') return;
    try {
      const next = await openDashboard(options, access);
      if (closed) next.release();
      else stage = next;
    } catch (error) {
      console.error('Starting the dashboard failed:', error);
      stage = openSetup();
      options.onError?.(error);
    }
  }

  try {
    stage = options.setup === 'if-missing' && !existsSync(options.configPath) ? openSetup() : await openDashboard(options, access);
  } catch (error) {
    server.close();
    server.closeAllConnections();
    throw error;
  }

  return {
    url: `http://${HOST}:${port}`,
    runSetup: () =>
      enqueue(async () => {
        if (stage?.kind === 'setup') return;
        stage?.release();
        stage = openSetup();
        // Open event streams belong to the old dashboard.
        server.closeAllConnections();
      }),
    close: async () => {
      closed = true;
      await queue;
      stage?.release();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // Open event streams would otherwise keep the server from closing.
        server.closeAllConnections();
      });
    },
  };
}
