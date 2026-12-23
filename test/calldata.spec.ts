/**
 * Unit tests for calldata.ts: the `uint` / `int` aliases in a display.formats
 * key. ERC-7730 forbids them. The library reads them as `uint256` / `int256`,
 * so that a key with an alias never gets the selector of the short form.
 */

import { describe, it, expect, assert } from "vitest";
import { format } from "../src/index.js";
import { parseFunctionSignatureKey } from "../src/calldata.js";
import type { Descriptor, FormatOptions } from "../src/types.js";
import { bytesToHex, selectorForSignature } from "../src/utils.js";
import { padInt } from "./utils.js";

function selectorHex(canonical: string): string {
  return bytesToHex(selectorForSignature(canonical));
}

describe("parseFunctionSignatureKey — uint and int aliases", () => {
  it("reads an unnamed uint as uint256", () => {
    const parsed = parseFunctionSignatureKey("f(uint)");
    assert(parsed);

    expect(parsed.inputs).toEqual([{ type: "uint256", name: "" }]);
    // keccak256("f(uint256)"), not keccak256("f(uint)") = 0x693c6139.
    expect(bytesToHex(parsed.selector)).toBe("0xb3de648b");
    expect(bytesToHex(parsed.selector)).toBe(selectorHex("f(uint256)"));
  });

  it("reads the aliases inside a tuple", () => {
    const parsed = parseFunctionSignatureKey("f((uint a,int b)[] x)");
    assert(parsed);

    expect(parsed.inputs).toEqual([
      {
        name: "x",
        type: "tuple[]",
        components: [
          { name: "a", type: "uint256" },
          { name: "b", type: "int256" },
        ],
      },
    ]);
    expect(bytesToHex(parsed.selector)).toBe(
      selectorHex("f((uint256,int256)[])"),
    );
  });

  it("leaves the sized types and the names as they are", () => {
    const parsed = parseFunctionSignatureKey(
      "f(uint8 uint,int128[] int,uint256 amount)",
    );
    assert(parsed);

    expect(parsed.inputs).toEqual([
      { type: "uint8", name: "uint" },
      { type: "int128[]", name: "int" },
      { type: "uint256", name: "amount" },
    ]);
    expect(bytesToHex(parsed.selector)).toBe(
      selectorHex("f(uint8,int128[],uint256)"),
    );
  });
});

describe("format — a key with the uint and int aliases", () => {
  const CHAIN_ID = 1;
  const CONTRACT = "0x1111111111111111111111111111111111111111";
  const descriptor: Descriptor = {
    context: {
      contract: { deployments: [{ chainId: CHAIN_ID, address: CONTRACT }] },
    },
    metadata: { owner: "Example" },
    display: {
      formats: {
        "f(uint amount,int[] deltas)": {
          intent: "Adjust",
          fields: [
            { path: "amount", label: "Amount", format: "raw" },
            { path: "deltas.[]", label: "Delta", format: "raw" },
          ],
        },
      },
    },
  };
  const opts: FormatOptions = {
    descriptorResolverOptions: {
      type: "custom",
      resolver: {
        index: {
          calldataIndex: { [`eip155:${CHAIN_ID}:${CONTRACT}`]: "f.json" },
          typedDataIndex: {},
        },
        fetchDescriptor: async () => descriptor,
      },
    },
  };

  it("matches the calldata of f(uint256,int256[]) and decodes it", async () => {
    // The selector that a contract with `function f(uint, int[])` has.
    const selector = "0xf5b729af";
    expect(selector).toBe(selectorHex("f(uint256,int256[])"));

    const result = await format(
      {
        chainId: CHAIN_ID,
        to: CONTRACT,
        data:
          selector +
          padInt(7n) + // amount
          padInt(64n) + // offset of deltas
          padInt(1n) + // length of deltas
          padInt(-1n), // deltas[0]
      },
      opts,
    );

    expect(result.warnings).toBeUndefined();
    expect(result.intent).toBe("Adjust");
    expect(result.fields).toMatchObject([
      { label: "Amount", value: "7" },
      { fields: [{ label: "Delta", value: "-1" }] },
    ]);
  });

  it("does not match the selector of the short form", async () => {
    const result = await format(
      {
        chainId: CHAIN_ID,
        to: CONTRACT,
        data: selectorHex("f(uint,int[])") + padInt(7n),
      },
      opts,
    );

    expect(result.fields).toBeUndefined();
    expect(result.warnings?.map((w) => w.code)).toContain("NO_FORMAT_MATCH");
  });
});
