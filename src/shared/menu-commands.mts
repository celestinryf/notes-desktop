import { shortcutText } from './primary-key.mts';

type MenuSection = 'app' | 'file' | 'edit' | 'view';
type MenuCommand = { id: string, label: string, keys: string, fromAnyWindow?: boolean };
type MenuEntry = MenuCommand | 'separator';

const MENU_COMMANDS = {
  app: [
    { id: 'settings', label: 'Settings…', keys: 'Ctrl+,', fromAnyWindow: true },
  ],
  file: [
    { id: 'new-note', label: 'New note', keys: 'Ctrl+N', fromAnyWindow: true },
    { id: 'new-folder', label: 'New folder', keys: 'Ctrl+Shift+N', fromAnyWindow: true },
    { id: 'new-tab', label: 'New tab', keys: 'Ctrl+T' },
    { id: 'open-file', label: 'Open a file as a note…', keys: 'Ctrl+O', fromAnyWindow: true },
    'separator',
    { id: 'close-tab', label: 'Close this tab', keys: 'Ctrl+W' },
    { id: 'save', label: 'Save', keys: 'Ctrl+S' },
    'separator',
    { id: 'printBtn', label: 'Print…', keys: 'Ctrl+Shift+P' },
  ],
  edit: [
    { id: 'find', label: 'Find in this note', keys: 'Ctrl+F' },
    { id: 'replace', label: 'Find and replace', keys: 'Ctrl+H' },
  ],
  view: [
    { id: 'palette', label: 'Command palette', keys: 'Ctrl+P', fromAnyWindow: true },
    'separator',
    { id: 'sidebar', label: 'Show or hide the sidebar', keys: 'Ctrl+\\' },
    { id: 'list', label: 'Show or hide the note list', keys: 'Ctrl+Shift+\\' },
    { id: 'sourceBtn', label: 'Switch between source and rendered view', keys: 'Ctrl+E' },
    'separator',
    { id: 'reload-page', label: 'Reload the page', keys: 'Ctrl+R' },
    'separator',
    { id: 'zoom-in', label: 'Zoom in', keys: 'Ctrl+=' },
    { id: 'zoom-out', label: 'Zoom out', keys: 'Ctrl+-' },
    { id: 'zoom-reset', label: 'Actual size', keys: 'Ctrl+0' },
  ],
} satisfies Record<MenuSection, MenuEntry[]>;

const MENU_COMMAND_LIST: MenuCommand[] = Object.values(MENU_COMMANDS).flat().filter((entry): entry is MenuCommand => entry !== 'separator');

function menuCommand(id: string) {
  const found = MENU_COMMAND_LIST.find((c) => c.id === id);
  if (!found) throw new Error('No menu command "' + id + '"');
  return found;
}

const isMenuCommandId = (id: unknown): id is string => typeof id === 'string' && MENU_COMMAND_LIST.some((c) => c.id === id);

const ACCELERATOR_PARTS: Record<string, string> = { Cmd: 'Command', Option: 'Alt', Control: 'Control', Shift: 'Shift' };

function macAccelerator(keys: string) {
  return shortcutText(keys, true).split('+').map((part) => ACCELERATOR_PARTS[part] ?? part).join('+');
}

export { MENU_COMMANDS, MENU_COMMAND_LIST, isMenuCommandId, macAccelerator, menuCommand };
export type { MenuCommand, MenuEntry, MenuSection };
