import { join } from 'node:path';

interface Input { appData: string; exe: string | undefined; appId: string; clsid?: string }

/** Windows ties notifications to a Start menu shortcut; Electron's own would point into the temporary unpack folder. */
export function portableShortcut({ appData, exe, appId, clsid }: Input) {
  if (!exe) return null;
  return {
    path: join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Pearspective.lnk'),
    options: { target: exe, appUserModelId: appId, ...(clsid ? { toastActivatorClsid: clsid } : {}) },
  };
}
