/**
 * Universal Router's SwapProxy, the Zodiac Roles modifier and the two Seaport
 * functions the registry does not describe. Expected values were read from the
 * raw calldata words.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { CorpusTx } from "./corpus.js";
import { formatTx } from "./corpus.js";
import { abi, call, codes, rows } from "./helpers.js";
import { tagged } from "./provider.js";

const here = dirname(fileURLToPath(import.meta.url));
const txs: CorpusTx[] = JSON.parse(
  readFileSync(join(here, "fixtures", "mainnet.json"), "utf8") as string,
);
const byHash = (prefix: string) =>
  txs.find((t) => t.hash.startsWith(prefix)) ??
  expect.unreachable(`no fixture ${prefix}`);

async function text(tx: CorpusTx): Promise<string> {
  return rows(await formatTx(tx, tagged))
    .map((r) => r.trim())
    .join("\n");
}

/** `tx` with the 32-byte argument word `n` replaced by `value`. */
function withWord(tx: CorpusTx, n: number, value: string): CorpusTx {
  const at = 10 + 64 * n;
  return {
    ...tx,
    data:
      tx.data.slice(0, at) + value.padStart(64, "0") + tx.data.slice(at + 64),
  };
}

const USDC = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";
const WETH = "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2";

describe("SwapProxy", () => {
  it.each([
    ["0xce6dde53", 207971772, "V3 swap exact input"],
    ["0xb7bb22fa", 444394273, "Uniswap v4 swap"],
  ])("shows what is sent and the commands, %s", async (hash, amount, step) => {
    const out = await text(byHash(hash));
    expect(out).toContain(`Send: ${amount} ${USDC}`);
    expect(out).toContain(step);
    expect(out.toLowerCase()).toContain(
      "router: 0x23617e59a5925b2a4bf75d73ff6711cd0b29de85",
    );
  });

  // The command layouts belong to one router, and the tokens are sent to
  // whatever address the caller names.
  it("refuses another router", async () => {
    const tx = withWord(byHash("0xce6dde53"), 0, "11".repeat(20));
    const model = await formatTx(tx, tagged);
    expect(codes(model)).toContain("MUSTMATCH_VIOLATION");
  });

  it("does not call the proxy the sender", async () => {
    // Recipient 0x..01 means msg.sender of the router, which is the proxy.
    const tx = byHash("0xce6dde53");
    const at = tx.data.indexOf("0".repeat(24) + tx.from.slice(2));
    expect(at).toBeGreaterThan(0);
    const data =
      tx.data.slice(0, at) + "1".padStart(64, "0") + tx.data.slice(at + 64);
    expect(await text({ ...tx, data })).toContain(
      "Recipient: The SwapProxy contract, not you",
    );
  });
});

// The router's msg.sender is the proxy, so what it would call yours is not.
describe("SwapProxy, the router's sender", () => {
  const data = call(
    "execute(address router,address token,uint256 amount,bytes commands,bytes[] inputs,uint256 deadline)",
    {
      router: "0x23617e59a5925b2a4bf75d73ff6711cd0b29de85",
      token: USDC,
      amount: 5n,
      commands: "0x10",
      inputs: [
        abi("bytes actions,bytes[] params", {
          actions: "0x0f",
          params: [
            abi("address currency,uint256 minAmount", {
              currency: WETH,
              minAmount: 1n,
            }),
          ],
        }),
      ],
      deadline: 1n,
    },
  );

  it("says that a take goes to the proxy", async () => {
    const out = await text({ ...byHash("0xce6dde53"), data });
    expect(out).toContain(
      "Receive into the SwapProxy contract, not your wallet",
    );
  });

  it("does not say you pay", async () => {
    expect(await text(byHash("0xce6dde53"))).toContain(
      "Paid by the SwapProxy: false",
    );
  });
});

describe("Zodiac Roles", () => {
  it("shows the operation, target and role", async () => {
    const out = await text(byHash("0x169fd8de"));
    expect(out).toContain("Operation: Call");
    expect(out.toLowerCase()).toContain(
      "to: 0xc36442b4a4522e871399cd717abdd847ab11fe88",
    );
    expect(out).toContain("Role: 0x4c505f4f50455241544f52");
  });

  it("shows a delegatecall as one", async () => {
    // The fourth argument is the operation.
    const out = await text(withWord(byHash("0x169fd8de"), 3, "1"));
    expect(out).toContain("Operation: Delegate call");
  });
});

describe("Seaport", () => {
  it("lists what each order gives and asks for", async () => {
    const out = await text(byHash("0x628bf266"));
    expect(out).toContain("1003060076019");
    expect(out).toContain("1011027184021");
    expect(out).toContain("Amount: 86130000000000 ETH");
    expect(out).toContain("Amount: 870000000000 ETH");
  });

  it("reads each item by its own type", async () => {
    const out = await text(byHash("0x461986d5"));
    expect(out).toContain(`Amount: 600000000000000 ${WETH}`);
    expect(out).toContain("Token ID: Any accepted by the order");
    expect(out).toContain("1541");
  });
});
