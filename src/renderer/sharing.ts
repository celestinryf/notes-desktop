import { el } from './dom.ts';
import { state, lockedNow } from './state.ts';
import { currentHtml } from './note-html.ts';
import { find } from './find-state.ts';
import * as H from '../shared/helpers.mts';
import { escapeHtml } from './text.ts';
import { toast } from './toast.ts';
import { placePopover } from './popover.ts';
import { isShown } from './band.ts';
import { noticeIfSlow, oneAtATime } from './slow-notice.ts';

interface SharingDeps {
  api: NotesApi;
  flushSave: () => Promise<boolean>;
  closeFind: () => void;
  GUEST: boolean;
  exportOfCurrent: () => { name: string; html: string };
  exportCurrent: () => Promise<unknown>;
  startLiveHost: () => Promise<unknown>;
  openLiveDialog: (mode: 'link' | 'join') => void;
  stopLive: () => Promise<unknown>;
}

const BODY_EXPORTS = ['copy-html', 'copy-text', 'email', 'pdf', 'html'];
const MARKDOWN_EXPORTS = ['copy-md', 'md'];

function hideItems(actions: string[], hidden: boolean) {
  for (const action of actions) el.shareMenu.querySelector('[data-action="' + action + '"]')?.classList.toggle('hidden', hidden);
}

export function createSharing({ api, flushSave, closeFind, GUEST, exportOfCurrent, exportCurrent, startLiveHost, openLiveDialog, stopLive }: SharingDeps) {
  function syncShareMenu() {
    const n = state.current;
    if (!n) return;
    el.shareReveal.classList.toggle('hidden', !n.filePath);
    el.shareLiveHost.classList.toggle('hidden', !!n.live || !!n.locked || (!!n.filePath && !n.home));
    el.shareLiveStop.classList.toggle('hidden', !n.live);
    hideItems(BODY_EXPORTS, H.holdsNoText(n));
    hideItems(MARKDOWN_EXPORTS, !H.sharesAsMarkdown(n));
  }

  function openShareMenu() {
    if (!state.current || state.current.trashedAt) return;
    syncShareMenu();
    placePopover(el.shareMenu, isShown(el.shareBtn) ? el.shareBtn : el.moreBtn);
  }

  const copyConvertedMarkdown = oneAtATime(async () => {
    const note = state.current;
    if (!note) return;
    const r = await noticeIfSlow(api.app.noteMarkdown(note.id), () => toast('Converting…'));
    if (state.currentId !== note.id || lockedNow()) { toast('The note changed while converting; nothing was copied.'); return; }
    if (!r.ok) { toast('Could not copy: ' + r.error); return; }
    await api.app.copy({ text: r.content });
    toast('Copied as Markdown' + (r.warning ? '. ' + r.warning : ''));
  });

  function closeShareMenu() {
    el.shareMenu.classList.add('hidden');
  }

  async function shareAction(action: string) {
    closeShareMenu();
    let note = state.current;
    if (!note) return;
    if (note.locked && !note.unlocked) { toast('Unlock the note first.'); return; }
    await flushSave();
    if (!state.current || state.current.id !== note.id) return;
    note = state.current;
    const titleLine = note.title ? note.title + '\n\n' : '';
    const textless = H.holdsNoText(note);
    if ((BODY_EXPORTS.includes(action) && textless) || (MARKDOWN_EXPORTS.includes(action) && !H.sharesAsMarkdown(note))) { toast('Notes holds no text for this file, so it cannot be shared that way.'); return; }
    try {
      if (action === 'copy-md' && textless) await copyConvertedMarkdown();
      else if (action === 'copy-md') { await api.app.copy({ text: H.noteToMarkdown(note) }); toast('Copied as Markdown'); }
      else if (action === 'copy-text') { await api.app.copy({ text: titleLine + H.plainTextFromMarkdown(el.bodyInput.value) }); toast('Copied as plain text'); }
      else if (action === 'copy-html') { await api.app.copy({ text: H.noteToMarkdown(note), html: (note.title ? '<h1>' + escapeHtml(note.title) + '</h1>' : '') + currentHtml({ formulasAsTex: true }) }); toast('Copied as rich text'); }
      else if (action === 'copy-note-link') { await api.app.copy({ text: '[' + (H.deriveTitle(note) || 'Note') + '](note://' + note.id + ')' }); toast('Copied. Paste it into another note to link here.'); }
      else if (action === 'email') { const r = await api.app.emailNote(note.id); toast(r.ok ? (r.truncated ? 'Opened your mail app. The note was long, so the email holds the first part; attach a PDF for the rest.' : 'Opened your mail app with the note.') : 'Could not open mail: ' + r.error); }
      else if (action === 'pdf') {
        if (find.open) closeFind();
        if (GUEST) {
          const r = await api.book.export('pdf', Object.assign(exportOfCurrent(), { dialogTitle: 'Save as PDF' }));
          if (r.ok) toast('Saved PDF to ' + r.filePath); else if (!r.canceled) toast('Could not save PDF: ' + r.error);
          return;
        }
        const chosen = await api.app.pdfPath(note.id);
        if (!chosen.ok) { if (!chosen.canceled) toast('Could not save PDF: ' + chosen.error); return; }
        if (state.currentId !== note.id || lockedNow()) { toast('The note changed while the dialog was open; nothing was saved.'); return; }
        await flushSave();
        const r = await api.app.writePdf(chosen.filePath);
        if (r.ok) toast('Saved PDF to ' + r.filePath); else toast('Could not save PDF: ' + r.error);
      }
      else if (action === 'html') { const r = await api.app.exportHtml(note.id, currentHtml()); if (r.ok) toast('Saved HTML to ' + r.filePath); else if (!r.canceled) toast('Could not save HTML: ' + r.error); }
      else if (action === 'md') { await exportCurrent(); }
      else if (action === 'reveal') { await api.files.reveal(note.id); }
      else if (action === 'live-host') { await startLiveHost(); }
      else if (action === 'live-join') { openLiveDialog('join'); }
      else if (action === 'live-stop') { await stopLive(); }
    } catch (err) {
      toast('Share failed: ' + (err.message || err));
    }
  }

  return { syncShareMenu, openShareMenu, closeShareMenu, shareAction };
}
