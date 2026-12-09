/**
 * Unit tests for index.ts: the outer error handling of format() and
 * formatTypedData().
 */

import { describe, it, expect, vi } from "vitest";
import { format, formatTypedData } from "../src/index.js";
import { applyFieldFormats } from "../src/fields.js";
import type * as Fields from "../src/fields.js";
import type {
  Descriptor,
  DisplayModel,
  FormatOptions,
  RegistryIndex,
  TypedData,
} from "../src/types.js";
import {
  bytesToHex,
  keccak256,
  selectorForSignature,
  utf8ToBytes,
} from "../src/utils.js";
import { padAddr } from "./utils.js";

vi.mock("../src/fields.js", async (importOriginal) => {
  const original = await importOriginal<typeof Fields>();
  return {
    ...original,
    applyFieldFormats: vi.fn(original.applyFieldFormats),
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const CHAIN_ID = 1;
const CONTRACT = "0x1111111111111111111111111111111111111111";
const RECIPIENT = "0x2222222222222222222222222222222222222222";
const CAIP10 = `eip155:${CHAIN_ID}:${CONTRACT}`;
const DEPLOYMENTS = [{ chainId: CHAIN_ID, address: CONTRACT }];

/** Format options backed by an in-memory descriptor map. */
function memoryOpts(
  index: Partial<RegistryIndex>,
  descriptors: Record<string, Descriptor>,
): FormatOptions {
  return {
    descriptorResolverOptions: {
      type: "custom",
      resolver: {
        index: { calldataIndex: {}, typedDataIndex: {}, ...index },
        fetchDescriptor: async (path) => {
          const descriptor = descriptors[path];
          if (!descriptor) throw new Error(`no file ${path}`);
          return descriptor;
        },
      },
    },
  };
}

/** Assert that the model has the UNEXPECTED_LIB_ERROR warning only. */
function assertUnexpectedLibError(result: DisplayModel, error: Error): void {
  expect(result).toEqual({
    warnings: [
      {
        code: "UNEXPECTED_LIB_ERROR",
        message: `Encountered an unexpected error in @ethereum-sourcify/clear-signing. Please report to the maintainers: ${String(error)}`,
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("format — unexpected errors", () => {
  const SIGNATURE = "ping(address to)";
  const opts = memoryOpts(
    { calldataIndex: { [CAIP10]: "calldata.json" } },
    {
      "calldata.json": {
        context: { contract: { deployments: DEPLOYMENTS } },
        display: {
          formats: {
            [SIGNATURE]: {
              intent: "Ping",
              fields: [{ path: "to", label: "To", format: "raw" }],
            },
          },
        },
      },
    },
  );
  const tx = {
    chainId: CHAIN_ID,
    to: CONTRACT,
    data: `${bytesToHex(selectorForSignature("ping(address)"))}${padAddr(RECIPIENT)}`,
  };

  it("formats the transaction when the field pipeline does not throw", async () => {
    const result = await format(tx, opts);

    expect(result.intent).toBe("Ping");
    expect(result.warnings).toBeUndefined();
  });

  it("returns UNEXPECTED_LIB_ERROR when the field pipeline rejects", async () => {
    const error = new Error("field pipeline failure");
    vi.mocked(applyFieldFormats).mockRejectedValueOnce(error);

    assertUnexpectedLibError(await format(tx, opts), error);
  });

  it("returns UNEXPECTED_LIB_ERROR when the field pipeline throws synchronously", async () => {
    const error = new TypeError("field pipeline failure");
    vi.mocked(applyFieldFormats).mockImplementationOnce(() => {
      throw error;
    });

    assertUnexpectedLibError(await format(tx, opts), error);
  });
});

describe("formatTypedData — unexpected errors", () => {
  const ENCODE_TYPE = "Ping(address to)";
  const opts = memoryOpts(
    {
      typedDataIndex: {
        [CAIP10]: {
          Ping: [
            {
              path: "eip712.json",
              encodeTypeHashes: [
                bytesToHex(keccak256(utf8ToBytes(ENCODE_TYPE))),
              ],
            },
          ],
        },
      },
    },
    {
      "eip712.json": {
        context: { eip712: { deployments: DEPLOYMENTS } },
        display: {
          formats: {
            [ENCODE_TYPE]: {
              intent: "Ping",
              fields: [{ path: "to", label: "To", format: "raw" }],
            },
          },
        },
      },
    },
  );
  const typedData: TypedData = {
    account: RECIPIENT,
    types: {
      EIP712Domain: [
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      Ping: [{ name: "to", type: "address" }],
    },
    primaryType: "Ping",
    domain: { chainId: CHAIN_ID, verifyingContract: CONTRACT },
    message: { to: RECIPIENT },
  };

  it("formats the message when the field pipeline does not throw", async () => {
    const result = await formatTypedData(typedData, opts);

    expect(result.intent).toBe("Ping");
    expect(result.warnings).toBeUndefined();
  });

  it("returns UNEXPECTED_LIB_ERROR when the field pipeline rejects", async () => {
    const error = new Error("field pipeline failure");
    vi.mocked(applyFieldFormats).mockRejectedValueOnce(error);

    assertUnexpectedLibError(await formatTypedData(typedData, opts), error);
  });

  it("returns UNEXPECTED_LIB_ERROR when the field pipeline throws synchronously", async () => {
    const error = new TypeError("field pipeline failure");
    vi.mocked(applyFieldFormats).mockImplementationOnce(() => {
      throw error;
    });

    assertUnexpectedLibError(await formatTypedData(typedData, opts), error);
  });
});
