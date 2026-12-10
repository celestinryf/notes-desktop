import { isMacPlatform, letterOf, primaryHeld, primaryModifiers, shortcutText } from '../shared/primary-key.mts';
import type { LetterKey, Modifiers } from '../shared/primary-key.mts';
import { displayAccelerator, parseAccelerator } from '../shared/helpers.mts';

const onMac = isMacPlatform(navigator.platform);
const LABELLED_ATTRIBUTES = ['title', 'placeholder', 'aria-label'];

const primary = (e: Modifiers) => primaryHeld(e, onMac);
const primaryInit = (held: boolean) => primaryModifiers(held, onMac);
const keyLetter = (e: LetterKey) => letterOf(e, onMac);
const keyText = (text: string) => shortcutText(text, onMac);
const hotkeyText = (accelerator: string | undefined) => displayAccelerator(accelerator, onMac).replace(/ /g, '');
const parseHotkey = (text: string) => parseAccelerator(text, onMac);
const isDeleteKey = (e: { key: string }) => e.key === 'Delete' || (onMac && e.key === 'Backspace');

function labelShortcuts(root: Element) {
  if (!onMac) return;
  for (const element of [root, ...root.querySelectorAll('*')]) {
    for (const name of LABELLED_ATTRIBUTES) {
      const value = element.getAttribute(name);
      if (value) element.setAttribute(name, keyText(value));
    }
  }
  const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    if (node.nodeValue) node.nodeValue = keyText(node.nodeValue);
  }
}

export { hotkeyText, isDeleteKey, keyLetter, keyText, labelShortcuts, parseHotkey, primary, primaryInit };
