import { MENU_COMMANDS, macAccelerator } from './shared/menu-commands.mts';
import type { MenuEntry } from './shared/menu-commands.mts';

type MenuTemplate = Electron.MenuItemConstructorOptions[];
type EditCommand = MainEvents['app:editCommand'][0];
type AppMenuOptions = { platform: NodeJS.Platform, appName: string, devTools: boolean, hide: () => void, run: (id: string) => void, edit: (command: EditCommand) => void };
type MenuApi = { buildFromTemplate: (template: MenuTemplate) => Electron.Menu, setApplicationMenu: (menu: Electron.Menu | null) => void };

const separator: Electron.MenuItemConstructorOptions = { type: 'separator' };
const fullScreen: Electron.MenuItemConstructorOptions = {
  id: 'full-screen',
  label: 'Enter or leave full screen',
  accelerator: 'Control+Command+F',
  click: (_item, focused) => { if (focused) focused.setFullScreen(!focused.isFullScreen()); },
};

function commandItems(entries: MenuEntry[], run: (id: string) => void): MenuTemplate {
  return entries.map((entry) => (entry === 'separator' ? separator : { id: entry.id, label: entry.label, accelerator: macAccelerator(entry.keys), click: () => run(entry.id) }));
}

function appMenuTemplate(o: AppMenuOptions): MenuTemplate | null {
  const develop: MenuTemplate = o.devTools ? [{ role: 'toggleDevTools' }] : [];
  if (o.platform !== 'darwin') return develop.length ? [{ label: 'Develop', submenu: develop }] : null;
  const commands = (entries: MenuEntry[]) => commandItems(entries, o.run);
  return [
    {
      label: o.appName,
      submenu: [
        { role: 'about' },
        separator,
        ...commands(MENU_COMMANDS.app),
        separator,
        { role: 'services' },
        separator,
        { id: 'hide-app', label: 'Hide ' + o.appName, click: () => o.hide() },
        { role: 'hideOthers' },
        { role: 'unhide' },
        separator,
        { role: 'quit' },
      ],
    },
    { label: 'File', submenu: commands(MENU_COMMANDS.file) },
    {
      label: 'Edit',
      submenu: [
        { id: 'undo', label: 'Undo', accelerator: 'Command+Z', click: () => o.edit('undo') },
        { id: 'redo', label: 'Redo', accelerator: 'Command+Shift+Z', click: () => o.edit('redo') },
        separator,
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
        separator,
        ...commands(MENU_COMMANDS.edit),
      ],
    },
    { label: 'View', submenu: [...commands(MENU_COMMANDS.view), separator, ...develop, fullScreen] },
    {
      label: 'Window',
      role: 'window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        separator,
        { role: 'front' },
      ],
    },
  ];
}

function installAppMenu(menu: MenuApi, o: AppMenuOptions) {
  const template = appMenuTemplate(o);
  menu.setApplicationMenu(template ? menu.buildFromTemplate(template) : null);
}

export { appMenuTemplate, installAppMenu };
export type { EditCommand };
