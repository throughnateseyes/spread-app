import type { Doc, FrameNode, ImageNode, SceneNode } from '../types';
import { linkIssue, nodeLink, setNodeLink } from '../links';
import { isCard, linkClashes, linkCounts, linkItems } from './linkmap';
import { computeLayout } from '../layout';
import { makeEmailBoard, makeFrame, walk } from '../tree';
import { buildEmailHtml, collectEmailImages, GMAIL_CLIP_BYTES, joinUrl, type TwoAcrossText } from './html';
import { EMAIL_SECTIONS, EMAIL_TEMPLATES, emailText, footerSection, makeEmailRoot, photoPicker, twoUpSection } from './templates';
import { renderEmailImages, withHash } from './images';
import { missingAddressText, pictureSources, pictureSrc, picturesToRender, picturesWithoutAddress, platformWarnings, renderedNames } from './hosting';
import { sendChecks } from './checklist';

// Dev self-test for the email engine. From devtools:
//   (await import('/src/email/selftest.ts')).emailSelfTest()
// or, once anything imports this module, window.__emailSelfTest().
// Builds every template with empty photo placeholders, lays it out, compiles it, and reports
// size and warnings. Pass { html: true } to get the HTML back (e.g. to paste into a preview).

export interface EmailSelfTestResult {
  template: string;
  bytes: number;
  kb: string;
  underGmailLimit: boolean;
  images: number;
  warnings: string[];
  /** Structural problems found by the test itself (empty means pass). */
  failures: string[];
  html?: string;
}

function check(html: string, root: FrameNode): string[] {
  const f: string[] = [];
  if (!html.startsWith('<!DOCTYPE html>')) f.push('missing doctype');
  if (!/<meta name="viewport"/.test(html)) f.push('missing viewport meta');
  if (!/<!--\[if mso\]>/.test(html)) f.push('missing MSO wrapper');
  if (/display:\s*(flex|grid)/i.test(html)) f.push('uses flexbox/grid');
  if (/<script/i.test(html)) f.push('contains a script');
  const opens = (html.match(/<table\b/g) ?? []).length;
  const closes = (html.match(/<\/table>/g) ?? []).length;
  if (opens !== closes) f.push(`unbalanced tables (${opens} open, ${closes} close)`);
  const tdO = (html.match(/<td\b/g) ?? []).length;
  const tdC = (html.match(/<\/td>/g) ?? []).length;
  if (tdO !== tdC) f.push(`unbalanced cells (${tdO} open, ${tdC} close)`);
  if (/<img(?![^>]*\balt=)[^>]*>/i.test(html)) f.push('an <img> has no alt attribute');
  if (!/Unsubscribe/.test(html)) f.push('no unsubscribe text');
  if (root.w !== 600) f.push(`root is ${root.w}px wide`);
  // Sending tools that strip the <head> or percentage width attributes still get a working layout.
  const bareFull = (html.match(/<table\b[^>]*>/g) ?? []).filter((t) => /\swidth="100%"/.test(t) && !/style="(?:[^"]*;)?\s*width:100%/.test(t));
  if (bareFull.length) f.push(`${bareFull.length} full-width table(s) without an inline width:100%`);
  const pinned = (html.match(/<table\b[^>]*style="[^"]*>/g) ?? []).filter((t) => /style="(?:[^"]*;)?\s*width:(\d{3,})px/.test(t));
  if (pinned.length) f.push(`${pinned.length} table(s) pinned to a px width of 100 or more, which holds the email wide on phones`);
  return f;
}

/**
 * Phone layout and hugging text: a two-across card grid whose cards hold a two-line address that
 * hugs its words, a hugging address block, a hugging line beside a box, a full-width photo, and
 * rows set by property and by the older name tags.
 */
function phoneLayoutCase(): { root: FrameNode; failures: (html: string, twoAcross: TwoAcrossText[]) => string[]; sameCheck: (twoAcross: TwoAcrossText[]) => string[] } {
  const grid = twoUpSection(photoPicker([]), [
    { title: 'A', meta: ['1 bed'] },
    { title: 'B', meta: ['2 bed'] },
  ]);
  const cards = grid.children as FrameNode[];
  for (const card of cards) {
    card.children.splice(1, 0, emailText('1050 Post St\nSan Francisco', 'h4', { hug: true, name: 'Address' }));
    const block = makeFrame(0, 0, 100, 40, { name: 'Address block', layout: 'column', sizingH: 'hug', sizingV: 'hug', fill: null, gap: 4, padding: { t: 0, r: 0, b: 0, l: 0 } });
    block.children = [emailText('1050 Post St', 'body', { hug: true }), emailText('Unit 4', 'meta', { hug: true })];
    card.children.push(block);
  }
  (cards[0].children[0] as ImageNode).phoneFullWidth = true;
  grid.phoneStack = 'stack';
  // The default: a card grid keeps its desktop layout on phones.
  const autoGrid = twoUpSection(photoPicker([]), [{ title: 'G' }, { title: 'H' }]);
  autoGrid.name = 'Section / Auto grid';
  const sameCheck = (twoAcross: TwoAcrossText[]) => {
    const rows = new Set(twoAcross.map((t) => t.rowId));
    return rows.has(grid.id) ? [] : ['with the email on "Same as desktop", a row set to stack still stacked'];
  };
  const box = makeFrame(0, 0, 200, 40, { name: 'Box', layout: 'column', sizingH: 'fixed', fill: { kind: 'solid', color: '#EEEEEE' } });
  const line = makeFrame(0, 0, 536, 40, { name: 'Pin row', layout: 'row', sizingH: 'fill', sizingV: 'hug', fill: null, gap: 12, padding: { t: 20, r: 32, b: 0, l: 32 } });
  line.children = [emailText('1050 Post St', 'body', { hug: true, name: 'Pin address' }), box];
  line.phoneStack = 'stack';
  // Same grid kept side by side: by property (which beats a [stack] tag), and by the older tag.
  const sideProp = twoUpSection(photoPicker([]), [{ title: 'C' }, { title: 'D' }]);
  sideProp.name = 'Section / Side by prop [stack]';
  sideProp.phoneStack = 'side-by-side';
  const sideTag = twoUpSection(photoPicker([]), [{ title: 'E' }, { title: 'F' }]);
  sideTag.name = 'Section / Side by tag [nostack]';
  const root = makeEmailRoot([grid, line, sideProp, sideTag, autoGrid, footerSection()], 'Email / Phone layout');
  const failures = (html: string, twoAcross: TwoAcrossText[]) => {
    const f: string[] = [];
    if (/width="\d+"[^>]*>\s*<tr><td[^>]*>1050 Post St<br>/.test(html)) f.push('two-line hugging address is pinned to a px column');
    if (!/<table role="presentation" cellpadding="0" cellspacing="0" border="0">\s*<tr><td[^>]*>1050 Post St<\/td>/.test(html)) f.push('hugging address block is not a shrink-to-fit table');
    if (!/class="es-col"[^>]*white-space:nowrap[^>]*>1050 Post St</.test(html)) f.push('hugging text in a stacking row can wrap on desktop');
    if (!/class="es-img es-bleed"/.test(html)) f.push('full-width photo has no es-bleed class');
    if (!/\.es-edge\{padding-left:0!important;padding-right:0!important\}/.test(html)) f.push('no es-edge rule in the mobile CSS');
    if (!/class="[^"]*es-pl32 es-pr32/.test(html)) f.push('cells beside the full-width photo do not get their padding back');
    const rows = new Set(twoAcross.map((t) => t.rowId));
    if (!rows.has(sideProp.id)) f.push('phoneStack side-by-side (over a [stack] tag) did not keep the row across');
    if (!rows.has(sideTag.id)) f.push('[nostack] tag no longer keeps the row across');
    if (rows.has(grid.id)) f.push('card grid set to stack did not stack');
    if (!rows.has(autoGrid.id)) f.push('a card grid with no phone setting stacked (it should keep its desktop layout)');
    if (!/<div class="es-col" style="display:inline-block;vertical-align:top;width:100%;max-width:\d+px">/.test(html)) f.push('stacking card grid is not built from inline-block columns (it would not stack without the CSS)');
    return f;
  };
  return { root, failures, sameCheck };
}

export function emailSelfTest(opts: { html?: boolean } = {}): EmailSelfTestResult[] {
  const cases: { id: string; root: FrameNode; extra?: (html: string, twoAcross: TwoAcrossText[]) => string[] }[] = EMAIL_TEMPLATES.map((t) => ({ id: t.id, root: t.build([]) }));
  // Every section in one email, so the button / unit grid / details paths are exercised too.
  cases.push({ id: 'all-sections', root: makeEmailRoot(EMAIL_SECTIONS.map((s) => s.build([])), 'Email / All sections') });
  const phone = phoneLayoutCase();
  cases.push({ id: 'phone-layout', root: phone.root, extra: phone.failures });
  const results = cases.map(({ id, root, extra }) => {
    const layout = computeLayout([root]);
    const optsFor = (stackRows: boolean) => ({
      title: id,
      preheader: 'Self-test preview text',
      imageUrl: (_nodeId: string, file: string) => joinUrl('https://cdn.example.com/eblasts/selftest/', file),
      stackRows,
    });
    // The phone case runs with the email set to stack (EmailMeta.phoneLayout), and once more as the default.
    const r = buildEmailHtml(root, layout, optsFor(id === 'phone-layout'));
    if (id === 'phone-layout') {
      const same = buildEmailHtml(root, layout, optsFor(false));
      const more = [...phone.sameCheck(same.twoAcross), ...check(same.html, root)];
      const base = extra;
      extra = (html, two) => [...(base?.(html, two) ?? []), ...more];
    }
    return {
      template: id,
      bytes: r.bytes,
      kb: (r.bytes / 1024).toFixed(1) + ' KB',
      underGmailLimit: r.bytes <= GMAIL_CLIP_BYTES,
      images: r.images.length,
      warnings: r.warnings,
      failures: [...check(r.html, root), ...(extra?.(r.html, r.twoAcross) ?? [])],
      ...(opts.html ? { html: r.html } : {}),
    };
  });
  if (typeof console !== 'undefined' && console.table) {
    console.table(results.map(({ template, kb, images, warnings, failures }) => ({ template, kb, images, warnings: warnings.length, failures: failures.join('; ') || 'ok' })));
  }
  return results;
}

// ---------- picture addresses ----------
// From devtools: await (await import('/src/email/selftest.ts')).emailHostingSelfTest()
// Checks the one resolver every export path uses: hosting defaults, the "no web address" block,
// content-hashed file names, pictures' own addresses and the RentCafe platform.

export interface HostingCheck {
  check: string;
  ok: boolean;
  detail?: string;
}

export async function emailHostingSelfTest(): Promise<HostingCheck[]> {
  const out: HostingCheck[] = [];
  const expect = (check: string, ok: boolean, detail?: unknown) => out.push({ check, ok, ...(ok ? {} : { detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }) });
  const root = makeEmailRoot(EMAIL_SECTIONS.map((sec) => sec.build([])), 'Email / Hosting test');
  const board = (email: Doc['email']): Doc => ({ ...makeEmailBoard('Hosting test'), nodes: [root], email });
  const layout = computeLayout([root]);
  const images = collectEmailImages(root, layout);
  expect('the test email has pictures', images.length >= 2, images.length);
  const [first, second] = images;
  const FOLDER = 'https://cdn.example.com/eblasts/test/';

  expect('withHash puts the hash before the extension', withHash('07-unit-6-photo.jpg', '3f9a1c') === '07-unit-6-photo-3f9a1c.jpg', withHash('07-unit-6-photo.jpg', '3f9a1c'));

  // Defaults: never WordPress without a connected site.
  let legacy: string | null = null;
  try {
    legacy = localStorage.getItem('spread.email.hosting');
  } catch {
    // no storage
  }
  if (!legacy) expect('no saved hosting and no WordPress: one folder address', pictureSources(board(undefined), {}, null).hosting.mode === 'base', pictureSources(board(undefined), {}, null).hosting);

  // No folder yet: every picture is blocked, and the message says what to do.
  const noFolder = pictureSources(board({ hosting: { mode: 'base', baseUrl: '' } }), {}, null);
  const lacking = picturesWithoutAddress(noFolder, images);
  expect('no folder: every picture lacks a web address', lacking.length === images.length, lacking.length);
  expect('no folder: the message asks for the folder address', /folder/i.test(missingAddressText(noFolder, lacking, 'app', null)), missingAddressText(noFolder, lacking, 'app', null));
  expect('no folder: src is the bare file name (draft only)', pictureSrc(noFolder, first.nodeId, first.fileName) === first.fileName, pictureSrc(noFolder, first.nodeId, first.fileName));

  // A folder, but not rendered yet: still blocked (the exported name needs the hash).
  const folder = board({ hosting: { mode: 'base', baseUrl: FOLDER } });
  expect('folder, not rendered: still blocked', picturesWithoutAddress(pictureSources(folder, {}, null), images).length === images.length);

  // Rendered: hashed names, full addresses, nothing blocked.
  const files = await renderEmailImages(root, layout, images, 1);
  const named = pictureSources(folder, { files: renderedNames(files) }, null);
  expect('every picture rendered', files.length === images.length, `${files.length} of ${images.length}`);
  expect('exported names carry a 12-character hash', files.every((f) => /-[0-9a-f]{12}\.(jpg|png)$/.test(f.fileName) && f.fileName === withHash(f.baseName, f.hash)), files.map((f) => f.fileName));
  expect('folder + rendered: nothing blocked', picturesWithoutAddress(named, images).length === 0, picturesWithoutAddress(named, images));
  expect('folder + rendered: src is folder + hashed name', pictureSrc(named, first.nodeId, first.fileName) === joinUrl(FOLDER, files[0].fileName), pictureSrc(named, first.nodeId, first.fileName));
  const html = buildEmailHtml(root, layout, { title: 't', imageUrl: (id, f) => pictureSrc(named, id, f) }).html;
  const srcs = [...html.matchAll(/<img src="([^"]+)"/g)].map((m) => m[1]);
  expect('every <img> in the HTML has a full address', srcs.length === images.length && srcs.every((u) => u.startsWith(FOLDER)), srcs);

  // Same picture, same name; changed picture, new name.
  const again = await renderEmailImages(root, layout, images, 1);
  expect('unchanged pictures keep their names', again.every((f, i) => f.fileName === files[i].fileName), again.map((f) => f.fileName));
  const changed = structuredClone(root);
  let photo: ImageNode | null = null;
  walk([changed], (n) => {
    if (!photo && n.type === 'image' && n.id === first.nodeId) photo = n;
  });
  if (photo) (photo as ImageNode).opacity = 0.5;
  const changedLayout = computeLayout([changed]);
  const [redone] = await renderEmailImages(changed, changedLayout, collectEmailImages(changed, changedLayout).slice(0, 1), 1);
  expect('a changed picture gets a new name', !!redone && redone.baseName === files[0].baseName && redone.fileName !== files[0].fileName, [redone?.fileName, files[0].fileName]);

  // A picture's own web address wins over every mode and isn't rendered.
  const OWN = 'https://photos.example.com/duboce-unit-6.jpg';
  for (const mode of ['wordpress', 'base', 'each'] as const) {
    const s = pictureSources(board({ hosting: { mode, baseUrl: FOLDER }, imageUrls: { [first.nodeId]: OWN } }), {}, null);
    expect(`own address wins in ${mode}`, pictureSrc(s, first.nodeId, first.fileName) === OWN, pictureSrc(s, first.nodeId, first.fileName));
    expect(`own address isn't rendered in ${mode}`, !picturesToRender(s, images).some((im) => im.nodeId === first.nodeId) && picturesToRender(s, images).some((im) => im.nodeId === second.nodeId));
  }
  const wpOnly = pictureSources(board({ hosting: { mode: 'wordpress' }, imageUrls: { [first.nodeId]: OWN } }), {}, null);
  expect('WordPress, not uploaded: only pictures without their own address are blocked', picturesWithoutAddress(wpOnly, images).length === images.length - 1);
  const share = pictureSources(board({ hosting: { mode: 'base', baseUrl: FOLDER }, imageUrls: { [first.nodeId]: 'https://www.dropbox.com/s/abc/photo.jpg' } }), { files: renderedNames(files) }, null);
  expect('a share link is not a web address', picturesWithoutAddress(share, images).some((m) => m.nodeId === first.nodeId));

  // RentCafe adds the unsubscribe link and the mailing address.
  const rc = sendChecks(board({ platform: 'rentcafe' }), root, layout);
  expect('RentCafe: unsubscribe and address pass', rc.filter((c) => c.id === 'unsubscribe' || c.id === 'address').every((c) => c.level === 'ok'), rc);
  const bare = makeEmailRoot([EMAIL_SECTIONS[0].build([])]);
  const plain = buildEmailHtml(bare, computeLayout([bare]), { title: 't', imageUrl: (_id, f) => f });
  const warned = plain.warnings.some((w) => /^No unsubscribe link found/.test(w));
  expect('RentCafe: no missing-unsubscribe warning', !warned || platformWarnings(board({ platform: 'rentcafe' }), plain.warnings).length === plain.warnings.length - 1);

  if (typeof console !== 'undefined' && console.table) console.table(out.map(({ check, ok, detail }) => ({ check, ok: ok ? 'ok' : 'FAIL', detail: detail ?? '' })));
  return out;
}

// Links that cross: a part of a card going somewhere other than the card, two listings going to the same
// page, and a card only partly clickable. From devtools: (await import('/src/email/selftest.ts')).emailLinkSelfTest()

export function emailLinkSelfTest(): HostingCheck[] {
  const out: HostingCheck[] = [];
  const expect = (check: string, ok: boolean, detail?: unknown) => out.push({ check, ok, ...(ok ? {} : { detail: typeof detail === 'string' ? detail : JSON.stringify(detail) }) });
  const fresh = () => {
    const root = makeEmailRoot([twoUpSection(photoPicker([]), [{ title: 'Unit 1', meta: ['1 bed'], href: 'https://example.com/1' }, { title: 'Unit 2', meta: ['2 bed'], href: 'https://example.com/2' }]), footerSection()], 'Email / Link test');
    const grid = root.children[0] as FrameNode;
    const [left, right] = grid.children as FrameNode[];
    const cta = (card: FrameNode) => {
      let hit: SceneNode | null = null;
      walk([card], (n) => void (nodeLink(n) !== undefined && n.type === 'text' && (hit = n)));
      return hit as unknown as SceneNode;
    };
    return { root, left, right, ctaL: cta(left), ctaR: cta(right) };
  };
  const kinds = (root: FrameNode, ok?: string[]) => linkClashes(root, ok).map((c) => c.kind).sort();

  let t = fresh();
  expect('each listing is a card', isCard(t.left) && isCard(t.right) && !isCard(t.root.children[0]), { left: isCard(t.left), row: isCard(t.root.children[0]) });
  expect('only the CTAs linked: both cards are partly clickable', JSON.stringify(kinds(t.root)) === '["partial","partial"]', kinds(t.root));

  t = fresh();
  setNodeLink(t.ctaR, 'https://example.com/1/');
  expect('two listings to the same page: one "same"', kinds(t.root).filter((k) => k === 'same').length === 1, linkClashes(t.root));
  const same = linkClashes(t.root).find((c) => c.kind === 'same')!;
  expect('"same" is on the later card and names the first', same?.id === t.ctaR.id && same.other === t.ctaL.id, same);
  expect('"It’s on purpose" clears it', !kinds(t.root, [t.ctaR.id]).includes('same'), kinds(t.root, [t.ctaR.id]));

  t = fresh();
  setNodeLink(t.left, 'https://example.com/listing-1');
  const inside = linkClashes(t.root).filter((c) => c.kind === 'inside');
  expect('card links one place, its CTA another: "inside"', inside.length === 1 && inside[0].id === t.ctaL.id && inside[0].other === t.left.id, inside);
  setNodeLink(t.ctaL, null);
  expect('the CTA uses the card’s link: no clash on that card', !linkClashes(t.root).some((c) => c.id === t.ctaL.id || c.other === t.left.id), linkClashes(t.root));
  setNodeLink(t.ctaL, 'https://example.com/listing-1');
  expect('the same link on card and CTA is fine', !linkClashes(t.root).some((c) => c.kind === 'inside'), linkClashes(t.root));
  setNodeLink(t.ctaL, '');
  expect('an empty link inside a card is a link issue, not a clash', !linkClashes(t.root).some((c) => c.kind === 'inside'), linkClashes(t.root));

  // The send checklist: a crossing link keeps the email from reading as ready.
  t = fresh();
  setNodeLink(t.left, 'https://example.com/listing-1');
  // The footer's placeholders filled in, so only the crossing link is left.
  walk([t.root], (n) => {
    const l = nodeLink(n);
    if (l !== undefined && linkIssue(l)) setNodeLink(n, `https://example.com/${n.id}`);
  });
  const board = (email: Doc['email']): Doc => ({ ...makeEmailBoard('Link test'), nodes: [t.root], email });
  const layout = computeLayout([t.root]);
  const links = (email: Doc['email']) => sendChecks(board(email), t.root, layout).find((c) => c.id === 'links')!;
  expect('send check: a crossing link is a fix', links(undefined).level === 'fix' && /cross/i.test(links(undefined).title), links(undefined));
  expect('send check: kept on purpose passes', links({ linkClashOk: [t.ctaL.id] }).level === 'ok', links({ linkClashOk: [t.ctaL.id] }));

  // The Links list carries it, and counts the partly clickable card as a hint.
  const items = linkItems(board(undefined), t.root, layout, { mode: 'base', baseUrl: 'https://cdn.example.com/x/' }, undefined);
  const ctaItem = items.find((i) => i.id === t.ctaL.id);
  expect('Links list: the CTA entry needs fixing', !!ctaItem?.fix && ctaItem.clash?.kind === 'inside', ctaItem);
  expect('Links list: the other card is a hint', items.some((i) => i.clash?.kind === 'partial' && !i.fix) && linkCounts(items).suggested >= 1, items.map((i) => [i.name, i.clash?.kind, i.fix]));

  if (typeof console !== 'undefined' && console.table) console.table(out.map(({ check, ok, detail }) => ({ check, ok: ok ? 'ok' : 'FAIL', detail: detail ?? '' })));
  return out;
}

if (typeof window !== 'undefined') {
  const w = window as unknown as { __emailSelfTest?: typeof emailSelfTest; __emailHostingSelfTest?: typeof emailHostingSelfTest };
  w.__emailSelfTest = emailSelfTest;
  w.__emailHostingSelfTest = emailHostingSelfTest;
}
