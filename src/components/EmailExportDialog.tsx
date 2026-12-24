import { useEffect, useMemo, useRef, useState } from 'react';
import {
  IconArrowLeft as ArrowLeft,
  IconCheck as Check,
  IconCopy as Copy,
  IconDownload as Download,
  IconFolder as FolderOpen,
  IconLink as Link2,
  IconUpload as Upload,
  IconWarning as TriangleAlert,
} from '../ui/icons';
import type { Doc, EmailPlatform, FrameNode, SceneNode } from '../types';
import { computeLayout } from '../layout';
import { homeDir, isElectron, revealInFolder, saveFilesToFolder, writeFiles } from '../platform';
import {
  boardHosting,
  emailPlatform,
  hostEmailImages,
  missingAddressText,
  ownAddress,
  pictureFileName,
  pictureSources,
  pictureSrc,
  pictureUrlProblem,
  picturesToRender,
  picturesWithoutAddress,
  platformWarnings,
  recordSaved,
  renderedNames,
  RENTCAFE_NOTE,
  RENTCAFE_STEPS,
  sendFolder,
  setBoardHosting,
  setEmailPlatform,
  useWordPress,
  type PictureSources,
} from '../email/hosting';
import { Button, Modal, Segmented } from '../ui/controls';
import { buildEmailHtml, GMAIL_CLIP_BYTES, joinUrl, parseNameTags, phoneStackSetting, type EmailImage } from '../email/html';
import { checkPictureUrls } from '../email/livecheck';
import { renderEmailImages, type RenderedEmailImage } from '../email/images';
import { sendChecks } from '../email/checklist';
import { linkCounts } from '../email/linkmap';
import './email.css';
import { noteExport } from '../library';
import { useStore } from '../store';
import { ExportFolderRow, useExportFolder } from './ExportFolder';
import { InboxChecks, InboxStage, useInboxPreview } from './InboxPreview';
import { HostingField, openLinkItem, revealLinkItem, useHostingIssue, useLinkItems } from './LinkEditor';
import { goToCheck } from './SendChecklist';
import { blobToDataUrl } from '../pdf';
import { useThumbUrl } from '../assets';
import { findNode } from '../tree';
import { PictureAddressField } from './PictureAddress';
import EmailPdfButton from './EmailPdfButton';

// Email export. Step one is short on purpose: how the send check stands, anything still to fix
// (fixed on the canvas, not here), where the pictures live, and the HTML size. Subject, preview
// text and every link and picture are edited on the board itself (the Inbox and Links panels).
// Step two renders the pictures at 2x, previews the real HTML on desktop and phone, then uploads
// and copies it, or writes pictures + email.html to a folder.
//
// Picture addresses come from the same resolver Claude's export uses (pictureSources/pictureSrc),
// and nothing is copied or saved as email.html while a picture would be a bare file name.
//
// With the pictures in one folder (RentCafe, or uploaded by hand anywhere), step one is the whole job,
// as three numbered steps: save the pictures to the send's folder in Downloads (readable names, Finder
// opens on it), upload them and paste the folder's link (Spread loads every picture from it), then copy.
// Pictures render as soon as the window opens, so it can say which files are new since the last save.

interface Props {
  onClose: () => void;
  /** The email's root auto-layout frame. */
  root: FrameNode;
  /** The board's top-level nodes (context only; layout is computed from `root`). */
  nodes: SceneNode[];
}

/** "3 links and 1 picture still need attention." */
function fixSummary(items: ReturnType<typeof useLinkItems>) {
  const open = items.filter((i) => i.fix);
  const links = open.filter((i) => i.link?.issue).length;
  const pics = open.length - links;
  const part = (n: number, w: string) => (n ? `${n} ${w}${n === 1 ? '' : 's'}` : '');
  return `${[part(links, 'link'), part(pics, 'picture')].filter(Boolean).join(' and ')} still need${open.length === 1 ? 's' : ''} attention.`;
}

function formatKb(bytes: number) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** "/Users/nate/Downloads/SF monthly" → "Downloads/SF monthly". */
const tidyPath = (p: string) => (homeDir && p.startsWith(homeDir + '/') ? p.slice(homeDir.length + 1) : p);

/** A picture's thumbnail; asks for it and re-renders when it arrives. */
function PictureThumb({ id }: { id: string }) {
  const thumb = useThumbUrl(id);
  return thumb ? <img src={thumb} alt="" /> : null;
}

/** Every picture in the email: thumbnail, exported name, and its own web address (optional). */
function PictureList({ board, root, images, sources }: { board: Doc; root: FrameNode; images: EmailImage[]; sources: PictureSources }) {
  const own = images.filter((im) => ownAddress(sources, im.nodeId)).length;
  return (
    <details className="em-pics">
      <summary className="em-label">
        Each picture
        {own ? ` (${own} with ${own === 1 ? 'its own address' : 'their own addresses'})` : ''}
      </summary>
      <div className="em-images">
        {images.map((im) => {
          const n = findNode([root], im.nodeId);
          const name = parseNameTags(n?.name ?? '').clean || im.fileName;
          return (
            <div key={im.nodeId} className="em-image">
              <span className="em-thumb">{n?.type === 'image' && n.assetId ? <PictureThumb id={n.assetId} /> : null}</span>
              <div className="em-image-main">
                <div className="em-image-name">
                  <b>{name}</b>
                  <span className="muted">{ownAddress(sources, im.nodeId) ? 'not exported' : pictureFileName(sources, im.nodeId, im.fileName)}</span>
                </div>
                <PictureAddressField board={board} nodeId={im.nodeId} />
              </div>
            </div>
          );
        })}
      </div>
      <p className="hint">A picture that’s already online (a listing photo, say) can use its address as is. Spread then leaves it out of the export.</p>
    </details>
  );
}

export default function EmailExportDialog({ onClose, root }: Props) {
  const layout = useMemo(() => computeLayout([root]), [root]);
  const defaultTitle = parseNameTags(root.name).clean.replace(/^email\s*\/\s*/i, '') || 'Email';
  const [step, setStep] = useState<'setup' | 'review'>('setup');
  const board = useStore((s) => s.doc);
  const title = board.email?.subject ?? '';
  const preheader = board.email?.preheader ?? '';
  const htmlTitle = title.trim() || defaultTitle;
  const wp = useWordPress((s) => s.wp);
  const platform: EmailPlatform = emailPlatform(board);
  const rentcafe = platform === 'rentcafe';
  /** WordPress URLs from this session's upload. */
  const [hosted, setHosted] = useState<Record<string, string>>({});
  const [rendered, setRendered] = useState<{
    files: RenderedEmailImage[];
    dataUrls: Record<string, string>;
    warnings: string[];
    key: string;
  } | null>(null);
  // One resolver for every picture address, the same one Claude's export uses.
  const sources = useMemo(
    () =>
      pictureSources(
        board,
        {
          uploaded: hosted,
          files: rendered ? renderedNames(rendered.files, board) : undefined,
        },
        wp,
      ),
    [board, hosted, rendered, wp],
  );
  const hosting = sources.hosting;
  const mode = hosting.mode;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  /** The HTML was copied at least once since the window opened (copied flips back after a moment). */
  const [everCopied, setEverCopied] = useState(false);
  const [done, setDone] = useState<{
    folder: string;
    count: number;
    html: boolean;
  } | null>(null);
  /** Shows the RentCafe paste steps after a copy. */
  const [pasteSteps, setPasteSteps] = useState(false);
  const projectName = useStore((s) => s.project.name);
  const tracking = board.email?.tracking;
  /** Rows set to stack go one under another on phones; otherwise phones get the desktop layout. */
  const stackRows = board.email?.phoneLayout === 'stack';
  /** Rows marked to stack on phones (phoneStack / [stack]); the phone setting only matters when there are some. */
  const stackable = useMemo(() => {
    let n = 0;
    (function walk(list: SceneNode[]) {
      for (const c of list) {
        if (c.type !== 'frame') continue;
        if (c.layout === 'row' && c.visible && phoneStackSetting(c) === 'stack') n++;
        walk(c.children);
      }
    })([root]);
    return n;
  }, [root]);
  const dest = useExportFolder(projectName);
  const items = useLinkItems(board);
  const toFix = linkCounts(items).fix;
  const hostIssue = useHostingIssue(board, items);

  const urlFor = (s: PictureSources) => (nodeId: string, fileName: string) => pictureSrc(s, nodeId, fileName);
  const imageUrl = urlFor(sources);

  const compiled = useMemo(
    () =>
      buildEmailHtml(root, layout, {
        title: htmlTitle,
        preheader,
        imageUrl,
        tracking,
        stackRows,
      }),
    // imageUrl closes over the picture sources
    [root, layout, htmlTitle, preheader, tracking, stackRows, sources], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const images = compiled.images;
  /** The pictures Spread renders and exports: the ones without their own web address. */
  const toRender = useMemo(() => picturesToRender(sources, images), [sources, images]);
  const imagesKey = toRender.map((i) => `${i.nodeId}:${i.fileName}:${i.width}x${i.height}:${i.matte}`).join('|');
  const isRendered = !toRender.length || (!!rendered && rendered.key === imagesKey);
  /** Pictures that would be a bare file name in the HTML, with their layer names. */
  const missing = useMemo(
    () =>
      picturesWithoutAddress(sources, images).map((m) => ({
        ...m,
        name: parseNameTags(findNode([root], m.nodeId)?.name ?? '').clean || undefined,
      })),
    [sources, images, root],
  );
  const missingText = missing.length ? missingAddressText(sources, missing, 'app', wp) : null;
  const checks = useMemo(() => sendChecks(board, root, layout), [board, root, layout]);

  /** Closes the dialog and opens the first thing to fix on the canvas, in Links mode. */
  const fixOnCanvas = () => {
    const first = items.find((i) => i.fix);
    onClose();
    useStore.getState().set({ linksMode: true });
    if (first) {
      openLinkItem(board.id, first.id, 'canvas');
      revealLinkItem(board.id, first.id);
    }
  };

  // Pictures for the preview (data URLs, so the frame can show them before upload).
  const pictures = useMemo(() => rendered?.dataUrls ?? {}, [rendered]);
  const preview = useInboxPreview({
    root,
    layout,
    title: title ?? '',
    preheader,
    tracking,
    stackRows,
    pictures,
    imageUrl,
  });

  const renderPictures = async () => {
    setError(null);
    setBusy('Rendering pictures…');
    try {
      const warnings: string[] = [];
      const files = await renderEmailImages(root, layout, toRender, 2, {
        warnings,
        onProgress: (d, t) => setBusy(t ? `Rendering pictures ${d} / ${t}…` : 'Rendering…'),
      });
      const dataUrls: Record<string, string> = {};
      for (const f of files) dataUrls[f.nodeId] = await blobToDataUrl(f.blob);
      setRendered({ files, dataUrls, warnings, key: imagesKey });
      return files;
    } catch (e) {
      setError(`Couldn't render the pictures: ${(e as Error).message}`);
      return null;
    } finally {
      setBusy(null);
    }
  };

  const goReview = async () => {
    setStep('review');
    if (!isRendered) await renderPictures();
  };

  /** The final HTML for a set of rendered files, or null (with the reason shown) while a picture has no web address. */
  const finalHtml = (s: PictureSources) => {
    const lacking = picturesWithoutAddress(s, images);
    if (lacking.length) {
      setError(missingAddressText(s, lacking, 'app', wp));
      return null;
    }
    return buildEmailHtml(root, layout, {
      title: htmlTitle,
      preheader,
      tracking,
      stackRows,
      imageUrl: urlFor(s),
    }).html;
  };

  const exportFiles = async () => {
    setError(null);
    setDone(null);
    const files = isRendered ? (toRender.length ? rendered!.files : []) : await renderPictures();
    if (!files) return;
    // email.html only once every picture has a web address: a copy with bare file names is what breaks in the inbox.
    const names = renderedNames(files, board);
    const s = { ...sources, files: names };
    const html = picturesWithoutAddress(s, images).length
      ? null
      : buildEmailHtml(root, layout, {
          title: htmlTitle,
          preheader,
          tracking,
          stackRows,
          imageUrl: urlFor(s),
        }).html;
    setBusy(dest.folder ? 'Saving…' : 'Choose a folder…');
    try {
      const out = [
        ...files.map((f) => ({
          name: names[f.nodeId]?.name ?? f.fileName,
          blob: f.blob,
        })),
        ...(html
          ? [
              {
                name: 'email.html',
                blob: new Blob([html], { type: 'text/html' }),
              },
            ]
          : []),
      ];
      const r = await saveFilesToFolder(out, { folder: dest.folder });
      if (r) {
        setDone({ folder: r.folder, count: out.length, html: !!html });
        if (html) noteSent(`Exported ${out.length} files`, true);
        if (mode === 'base') recordSaved(board.id, Object.fromEntries(files.map((f) => [names[f.nodeId]?.name ?? f.fileName, f.hash])));
      }
    } catch (e) {
      setError(`Export failed: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  const copyTimer = useRef<number | undefined>(undefined);
  /** The HTML went out, so the email is done; one already marked just says `said`. */
  const noteSent = (said: string, quiet = false) => {
    const b = useStore.getState().project.boards.find((x) => x.id === board.id);
    if (b && (!b.finished || !quiet)) noteExport(board.id, said, true);
  };
  const copyHtml = async (html: string | null, said?: string): Promise<boolean> => {
    if (html === null) return false;
    try {
      try {
        await navigator.clipboard.writeText(html);
      } catch {
        // Older Electron / insecure contexts: fall back to a hidden textarea.
        const ta = document.createElement('textarea');
        ta.value = html;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        if (!ok) throw new Error('clipboard unavailable');
      }
      setCopied(true);
      setEverCopied(true);
      if (rentcafe) setPasteSteps(true);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1800);
      noteSent(said ?? 'HTML copied', !said);
      return true;
    } catch (e) {
      setError(`Couldn't copy: ${(e as Error).message}`);
      return false;
    }
  };
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const allHosted = toRender.every((im) => hosted[im.nodeId]);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  /** Renders (if needed), uploads to WordPress, then copies HTML that points at the uploaded pictures. */
  const uploadAndCopy = async () => {
    setError(null);
    setUploadNote(null);
    const files = isRendered ? (toRender.length ? rendered!.files : []) : await renderPictures();
    if (!files) return;
    setBusy('Uploading pictures…');
    try {
      const r = await hostEmailImages(files, setBusy);
      setHosted(r.urls);
      const html = finalHtml({
        ...sources,
        uploaded: r.urls,
        files: renderedNames(files),
      });
      if (!html) return;
      await copyHtml(html);
      setUploadNote(
        `${r.uploaded ? `Uploaded ${r.uploaded} picture${r.uploaded === 1 ? '' : 's'}` : 'No new pictures to upload'}${r.reused ? ` · ${r.reused} already on the site` : ''}. HTML copied.`,
      );
    } catch (e) {
      setError(`Upload failed: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  // ---------- the folder kit: save the folder, paste its link, copy ----------
  const kit = mode === 'base';
  /** Every picture has its own web address: nothing to save or upload, just copy. */
  const ownOnly = images.length > 0 && !toRender.length;
  /** The HTML can be copied now. */
  const canCopy = !busy && isRendered && !missing.length;
  /** Done copies first when the HTML is ready and hasn't been copied, so it never closes empty-handed. */
  const copyAndClose = async () => {
    const said = rentcafe ? 'HTML copied. In RentCafe, open the email’s Source view, select everything and paste' : 'HTML copied. Paste it into your email tool and send yourself a test';
    if (await copyHtml(finalHtml(sources), said)) onClose();
  };
  const renderTried = useRef<string | null>(null);
  useEffect(() => {
    // Render on open (once per set of pictures), so the window knows the names and what's new.
    if (!kit || step !== 'setup' || isRendered || busy || renderTried.current === imagesKey) return;
    renderTried.current = imagesKey;
    void renderPictures();
  }, [kit, step, isRendered, busy, imagesKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const kitFiles = isRendered && rendered && toRender.length ? rendered.files.filter((f) => toRender.some((t) => t.nodeId === f.nodeId)) : [];
  const kitNames = useMemo(() => (kitFiles.length ? renderedNames(kitFiles, board) : {}), [kitFiles, board]); // eslint-disable-line react-hooks/exhaustive-deps
  const savedMap = hosting.saved ?? {};
  /** Pictures whose current version isn't in the folder yet. */
  const unsaved = kitFiles.filter((f) => savedMap[kitNames[f.nodeId]?.name] !== f.hash);
  const everSaved = Object.keys(savedMap).length > 0;
  const folder = sendFolder(board, homeDir);
  const [savedNote, setSavedNote] = useState<{
    folder: string;
    names: string[];
  } | null>(null);

  const savePictures = async () => {
    setError(null);
    const files = kitFiles.length ? kitFiles : await renderPictures();
    if (!files?.length) return;
    const names = renderedNames(files, board);
    const fresh = files.filter((f) => savedMap[names[f.nodeId].name] !== f.hash).map((f) => names[f.nodeId].name);
    const out = files.map((f) => ({
      name: names[f.nodeId].name,
      blob: f.blob,
    }));
    setBusy('Saving pictures…');
    try {
      let where: string | null = null;
      if (isElectron && folder) {
        where = await writeFiles(
          folder,
          out.map((o) => ({ name: o.name, data: o.blob })),
        );
        where = where || folder;
        revealInFolder(where);
      } else {
        where = (await saveFilesToFolder(out, { folder: dest.folder }))?.folder ?? null;
      }
      if (!where) return;
      recordSaved(board.id, Object.fromEntries(files.map((f) => [names[f.nodeId].name, f.hash])), isElectron ? where : undefined);
      setSavedNote({ folder: where, names: fresh });
    } catch (e) {
      setError(`Couldn't save the pictures: ${(e as Error).message}`);
    } finally {
      setBusy(null);
    }
  };

  const [link, setLink] = useState(hosting.baseUrl ?? '');
  useEffect(() => setLink(boardHosting(board).baseUrl ?? ''), [board.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const linkProblem = link.trim() ? pictureUrlProblem(link) : null;
  const [linkCheck, setLinkCheck] = useState<{
    key: string;
    loaded: number;
    problems: { name: string; problem: string }[];
  } | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const linkKey = `${link.trim()}|${kitFiles.map((f) => kitNames[f.nodeId]?.name).join(',')}`;
  const checkLink = async () => {
    const base = link.trim();
    if (!base || linkProblem || !kitFiles.length || !isElectron) return;
    setChecking('Loading the pictures from that folder…');
    try {
      const urls = kitFiles.map((f) => ({
        name: kitNames[f.nodeId].name,
        url: joinUrl(base, kitNames[f.nodeId].name),
      }));
      const r = await checkPictureUrls(
        urls.map((u) => u.url),
        (d, t) => setChecking(`Loading the pictures from that folder ${d} / ${t}…`),
      );
      const problems = urls.filter((u) => r.get(u.url)).map((u) => ({ name: u.name, problem: r.get(u.url)! }));
      setLinkCheck({
        key: linkKey,
        loaded: urls.length - problems.length,
        problems,
      });
    } catch (e) {
      setError(`Couldn't check the pictures: ${(e as Error).message}`);
    } finally {
      setChecking(null);
    }
  };
  // Check by itself once a link is in and the pictures are ready.
  useEffect(() => {
    if (!kit || step !== 'setup' || !link.trim() || linkProblem || !kitFiles.length || !everSaved || checking || linkCheck?.key === linkKey) return;
    const t = window.setTimeout(() => void checkLink(), 500);
    return () => window.clearTimeout(t);
  }, [kit, step, linkKey, linkProblem, everSaved, checking]); // eslint-disable-line react-hooks/exhaustive-deps
  const linkFresh = linkCheck?.key === linkKey ? linkCheck : null;

  const warnings = [...platformWarnings(board, compiled.warnings), ...(rendered?.warnings ?? [])];
  const sizePct = Math.min(100, (compiled.bytes / GMAIL_CLIP_BYTES) * 100);
  const sizeLevel = compiled.bytes > GMAIL_CLIP_BYTES ? 'over' : compiled.bytes > GMAIL_CLIP_BYTES * 0.8 ? 'near' : 'ok';
  const height = layout.get(root.id)?.h ?? 0;

  const sizeMeter = (
    <div className={`em-size em-size-${sizeLevel}`} title="Gmail clips emails over about 102 KB of HTML (pictures don't count).">
      <div className="em-size-row">
        <span>HTML size</span>
        <b>
          {formatKb(compiled.bytes)} <span className="muted">/ 102 KB</span>
        </b>
      </div>
      <div className="em-size-track">
        <div className="em-size-fill" style={{ width: `${sizePct}%` }} />
      </div>
    </div>
  );

  const warningList = warnings.length > 0 && (
    <details className="em-warnings">
      <summary className="em-label">
        <TriangleAlert size={12} /> {warnings.length} note
        {warnings.length === 1 ? '' : 's'} on how it will look
      </summary>
      <ul>
        {warnings.map((w, i) => (
          <li key={i}>{w}</li>
        ))}
      </ul>
    </details>
  );

  if (step === 'setup') {
    const open = checks.filter((c) => c.level === 'fix');
    return (
      <Modal title="Export email" onClose={onClose} width={560}>
        <div className="em-checks">
          {checks.map((c) => (
            <button
              key={c.id}
              className={`send-chip ${c.level}`}
              title={`${c.title}. ${c.detail}`}
              onClick={() => {
                onClose();
                goToCheck(c);
              }}
            >
              {c.level === 'ok' ? <Check size={12} /> : <TriangleAlert size={12} />}
              {c.label}
            </button>
          ))}
        </div>

        {toFix > 0 ? (
          <div className="em-fix">
            <span>
              <b>{fixSummary(items)}</b> {items.find((i) => i.fix)?.name}: {items.find((i) => i.fix)?.status.toLowerCase()}.
            </span>
            <Button onClick={fixOnCanvas}>
              <Link2 size={14} /> Fix on canvas
            </Button>
          </div>
        ) : (
          open.length > 0 && (
            <div className="em-fix">
              <span>
                <b>{open[0].title}.</b> {open[0].detail}
              </span>
              <Button
                onClick={() => {
                  onClose();
                  goToCheck(open[0]);
                }}
              >
                Show me
              </Button>
            </div>
          )
        )}

        <div className="em-field">
          <span className="em-label">Sending through</span>
          <Segmented
            value={platform}
            options={[
              { value: 'other' as const, label: 'Any email tool' },
              {
                value: 'rentcafe' as const,
                label: 'RentCafe',
                title: 'Copy for RentCafe, and RentCafe adds the unsubscribe link and mailing address',
              },
            ]}
            onChange={(v) => {
              setEmailPlatform(board.id, v === 'other' ? null : v);
              // RentCafe hosts the pictures: one folder of files, dragged in.
              if (v === 'rentcafe' && hosting.mode !== 'base') setBoardHosting(board.id, { mode: 'base' });
            }}
          />
          {rentcafe && <p className="hint">{RENTCAFE_NOTE}</p>}
        </div>

        {stackable > 0 && (
          <div className="em-field">
            <span className="em-label">On phones</span>
            <Segmented
              value={stackRows ? 'stack' : 'same'}
              options={[
                { value: 'same' as const, label: 'Same as desktop', title: 'Every row keeps this layout, shrunk to the screen' },
                { value: 'stack' as const, label: 'Stack', title: `The ${plural(stackable, 'row')} set to stack go one under another` },
              ]}
              onChange={(v) => useStore.getState().updateBoard(board.id, { email: { ...board.email, phoneLayout: v === 'stack' ? 'stack' : undefined } })}
            />
            <p className="hint">
              {stackRows
                ? `${plural(stackable, 'row')} stack${stackable === 1 ? 's' : ''} on phones.${rentcafe ? ' RentCafe strips the styles that widen stacked columns, so they may not fill the screen there.' : ''}`
                : 'Phones get the same layout as desktop, each column taking its share of the screen.'}
            </p>
          </div>
        )}

        {kit && (
          <ol className="em-kit">
            {ownOnly ? (
              <li className="em-step done">
                <div className="em-step-head">
                  <span className="em-step-title">Pictures</span>
                </div>
                <div className="hint">Every picture has its own web address, so there’s nothing to save or upload.</div>
              </li>
            ) : (
              <>
                <li className={`em-step${everSaved && !unsaved.length && kitFiles.length ? ' done' : ''}`}>
                  <div className="em-step-head">
                    <span className="em-step-title">Save the pictures</span>
                    {toRender.length > 0 && (
                      <Button primary={!everSaved || unsaved.length > 0} onClick={() => void savePictures()} disabled={!!busy}>
                        <FolderOpen size={14} /> {!everSaved ? `Save ${plural(toRender.length, 'picture')}` : unsaved.length ? `Save ${plural(unsaved.length, 'new picture')}` : 'Save again'}
                      </Button>
                    )}
                  </div>
                  <div className="hint">
                    {!toRender.length
                      ? 'Every picture already has its own web address. Nothing to upload.'
                      : busy && !isRendered
                        ? busy
                        : !everSaved
                          ? `${plural(toRender.length, 'picture')}, named for this send${folder ? `, into ${tidyPath(folder)}` : ''}. Finder opens on the folder.`
                          : unsaved.length
                            ? `${plural(unsaved.length, 'picture')} changed since you saved: ${unsaved
                                .map((f) => kitNames[f.nodeId]?.name)
                                .slice(0, 3)
                                .join(', ')}${unsaved.length > 3 ? ` and ${unsaved.length - 3} more` : ''}. Save, then upload just ${unsaved.length === 1 ? 'that file' : 'those files'}.`
                            : `All ${plural(kitFiles.length || toRender.length, 'picture')} saved${hosting.folder ? ` in ${tidyPath(hosting.folder)}` : ''}.`}
                    {hosting.folder && isElectron && (
                      <>
                        {' '}
                        <button className="link-btn" onClick={() => revealInFolder(hosting.folder!)}>
                          Show in Finder
                        </button>
                      </>
                    )}
                  </div>
                  {savedNote && savedNote.names.length > 0 && everSaved && (
                    <div className="hint">
                      New in the folder: {savedNote.names.slice(0, 4).join(', ')}
                      {savedNote.names.length > 4 ? ` and ${savedNote.names.length - 4} more` : ''}.
                    </div>
                  )}
                </li>
                <li className={`em-step${linkFresh && !linkFresh.problems.length ? ' done' : ''}`}>
                  <div className="em-step-head">
                    <span className="em-step-title">{rentcafe ? 'Upload them to RentCafe, then paste the folder’s link' : 'Upload them, then paste the folder’s link'}</span>
                  </div>
                  <div className="field">
                    <input
                      value={link}
                      placeholder="https://… the folder the pictures are in"
                      aria-label="Pictures folder link"
                      spellCheck={false}
                      onChange={(e) => {
                        setLink(e.target.value);
                        setBoardHosting(board.id, {
                          mode: 'base',
                          baseUrl: e.target.value.trim(),
                        });
                      }}
                    />
                  </div>
                  <div className={`hint${linkProblem || linkFresh?.problems.length ? ' em-error' : ''}`}>
                    {linkProblem
                      ? linkProblem
                      : checking
                        ? checking
                        : !link.trim()
                          ? `Drag the files into ${rentcafe ? 'a RentCafe folder' : 'your media library or host'}, open one picture there and copy its address without the file name.`
                          : !isElectron
                            ? 'Spread checks the pictures from the desktop app.'
                            : linkFresh
                              ? linkFresh.problems.length
                                ? `${plural(linkFresh.problems.length, 'picture')} didn’t load from this folder: ${linkFresh.problems
                                    .slice(0, 3)
                                    .map((p) => p.name)
                                    .join(
                                      ', ',
                                    )}${linkFresh.problems.length > 3 ? ` and ${linkFresh.problems.length - 3} more` : ''}. Upload ${linkFresh.problems.length === 1 ? 'it' : 'them'}, or check the link.`
                                : `All ${plural(linkFresh.loaded, 'picture')} load from that folder.`
                              : 'Spread loads every picture from this folder to make sure.'}
                    {link.trim() && !linkProblem && isElectron && !checking && kitFiles.length > 0 && (
                      <>
                        {' '}
                        <button className="link-btn" onClick={() => void checkLink()}>
                          Check again
                        </button>
                      </>
                    )}
                  </div>
                </li>
              </>
            )}
            <li className={`em-step${everCopied ? ' done' : ''}`}>
              <div className="em-step-head">
                <span className="em-step-title">{rentcafe ? 'Copy for RentCafe' : 'Copy the HTML'}</span>
                <Button primary onClick={() => void copyHtml(finalHtml(sources))} disabled={!!busy || !isRendered || missing.length > 0} title={missingText ?? undefined}>
                  {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Copied' : rentcafe ? 'Copy for RentCafe' : 'Copy HTML'}
                </Button>
              </div>
              {pasteSteps ? (
                <ol className="em-paste">
                  {RENTCAFE_STEPS.map((t) => (
                    <li key={t}>{t}</li>
                  ))}
                </ol>
              ) : (
                <div className={`hint${unsaved.length && !missing.length ? ' em-error' : ''}`}>
                  {missing.length && toRender.length
                    ? 'Ready once the folder link is in.'
                    : unsaved.length
                      ? everSaved
                        ? `Save and upload the ${unsaved.length === 1 ? 'changed picture' : `${unsaved.length} changed pictures`} first, or ${unsaved.length === 1 ? 'it' : 'they'} won’t show.`
                        : 'Save and upload the pictures first, or they won’t show.'
                      : rentcafe
                        ? 'Then paste it into RentCafe’s Source view.'
                        : 'Then paste it into your email tool and send yourself a test.'}
                </div>
              )}
            </li>
          </ol>
        )}

        {images.length > 0 && kit && (
          <div className="em-field">
            <PictureList board={board} root={root} images={images} sources={sources} />
            <button className="link-btn left" onClick={() => setBoardHosting(board.id, { mode: 'wordpress' })}>
              Host the pictures somewhere else
            </button>
          </div>
        )}

        {images.length > 0 && !kit && (
          <div className="em-field">
            <span className="em-label">Pictures ({images.length}, exported at 2×)</span>
            <HostingField board={board} />
            {hostIssue && toRender.length > 0 && <div className="hint em-error">{hostIssue}</div>}
            <PictureList board={board} root={root} images={images} sources={sources} />
          </div>
        )}

        {sizeMeter}
        {warningList}
        {error && <div className="hint em-error">{error}</div>}

        <div className="em-actions">
          <span className="muted">
            {root.w}×{Math.round(height)} · {formatKb(compiled.bytes)}
          </span>
          <EmailPdfButton />
          {kit ? (
            <>
              <Button onClick={goReview} disabled={!!busy}>
                Preview
              </Button>
              {canCopy && !everCopied ? (
                <Button primary onClick={() => void copyAndClose()}>
                  <Copy size={14} /> Copy &amp; close
                </Button>
              ) : (
                <Button onClick={onClose}>{everCopied ? 'Done' : 'Close'}</Button>
              )}
            </>
          ) : (
            <>
              <Button onClick={onClose}>Cancel</Button>
              <Button primary onClick={goReview} disabled={!!busy}>
                Preview &amp; export
              </Button>
            </>
          )}
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="Export email" onClose={onClose} width={1040}>
      <div className="em-review">
        <InboxStage p={preview} status={busy ?? (rendered ? null : 'Pictures not rendered')} />

        <div className="em-side">
          {sizeMeter}
          <div className="em-field">
            <span className="em-label">Pictures</span>
            <div className="hint">
              {!images.length
                ? 'No pictures'
                : !toRender.length
                  ? `${plural(images.length, 'picture')}, each with its own web address`
                  : (mode === 'wordpress'
                      ? allHosted
                        ? `${plural(toRender.length, 'picture')} on ${wp?.site.replace(/^https:\/\//, '') ?? 'WordPress'}`
                        : `${plural(toRender.length, 'picture')} will upload to ${wp?.site.replace(/^https:\/\//, '') ?? 'WordPress'} (unchanged ones are reused)`
                      : mode === 'base'
                        ? `Upload ${plural(toRender.length, 'picture')} to ${hosting.baseUrl?.trim() || 'your folder URL'}, with the exported names`
                        : `${plural(toRender.length, 'picture')}, linked one by one`) + (toRender.length < images.length ? ` · ${images.length - toRender.length} with their own address` : '')}
            </div>
          </div>
          {missingText && isRendered && (mode !== 'wordpress' || !wp) && <div className="hint em-error">{missingText}</div>}
          <InboxChecks p={preview} />
          {warningList}
          {error && <div className="hint em-error">{error}</div>}
          {uploadNote && (
            <div className="em-done">
              <Check size={16} />
              <div className="em-done-text">{uploadNote}</div>
            </div>
          )}
          {done && (
            <div className="em-done">
              <Check size={16} />
              <div className="em-done-text">
                Saved {done.count} file{done.count === 1 ? '' : 's'} to <b>{done.folder}</b>
                {!done.html && '. No email.html yet: it needs a web address for every picture.'}
              </div>
              {isElectron && (
                <Button onClick={() => revealInFolder(done.folder)} title="Show in folder">
                  <FolderOpen size={14} />
                </Button>
              )}
            </div>
          )}
          {dest.folder && <ExportFolderRow folder={dest.folder} onChange={dest.change} disabled={!!busy} />}
          {pasteSteps && (
            <div className="em-steps">
              <b>Paste into RentCafe</b>
              <ol>
                {RENTCAFE_STEPS.map((t) => (
                  <li key={t}>{t}</li>
                ))}
              </ol>
            </div>
          )}
          <div className="em-side-actions">
            {mode === 'wordpress' && toRender.length > 0 && (
              <Button className="block" primary onClick={uploadAndCopy} disabled={!!busy || !wp}>
                {copied && allHosted ? <Check size={14} /> : <Upload size={14} />}{' '}
                {allHosted ? (copied ? 'Copied' : `Upload changes & copy${rentcafe ? ' for RentCafe' : ' HTML'}`) : `Upload & copy${rentcafe ? ' for RentCafe' : ' HTML'}`}
              </Button>
            )}
            {(mode !== 'wordpress' || !toRender.length || allHosted) && (
              <Button
                className="block"
                primary={mode !== 'wordpress' || !toRender.length}
                onClick={() => void copyHtml(finalHtml(sources))}
                disabled={!!busy || !isRendered || missing.length > 0}
                title={missingText ?? (rentcafe ? 'Copies the final HTML for RentCafe’s Source view' : undefined)}
              >
                {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Copied' : rentcafe ? 'Copy for RentCafe' : 'Copy HTML'}
              </Button>
            )}
            <Button className="block" onClick={exportFiles} disabled={!!busy}>
              <Download size={14} /> {missing.length && mode !== 'wordpress' ? 'Export pictures' : 'Export pictures + HTML'}
            </Button>
            <Button className="block" onClick={() => setStep('setup')} disabled={!!busy}>
              <ArrowLeft size={14} /> Back
            </Button>
          </div>
          <div className="hint">
            {rentcafe
              ? RENTCAFE_NOTE
              : mode === 'wordpress' || !toRender.length
                ? 'Paste the HTML into your email tool and send yourself a test. Check it on a phone, and once with images off.'
                : 'Upload the exported pictures with the same names, then copy the HTML. Send yourself a test and check it on a phone with images off.'}
          </div>
        </div>
      </div>
    </Modal>
  );
}
