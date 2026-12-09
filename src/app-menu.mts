type MenuTemplate = Electron.MenuItemConstructorOptions[];
type AppMenuOptions = { platform: NodeJS.Platform, appName: string, devTools: boolean, hide: () => void };
type MenuApi = { buildFromTemplate: (template: MenuTemplate) => Electron.Menu, setApplicationMenu: (menu: Electron.Menu | null) => void };

const separator: Electron.MenuItemConstructorOptions = { type: 'separator' };

function appMenuTemplate(o: AppMenuOptions): MenuTemplate | null {
  const develop: MenuTemplate = o.devTools ? [{ role: 'toggleDevTools' }] : [];
  if (o.platform !== 'darwin') return develop.length ? [{ label: 'Develop', submenu: develop }] : null;
  return [
    {
      label: o.appName,
      submenu: [
        { role: 'about' },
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
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        separator,
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    { label: 'View', submenu: [...develop, { role: 'togglefullscreen' }] },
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
export type { AppMenuOptions };
