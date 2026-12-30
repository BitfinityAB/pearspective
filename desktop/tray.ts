import { Menu, Tray } from 'electron';

export interface TrayActions {
  open(): void;
  setupAgain?(): void;
  openData(): void;
  quit(): void;
}

export function createTray(image: string, actions: TrayActions): Tray {
  const tray = new Tray(image);
  tray.setToolTip('Pearspective');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open', click: actions.open },
    ...(actions.setupAgain ? [{ label: 'Run setup again', click: actions.setupAgain }] : []),
    { label: 'Open data folder', click: actions.openData },
    { type: 'separator' as const },
    { label: 'Quit', click: actions.quit },
  ]));
  tray.on('double-click', actions.open);
  return tray;
}
