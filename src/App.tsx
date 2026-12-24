import { useEffect } from 'react';
import { useStore } from './store';
import TopBar from './components/TopBar';
import Canvas from './components/Canvas';
import LeftPanel from './components/LeftPanel';
import RightPanel from './components/RightPanel';
import ExportDialog from './components/ExportDialog';
import PreviewModal from './components/PreviewModal';
import ArrangeDialog from './components/ArrangeDialog';
import RepeatDialog from './components/RepeatDialog';
import ListingCardsDialog from './components/ListingCardsDialog';
import ListingDialog from './components/ListingDialog';
import PhotoSwapDialog from './components/PhotoSwapDialog';
import StylesDialog from './components/StylesPanel';
import EmailExportDialog from './components/EmailExportDialog';
import InboxPreviewDialog from './components/InboxPreview';
import PdfExportDialog from './components/PdfExportDialog';
import ClaudeDialog from './components/ClaudeDialog';
import BrandsDialog from './components/BrandsDialog';
import ClaudePanel, { chatWidth } from './components/ClaudePanel';
import FolderPickerHost from './components/FolderPicker';
import { CanvasDock, NewBoardDialog } from './components/NewBoard';
import { emailRootOf } from './email/boards';
import { Modal } from './ui/controls';
import { installShortcuts, SHORTCUTS } from './shortcuts';
import { installClipboard } from './clipboard';
import { installAutomation } from './automation';
import { loadBrands } from './brand';
import { loadLibrary } from './library';
import { LibraryDialog, SaveToLibraryDialog } from './components/LibraryDialogs';
import { installChat } from './chat';
import { isElectron } from './platform';
import { ensureDocFonts } from './fonts';
import { restoreAutosave, startAutosave } from './project';
import { initWorkspace } from './workspace';
import TabBar from './components/TabBar';
import Home from './components/Home';
import Switcher from './components/Switcher';
import StorageDialog from './components/StorageDialog';
import TasteDialog from './components/TasteDialog';
import PostNumbersDialog from './components/PostNumbersDialog';

export default function App() {
  const chatOpen = useStore((s) => s.chatOpen) && isElectron;
  const panelsHidden = useStore((s) => s.panelsHidden);
  const homeOpen = useStore((s) => s.homeOpen);

  useEffect(() => {
    const offs = [installShortcuts(), installClipboard(), installAutomation(), installChat()];
    document.documentElement.style.setProperty('--chat-w', `${chatWidth()}px`);
    try {
      if (isElectron && localStorage.getItem('spread.chatOpen')) useStore.getState().set({ chatOpen: true });
    } catch {
      // storage unavailable
    }
    void loadBrands();
    void loadLibrary();
    let stopAutosave: (() => void) | void;
    (isElectron ? initWorkspace().then(() => false) : restoreAutosave())
      .then((restored) => {
        if (restored) {
          useStore.getState().toast('Restored your last session');
          window.dispatchEvent(new Event('spread:fit'));
        }
      })
      .catch(() => {})
      .finally(() => {
        stopAutosave = startAutosave();
      });
    return () => {
      offs.forEach((f) => f());
      if (typeof stopAutosave === 'function') stopAutosave();
    };
  }, []);

  return (
    <div className={`app ${chatOpen ? 'with-chat' : ''} ${panelsHidden ? 'no-panels' : ''} ${isElectron ? 'with-tabs' : ''}`}>
      <DocEffects />
      {isElectron && <TabBar />}
      <TopBar />
      <LeftPanel />
      <Canvas />
      <RightPanel />
      {chatOpen && <ClaudePanel />}
      <CanvasDock />
      {homeOpen && <Home />}
      {isElectron && <Switcher />}
      <Dialogs />
      <Toasts />
    </div>
  );
}

// Kept out of App so that an edit (a new doc) or a toast doesn't re-render every panel.

/** The document's fonts and the window title follow the active row. */
function DocEffects() {
  const doc = useStore((s) => s.doc);
  useEffect(() => {
    ensureDocFonts(doc);
  }, [doc]);

  useEffect(() => {
    document.title = `${doc.name} — Spread`;
  }, [doc.name]);
  return null;
}

function Dialogs() {
  const modal = useStore((s) => s.modal);
  // Only an open dialog needs the row itself.
  const doc = useStore((s) => (s.modal ? s.doc : null));
  const close = () => useStore.getState().set({ modal: null });
  const emailRoot = doc && emailRootOf(doc);
  return (
    <>
      {modal === 'export' && (emailRoot ? <EmailExportDialog onClose={close} root={emailRoot} nodes={doc!.nodes} /> : doc?.kind === 'document' ? <PdfExportDialog /> : <ExportDialog />)}
      {modal === 'pdf' && <PdfExportDialog />}
      {modal === 'new-board' && <NewBoardDialog />}
      {modal === 'claude' && <ClaudeDialog />}
      {modal === 'brands' && <BrandsDialog />}
      {modal === 'library' && <LibraryDialog />}
      {modal === 'taste' && <TasteDialog />}
      {modal === 'post-numbers' && <PostNumbersDialog />}
      <SaveToLibraryDialog />
      {modal === 'preview' && <PreviewModal />}
      {modal === 'inbox' && emailRoot && <InboxPreviewDialog root={emailRoot} onClose={close} />}
      {modal === 'arrange' && <ArrangeDialog />}
      {modal === 'repeat' && <RepeatDialog />}
      <ListingCardsDialog />
      <ListingDialog />
      <PhotoSwapDialog />
      {modal === 'styles' && <StylesDialog />}
      {modal === 'storage' && <StorageDialog />}
      {modal === 'shortcuts' && (
        <Modal title="Keyboard shortcuts" onClose={close} width={560}>
          <div className="shortcuts">
            {SHORTCUTS.map(([k, v]) => (
              <div key={k} className="shortcut-row">
                <kbd>{k}</kbd>
                <span>{v}</span>
              </div>
            ))}
          </div>
          <p className="hint">On Mac, Ctrl is ⌘.</p>
        </Modal>
      )}
      <FolderPickerHost />
    </>
  );
}

function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.kind ?? ''}${t.action || t.sticky ? ' has-action' : ''}`}>
          <span>{t.text}</span>
          {t.action && (
            <button className="toast-action" onClick={() => useStore.getState().dismissToast(t.id, 'action')}>
              {t.action.label}
            </button>
          )}
          {t.sticky && (
            <button className="toast-close" aria-label="Close" title="Close" onClick={() => useStore.getState().dismissToast(t.id)}>
              ×
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
