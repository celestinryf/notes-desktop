type Modifiers = { ctrlKey: boolean, metaKey: boolean };
type LetterKey = { key: string, code: string, altKey: boolean };

const MAC_CHORDS: Record<string, string> = {
  'Ctrl+Y': 'Cmd+Shift+Z',
  'Ctrl+Space': 'Control+Space',
  'Ctrl+Shift+[': 'Cmd+Option+[',
  'Ctrl+Shift+]': 'Cmd+Option+]',
  'Ctrl+Alt+[': 'Control+Option+[',
  'Ctrl+Alt+]': 'Control+Option+]',
  'Ctrl+Shift+Del': 'Cmd+Shift+Delete',
};

type SystemBin = 'Recycle Bin' | 'Trash';

const isMacPlatform = (platform: string) => platform === 'darwin' || /^Mac/.test(platform);
const systemBinOf = (platform: string): SystemBin | null => (/^win/i.test(platform) ? 'Recycle Bin' : isMacPlatform(platform) ? 'Trash' : null);

function primaryHeld(e: Modifiers, mac: boolean) {
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey || e.metaKey;
}

function primaryModifiers(held: boolean, mac: boolean): Modifiers {
  return { ctrlKey: held && !mac, metaKey: held && mac };
}

function letterOf(e: LetterKey, mac: boolean) {
  return mac && e.altKey && /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : e.key.toLowerCase();
}

const fileManagerName = (mac: boolean) => (mac ? 'Finder' : 'Explorer');

function shortcutText(text: string, mac: boolean) {
  if (!mac) return text;
  const chords = Object.entries(MAC_CHORDS).reduce((out, [other, macChord]) => out.split(other).join(macChord), text);
  return chords.replace(/\bCtrl(?=[+ ]|$)/g, 'Cmd').replace(/\bAlt(?=\+|$)/g, 'Option');
}

export { fileManagerName, isMacPlatform, letterOf, primaryHeld, primaryModifiers, shortcutText, systemBinOf };
export type { LetterKey, Modifiers, SystemBin };
