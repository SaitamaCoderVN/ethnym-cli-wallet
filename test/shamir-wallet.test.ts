/**
 * Tests for Shamir wallets (src/lib/shamir-wallet.ts) and how shares are
 * written out and read back (src/lib/shamir-share-text.ts).
 */
import { describe, test, expect } from "bun:test";
import { HDKey, hdKeyToAccount } from "viem/accounts";
import { createShamirBackup, openShamirWallet, shamirWalletAccount } from "@/lib/shamir-wallet";
import { combineShares, parseShare, shareProgress } from "@/lib/slip39";
import { forgetSessionSecrets } from "@/lib/session-secrets";
import { checkWalletAccess, revealWalletSecret, unlockWallet } from "@/lib/ethnym-wallet";
import { accountPath, walletLabel } from "@/lib/wallet-meta";
import {
  addedShareLabel,
  extractShares,
  shareFileName,
  sharePrintHtml,
  shareQrSvg,
  shareText,
  shareTitle,
  type ShareLabel,
} from "@/lib/shamir-share-text";

const TWO_OF_THREE = { groupThreshold: 1, groups: [{ threshold: 2, count: 3 }] };

describe("Shamir wallets", () => {
  test("a new backup's shares open the wallet at the address it showed", async () => {
    const backup = await createShamirBackup(128, TWO_OF_THREE);
    const [shares] = backup.groups as [string[]];
    expect(shares).toHaveLength(3);

    const wallet = await openShamirWallet([shares[2]!, shares[0]!], "", "Savings");
    expect(wallet.address).toBe(backup.address);
    expect(wallet.meta).toMatchObject({ type: "shamir-shares", path: accountPath(0), hasPassphrase: false });
    expect(walletLabel(wallet)).toBe("Savings");
    // The record holds no secret: it lives in memory for the session.
    expect(JSON.stringify(wallet)).not.toMatch(/[0-9a-f]{64}/);

    expect<unknown>((await unlockWallet(wallet, "")).address).toBe(backup.address);
    forgetSessionSecrets(wallet.id);
  });

  test("the address is the master secret's, as the BIP-32 seed on the usual path", async () => {
    const backup = await createShamirBackup(256, { groupThreshold: 1, groups: [{ threshold: 1, count: 1 }] });
    const [[share]] = backup.groups as [[string]];
    expect(share.split(" ")).toHaveLength(33);
    const masterSecret = await combineShares([share]);
    expect<unknown>(hdKeyToAccount(HDKey.fromMasterSeed(masterSecret)).address).toBe(backup.address);
  });

  test("a passphrase opens a hidden wallet", async () => {
    const backup = await createShamirBackup(128, TWO_OF_THREE);
    const [shares] = backup.groups as [string[]];
    const hidden = await openShamirWallet(shares.slice(0, 2), "secret", "Savings");
    expect(hidden.address).not.toBe(backup.address);
    expect(walletLabel(hidden)).toBe("Savings · Hidden");
    forgetSessionSecrets(hidden.id);
  });

  test("moves between accounts while open, and stops working once closed", async () => {
    const backup = await createShamirBackup(128, TWO_OF_THREE);
    const [shares] = backup.groups as [string[]];
    const wallet = await openShamirWallet(shares.slice(1), "", "Savings");
    const masterSecret = await combineShares(shares.slice(1));

    const second = shamirWalletAccount(wallet, 1);
    expect(second.id).toBe(wallet.id);
    expect(second.address).toBe(hdKeyToAccount(HDKey.fromMasterSeed(masterSecret), { addressIndex: 1 }).address);
    expect(walletLabel(second)).toBe("Savings · Account 2");
    expect<unknown>((await unlockWallet(second, "")).address).toBe(second.address);
    expect(shamirWalletAccount(second, 0).address).toBe(backup.address);

    forgetSessionSecrets(wallet.id);
    await expect(unlockWallet(second, "")).rejects.toThrow(/closed/);
    expect(() => shamirWalletAccount(wallet, 2)).toThrow(/closed/);
  });

  test("there's no secret to reveal and nothing to delete: the shares are the backup", async () => {
    const backup = await createShamirBackup(128, TWO_OF_THREE);
    const wallet = await openShamirWallet((backup.groups[0] as string[]).slice(0, 2), "", "Savings");
    await expect(revealWalletSecret(wallet, "")).rejects.toThrow(/its shares/);
    await expect(checkWalletAccess(wallet, "")).rejects.toThrow(/nothing to delete/);
    forgetSessionSecrets(wallet.id);
  });

  test("every backup is new", async () => {
    const a = await createShamirBackup(128, TWO_OF_THREE);
    const b = await createShamirBackup(128, TWO_OF_THREE);
    expect(a.address).not.toBe(b.address);
  });
});

describe("share text", () => {
  const label = (change: Partial<ShareLabel> = {}): ShareLabel => ({
    name: "Family savings",
    groupIndex: 0,
    groupCount: 1,
    groupName: "",
    groupThreshold: 1,
    memberIndex: 1,
    memberCount: 3,
    memberThreshold: 2,
    ...change,
  });

  test("titles and file names say where the share sits", () => {
    expect(shareTitle(label())).toBe("Share 2 of 3");
    expect(shareTitle(label({ groupCount: 3, groupIndex: 2, groupName: "Friends" }))).toBe(
      "Group 3 (Friends) · share 2 of 3",
    );
    expect(shareFileName(label())).toBe("family-savings-share-2.txt");
    expect(shareFileName(label({ name: "", groupCount: 2, groupIndex: 1 }))).toBe("shamir-group-2-share-2.txt");
  });

  test("text, files and pasted messages give the share back", async () => {
    const backup = await createShamirBackup(128, TWO_OF_THREE);
    const [shares] = backup.groups as [string[]];
    const text = shareText(shares[0]!, label());
    expect(text).toContain("Any 2 of the 3 shares restore the wallet.");
    expect<unknown>(extractShares(text)).toEqual({ shares: [shares[0]], errors: [] });

    // Several shares pasted at once, around other text.
    const pasted = `${shareText(shares[0]!, label())}\n\n---\n${shareText(shares[1]!, label({ memberIndex: 1 }))}`;
    expect<unknown>(extractShares(pasted).shares).toEqual([shares[0], shares[1]]);

    // A share typed across several lines, in capitals.
    const typed = shares[2]!.toUpperCase().split(" ");
    expect<unknown>(extractShares(`${typed.slice(0, 10).join(" ")}\n${typed.slice(10).join(" ")}`).shares).toEqual([shares[2]]);
  });

  test("says why a line that looks like a share isn't one", async () => {
    const backup = await createShamirBackup(128, TWO_OF_THREE);
    const words = (backup.groups[0] as string[])[0]!.split(" ");
    // Swap two words: still all share words, but the checksum fails.
    [words[5], words[6]] = [words[6]!, words[5]!];
    const result = extractShares(words.join(" "));
    expect(result.shares).toEqual([]);
    expect(result.errors[0]).toMatch(/typo/);
    expect(extractShares("hello there").errors[0]).toMatch(/isn't a share word|at least 20 words/);
  });

  test("printed pages and QR codes hold the words, with the name escaped", async () => {
    const backup = await createShamirBackup(128, TWO_OF_THREE);
    const share = (backup.groups[0] as string[])[0]!;
    const html = sharePrintHtml(share, label({ name: "<script>x</script>" }));
    expect(html).not.toContain("<script>x</script>");
    expect(html).toContain("&#60;script&#62;");
    for (const word of share.split(" ")) expect(html).toContain(word);
    expect(shareQrSvg(share)).toMatch(/^<svg [^>]*viewBox="0 0 \d+ \d+"/);
  });

  test("added shares are labelled by group and number", async () => {
    const backup = await createShamirBackup(128, {
      groupThreshold: 2,
      groups: [
        { threshold: 1, count: 1 },
        { threshold: 2, count: 3 },
      ],
    });
    expect(addedShareLabel(backup.groups[1]![2]!)).toBe("Group 2 · share 3");
    const single = await createShamirBackup(128, TWO_OF_THREE);
    expect(addedShareLabel(single.groups[0]![0]!)).toBe("Share 1");
    expect(parseShare(single.groups[0]![0]!).memberThreshold).toBe(2);
    expect(shareProgress(single.groups[0]!.slice(0, 1)).ready).toBe(false);
  });
});
