/**
 * MetaMask MetaSwap and MetaBridge. Expected values were read from the raw
 * calldata words. What MetaSwap's words mean was checked on a sample of
 * receipts, see FINDINGS.md.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CorpusTx } from "./corpus.js";
import { formatTx } from "./corpus.js";
import { codes, rows } from "./helpers.js";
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

describe("MetaSwap", () => {
  it("shows the amounts of a token to token swap, fee on the output", async () => {
    const out = await shown(byHash("0xea6e4d3f"));
    const sent = "0x8881562783028f5c1bcb985d2283d5e170d88888";
    expect(out).toContain(`Send: 194999057480000000000 ${sent}`);
    expect(out).toContain(`Receive at least: 54162243 ${USDC}`);
    expect(out).toContain(`Fee: 1680164 ${USDC}`);
  });

  it("takes the fee from the input when the flag says so", async () => {
    const out = await shown(byHash("0x26cd9d48"));
    expect(out).toContain("Send: 1000000000000000 ETH");
    expect(out).toContain(`Receive at least: 1442730 ${USDC}`);
    expect(out).toContain("Fee: 8750000000000 ETH");
  });

  it("shows ETH as the output token", async () => {
    const out = await shown(byHash("0xf19a4e97"));
    const sent = "0xf57e7e7c23978c3caec3c3548e3d615c346e79ff";
    expect(out).toContain(`Send: 86266390614216701173 ${sent}`);
    expect(out).toContain("Receive at least: 3224650181449248 ETH");
    expect(out).toContain("Fee: 747025656322787 ETH");
  });

  it.each(["oneInchV7FeeDynamic", "oneinchv6feedynamic"])(
    "refuses the unlisted aggregator %s",
    async (id) => {
      const tx = byHash("0xea6e4d3f");
      // The same calldata with the ASCII of the aggregator id replaced.
      const hex = (s: string) => Buffer.from(s).toString("hex");
      const data = tx.data.replace(hex("oneInchV6FeeDynamic"), hex(id));
      expect(data).not.toBe(tx.data);
      const model = await formatTx({ ...tx, data }, tagged);
      expect(codes(model)).toEqual(["REJECTED_BY_DESCRIPTOR"]);
    },
  );
});

describe("MetaBridge", () => {
  it("shows what leaves the wallet, what is bridged and the fee", async () => {
    const out = await shown(byHash("0x2d70d3ea"));
    expect(out).toContain("Send: 665031099512258400 ETH");
    expect(out).toContain("Amount bridged: 659181250000000000 ETH");
    expect(out).toContain("Fee: 5818750000000000 ETH");
    expect(out).toContain("Destination chain: Chain 4663");
  });

  it("shows ETH attached to a token bridge", async () => {
    const out = await shown(byHash("0x7110d46b"));
    const token = "0x24a3d725c37a8d1a66eb87f0e5d07fe67c120035";
    expect(out).toContain(`Send: 13340813759399248887015 ${token}`);
    expect(out).toContain(`Amount bridged: 13224081639004505459254 ${token}`);
    expect(out).toContain("ETH sent with the transaction: 349913678987028 ETH");
    expect(out).toContain("Destination chain: Chain 56");
  });
});
