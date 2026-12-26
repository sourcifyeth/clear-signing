/**
 * Real mainnet transactions, picked so that every contract, MultiSend version
 * and command seen in a 1500-block sample occurs at least once.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CorpusTx } from "./corpus.js";
import { descriptors, formatTx, isSafeTx, problems } from "./corpus.js";
import { rows } from "./helpers.js";
import { tagged } from "./provider.js";

const here = dirname(fileURLToPath(import.meta.url));
const txs: CorpusTx[] = JSON.parse(
  readFileSync(join(here, "fixtures", "mainnet.json"), "utf8") as string,
);

const byHash = (prefix: string) =>
  txs.find((t) => t.hash.startsWith(prefix)) ??
  expect.unreachable(`no fixture ${prefix}`);

describe("mainnet transactions", () => {
  it("cover every descriptor", async () => {
    // The contracts called by the transactions and by the calls inside them.
    const called = new Set(txs.map((t) => t.to.toLowerCase()));
    for (const tx of txs) {
      const model = JSON.stringify(await formatTx(tx));
      for (const [, callee] of model.matchAll(/"callee":"(0x\w{40})"/g)) {
        called.add(callee.toLowerCase());
      }
    }
    for (const d of descriptors) {
      const name = String(d.metadata?.contractName);
      if (name === "Safe") continue;
      const hit = d.context?.contract?.deployments?.some((x) =>
        called.has(String(x.address).toLowerCase()),
      );
      expect(hit, name).toBe(true);
    }
  });

  it.each(txs.map((t) => [t.hash.slice(0, 10), t] as const))(
    "%s formats without problems",
    async (_hash, tx) => {
      const model = await formatTx(tx, tagged);
      expect(
        problems(model, isSafeTx(tx) ? tx.to.toLowerCase() : undefined),
      ).toEqual([]);
    },
  );

  // Reviewed by hand. The amounts and tokens of the swaps were also compared
  // with the Transfer and Swap events of ~900 receipts.
  it("show the same rows as reviewed", async () => {
    const out: string[] = [];
    for (const tx of txs) {
      out.push(`## ${tx.hash}`, ...rows(await formatTx(tx, tagged)), "");
    }
    await expect(out.join("\n")).toMatchFileSnapshot(
      "fixtures/mainnet.rows.txt",
    );
  });

  // 0x0fef… Metarouter batch checked against its receipt.
  it("names the token of a swap amount", async () => {
    const tx = byHash("0x86f265e7");
    const model = await formatTx(tx, tagged);
    expect(rows(model).slice(0, 2)).toEqual([
      expect.stringMatching(/^Send: 555432411 0x[0-9a-f]{40}$/),
      expect.stringMatching(
        /^Receive at least: 4632554215373788160 0x[0-9a-f]{40}$/,
      ),
    ]);
  });
});
