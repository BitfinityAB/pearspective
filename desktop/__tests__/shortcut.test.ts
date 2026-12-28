import { portableShortcut } from '../shortcut';

const appData = 'C:/Users/alex/AppData/Roaming';

describe('portableShortcut', () => {
  it('points at the exe that was started, not the unpacked copy', () => {
    const shortcut = portableShortcut({ appData, exe: 'D:/tools/Pearspective-1.0.0.exe', appId: 'app.id', clsid: '{1}' })!;
    expect(shortcut.path.replaceAll('\\', '/')).toBe(`${appData}/Microsoft/Windows/Start Menu/Programs/Pearspective.lnk`);
    expect(shortcut.options).toEqual({ target: 'D:/tools/Pearspective-1.0.0.exe', appUserModelId: 'app.id', toastActivatorClsid: '{1}' });
  });

  it('is not written outside the portable exe', () => {
    expect(portableShortcut({ appData, exe: undefined, appId: 'app.id' })).toBeNull();
  });
});
