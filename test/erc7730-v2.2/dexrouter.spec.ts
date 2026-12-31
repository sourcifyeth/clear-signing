/**
 * OKX DexRouter. Token values are addresses with flags in the upper bytes, and
 * the router takes a fee named in words appended after the arguments.
 * Expected values were read from the raw calldata words.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CorpusTx } from "./corpus.js";
import { formatTx } from "./corpus.js";
import { rows } from "./helpers.js";
import { tagged } from "./provider.js";

const here = dirname(fileURLToPath(import.meta.url));
const txs: CorpusTx[] = JSON.parse(
  readFileSync(join(here, "fixtures", "mainnet.json"), "utf8") as string,
);
const byHash = (prefix: string) =>
  txs.find((t) => t.hash.startsWith(prefix)) ??
  expect.unreachable(`no fixture ${prefix}`);

async function shown(tx: CorpusTx): Promise<string[]> {
  return rows(await formatTx(tx, tagged)).map((r) => r.trim());
}

const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const NO_FEE = "Router fee: No fee found. Up to 3% may still be charged";

describe("DexRouter", () => {
  it("reads tokens out of flagged words and shows two output fees", async () => {
    const out = await shown(byHash("0xb905f6ca"));
    expect(out).toContain(`Send: 11661323 ${USDC}`);
    expect(out).toContain("Receive at least: 7723846658901865 ETH");
    expect(out).toContain("Router fee: Taken from the amount received");
    expect(out).toContain("Fee rate: 0.055%");
    expect(out).toContain("Second fee rate: 0.045%");
  });

  it("says when a fee is charged on top of the amount", async () => {
    const out = await shown(byHash("0xecb99847"));
    expect(out).toContain("Send: 347025000000000000 ETH");
    expect(out).toContain("Receive at least (raw units): 392845305962142");
    expect(out).toContain("Router fee: Charged on top of the amount sent");
    expect(out).toContain("Fee rate: 0.85%");
    expect(out).toContain("Second fee: None");
  });

  it.each([
    ["0x4b8cc1e4", "Send: 272782428119635 ETH", "Fee rate: 0.85%"],
    ["0xeef63ae1", "Send: 7065563884686930 ETH", "Fee rate: 0.5%"],
  ])("shows the other swap functions, %s", async (hash, send, rate) => {
    const out = await shown(byHash(hash));
    expect(out).toContain(send);
    expect(out).toContain(rate);
  });

  it("says so when no fee word is last", async () => {
    const out = await shown(byHash("0x9f99adb8"));
    expect(out).toContain(NO_FEE);
    expect(out).toContain("Fee rate: Unknown");
  });

  // The contract skips words it does not know when it looks for the fee. A
  // descriptor reads fixed positions, so a word appended after the fee hides it.
  it("still warns when a word follows the fee", async () => {
    const tx = byHash("0xecb99847");
    const out = await shown({ ...tx, data: tx.data + "00".repeat(32) });
    expect(out).toContain(NO_FEE);
    expect(out).toContain("Second fee: Unknown");
  });

  it("does not give a rate when there are three or more fees", async () => {
    const tx = byHash("0xecb99847");
    // The same transaction with the flag of the last word changed.
    const data =
      tx.data.slice(0, -64) + "88880afc2aaa" + tx.data.slice(-64 + 12);
    const out = await shown({ ...tx, data });
    expect(out).toContain("Second fee: Three or more, up to 3% in total");
  });

  it("hides a zero recipient, which means the sender", async () => {
    const tx = byHash("0x9f99adb8");
    expect((await shown(tx)).join("\n")).toContain("Recipient:");
    // The second argument is the receiver.
    const data = tx.data.slice(0, 74) + "0".repeat(64) + tx.data.slice(138);
    expect((await shown({ ...tx, data })).join("\n")).not.toContain(
      "Recipient:",
    );
  });
});
