import { create as createQrCode } from "cuer/QrCode";
import { normalizeShare, parseShare } from "@/lib/slip39";

// How a Shamir share is written out for the ways it can be handed out: as
// text (a file, the clipboard, a message, an email), a printed page or a QR
// code. QR codes hold only the share's words. Text holds a few lines about the
// backup and the words on a line of their own, which is how shares are found
// again when text is pasted or a file is opened.

/** Where a share sits in its backup, and the names given to the wallet and its group. */
export type ShareLabel = {
  /** The wallet's name, if it has one. */
  name: string;
  groupIndex: number;
  groupCount: number;
  groupName: string;
  groupThreshold: number;
  memberIndex: number;
  memberCount: number;
  memberThreshold: number;
};

/** "Share 2 of 3", or "Group 1 (Family) · share 2 of 3". */
export function shareTitle(label: ShareLabel): string {
  const share = `share ${label.memberIndex + 1} of ${label.memberCount}`;
  if (label.groupCount === 1) return share[0]!.toUpperCase() + share.slice(1);
  const group = `Group ${label.groupIndex + 1}${label.groupName ? ` (${label.groupName})` : ""}`;
  return `${group} · ${share}`;
}

/** What it takes to restore the wallet, in a sentence. */
export function shareNeeds(label: ShareLabel): string {
  if (label.groupCount === 1) {
    return label.memberCount === 1
      ? "This share alone restores the wallet."
      : `Any ${label.memberThreshold} of the ${label.memberCount} shares restore the wallet.`;
  }
  const groups =
    label.groupThreshold === label.groupCount
      ? `all ${label.groupCount} groups`
      : `${label.groupThreshold} of the ${label.groupCount} groups`;
  const members =
    label.memberCount === 1 ? "this share alone completes its group" : `this group needs ${label.memberThreshold} of its ${label.memberCount} shares`;
  return `Restoring the wallet takes ${groups}; ${members}.`;
}

/** The share as text: a heading, the words on their own line, and how to restore. */
export function shareText(words: string, label: ShareLabel): string {
  return [
    `ETHnym Shamir backup (SLIP-39)${label.name ? `: ${label.name}` : ""}`,
    `${shareTitle(label)}. ${shareNeeds(label)}`,
    "",
    words,
    "",
    "Keep this share secret, and apart from the others. Restore with ETHnym (Import, then Shamir shares), a Trezor, or any SLIP-39 tool.",
  ].join("\n");
}

/** A file name for the share, such as "savings-group-1-share-2.txt". */
export function shareFileName(label: ShareLabel): string {
  const base = label.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "shamir";
  const group = label.groupCount > 1 ? `-group-${label.groupIndex + 1}` : "";
  return `${base}${group}-share-${label.memberIndex + 1}.txt`;
}

/** A share's QR code as SVG markup: black squares on white, with a quiet zone. */
export function shareQrSvg(words: string): string {
  const { grid, edgeLength } = createQrCode(words, { errorCorrection: "medium" });
  const border = 4;
  const size = edgeLength + border * 2;
  const cells = grid.flatMap((row, y) =>
    row.flatMap((on, x) => (on ? [`M${x + border} ${y + border}h1v1h-1z`] : [])),
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${cells.join("")}" fill="#000"/></svg>`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** A printable page for one share: its place in the backup, numbered words and a QR code. */
export function sharePrintHtml(words: string, label: ShareLabel): string {
  const list = words
    .split(" ")
    .map((word, i) => `<li><span>${i + 1}.</span> ${escapeHtml(word)}</li>`)
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(shareTitle(label))}</title>
<style>
  @page { margin: 16mm; }
  body { font: 12pt/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; color: #000; }
  h1 { font-size: 14pt; margin: 0 0 4pt; }
  p { margin: 0 0 8pt; }
  ol { list-style: none; padding: 0; display: grid; grid-template-columns: repeat(4, 1fr); gap: 6pt 12pt; margin: 12pt 0; }
  li span { color: #666; display: inline-block; min-width: 2.2em; }
  .qr { width: 45mm; height: 45mm; margin-top: 8pt; }
  .small { font-size: 9pt; color: #333; }
</style></head>
<body>
  <h1>ETHnym Shamir backup (SLIP-39)${label.name ? `: ${escapeHtml(label.name)}` : ""}</h1>
  <p><strong>${escapeHtml(shareTitle(label))}</strong>. ${escapeHtml(shareNeeds(label))}</p>
  <ol>${list}</ol>
  <div class="qr">${shareQrSvg(words)}</div>
  <p class="small">Keep this share secret, and apart from the others. Restore with ETHnym (Import, then Shamir shares), a Trezor, or any SLIP-39 tool.</p>
</body></html>`;
}

/**
 * Finds shares in text, such as a pasted share, a share file or several
 * shares at once: each line is tried as a share, then the whole text. Returns
 * the shares' words in full, and why lines that look like shares aren't.
 */
export function extractShares(text: string): { shares: string[]; errors: string[] } {
  const shares: string[] = [];
  const errors: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const words = line.trim().split(/\s+/).filter(Boolean);
    // A line of 20 or more bare words is meant as a share; anything else is the text around it.
    if (words.length < 20 || !words.every((word) => /^[a-z]+$/i.test(word))) continue;
    try {
      shares.push(normalizeShare(line));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (shares.length === 0 && errors.length === 0 && text.trim()) {
    // A share typed across several lines.
    try {
      shares.push(normalizeShare(text));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { shares, errors };
}

/** A short label for a share someone has added: "Share 2" or "Group 1 · share 2". */
export function addedShareLabel(words: string): string {
  const share = parseShare(words);
  const member = `share ${share.memberIndex + 1}`;
  return share.groupCount > 1 ? `Group ${share.groupIndex + 1} · ${member}` : `S${member.slice(1)}`;
}
