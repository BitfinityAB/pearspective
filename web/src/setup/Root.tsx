import { useEffect, useMemo, useState } from 'react';
import type { DashboardApi } from '../api/client';
import { App } from '../App';
import { createSetupApi } from './api';
import { SetupScreen } from './SetupScreen';

interface Mode { mode: 'setup' | 'dashboard'; canCancel?: boolean }

const readMode = (): Promise<Mode> => fetch('/api/mode').then((response) => response.json() as Promise<Mode>);

/** The server swaps from setup to the dashboard on the same port, so requests fail briefly in between. */
async function reloadOnDashboard() {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if ((await readMode().catch(() => null))?.mode === 'dashboard') break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  location.reload();
}

export function Root({ api }: { api: DashboardApi }) {
  const [mode, setMode] = useState<Mode | null>(null);
  const setupApi = useMemo(createSetupApi, []);
  useEffect(() => {
    // The dashboard reports an unreachable server itself.
    readMode().then(setMode, () => setMode({ mode: 'dashboard' }));
  }, []);
  if (!mode) return null;
  return mode.mode === 'setup' ? <SetupScreen api={setupApi} canCancel={!!mode.canCancel} onDone={() => void reloadOnDashboard()} /> : <App api={api} />;
}
