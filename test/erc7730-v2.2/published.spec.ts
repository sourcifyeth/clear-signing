/**
 * Descriptors published before 2.2.0 must not change their meaning.
 * `fixtures/published.json` holds functions copied from the registry at 97e6005.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Descriptor } from "../../src/types.js";
import { A, B, call, formatWith, rows } from "./helpers.js";

const published = JSON.parse(
  readFileSync(`${__dirname}/fixtures/published.json`, "utf8"),
) as Record<string, Descriptor>;

/** Runs a published descriptor, with `params` added to its calldata field. */
const run = (name: string, data: string, params = {}) => {
  const d = structuredClone(published[name]);
  for (const format of Object.values(d.display?.formats ?? {})) {
    for (const field of format.fields ?? []) {
      if ("format" in field && field.format === "calldata") {
        field.params = { ...field.params, ...params };
      }
    }
  }
  const to = d.context?.contract?.deployments?.[0].address ?? "";
  return formatWith([d], { to, data, from: B });
};

describe("a contract that runs its own functions with a delegatecall", () => {
  const swap = call(
    "unoswap(uint256 token,uint256 amount,uint256 minReturn,uint256 dex)",
    { token: BigInt(A), amount: 5n, minReturn: 4n, dex: BigInt(A) },
  );
  const repay = call(
    "repayWithATokens(address asset,uint256 amount,uint256 interestRateMode)",
    { asset: A, amount: 5n, interestRateMode: 2n },
  );
  const multicall = (data: string) =>
    call("multicall(bytes[] data)", { data: [data] });
  const cases = [
    [
      "1inch",
      call("permitAndCall(bytes permit,bytes action)", {
        permit: "0x",
        action: swap,
      }),
      "Beneficiary",
    ],
    ["aave", multicall(repay), "For debt holder"],
    ["ekubo", multicall(call("refundNativeToken()", {})), "Recipient"],
  ];

  it.each(cases)("does not name a wrong %s user", async (name, data, label) => {
    const out = rows(await run(name, data)).map((row) => row.trim());
    expect(out).toContain("!CONTAINER_MISSING_REQUIRED_PATH");
    expect(out.join("\n")).not.toContain(label);
  });

  it.each(cases)("names the %s user if told", async (name, data, label) => {
    const DELEGATE = { operation: "DELEGATECALL" };
    for (const params of [{ spenderPath: "@.from" }, DELEGATE]) {
      const model = await run(name, data, params);
      expect(rows(model).join("\n")).toContain(`${label}: ${B}`);
    }
  });
});
