/**
 * ERC-7730 `$schema` version checking tests (issue #58 / ERCs PR #1838).
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  format,
  formatEip5792Batch,
  formatTypedData,
  resolveCalldataDescriptor,
  resolveTypedDataDescriptor,
} from "../src/index.js";
import { getCalldataInputModels } from "../src/builder.js";
import { createFilesystemResolver } from "../src/filesystem.js";
import type {
  Descriptor,
  FormatOptions,
  RegistryIndex,
  TypedData,
} from "../src/types.js";
import { bytesToHex, keccak256, utf8ToBytes } from "../src/utils.js";

const CHAIN_ID = 1;
const CONTRACT = "0xA0b86991c6218b36c1d19D4a2E9Eb0cE3606eB48";
const CALLDATA = "0xa9059cbb" + "00".repeat(31) + "01" + "00".repeat(31) + "05";
const ENCODE_TYPE = "Mail(address to)";
const ENCODE_TYPE_HASH = bytesToHex(keccak256(utf8ToBytes(ENCODE_TYPE)));
const TYPED_DATA: TypedData = {
  account: "0x1111111111111111111111111111111111111111",
  domain: { chainId: CHAIN_ID, verifyingContract: CONTRACT },
  types: { Mail: [{ name: "to", type: "address" }] },
  primaryType: "Mail",
  message: { to: "0x1111111111111111111111111111111111111111" },
};

const mkCalldata = (schemaRef?: unknown): Descriptor => ({
  ...(schemaRef !== undefined ? { $schema: schemaRef as string } : {}),
  context: {
    contract: { deployments: [{ chainId: CHAIN_ID, address: CONTRACT }] },
  },
  display: {
    formats: {
      "transfer(address to,uint256 value)": {
        intent: "Send",
        fields: [{ path: "value", label: "Amount", format: "raw" }],
      },
    },
  },
});

const mkTypedData = (schemaRef?: unknown): Descriptor => ({
  ...(schemaRef !== undefined ? { $schema: schemaRef as string } : {}),
  context: {
    eip712: { deployments: [{ chainId: CHAIN_ID, address: CONTRACT }] },
  },
  display: {
    formats: {
      [ENCODE_TYPE]: {
        intent: "Send mail",
        fields: [{ path: "to", label: "To", format: "raw" }],
      },
    },
  },
});

function customOpts(
  descriptors: Record<string, Descriptor>,
  schemas?: Record<string, unknown>,
  onFetch?: (ref: string) => void,
): FormatOptions {
  const index: RegistryIndex = {
    calldataIndex: {
      [`eip155:${CHAIN_ID}:${CONTRACT.toLowerCase()}`]:
        "registry/demo/calldata.json",
    },
    typedDataIndex: {
      [`eip155:${CHAIN_ID}:${CONTRACT.toLowerCase()}`]: {
        Mail: [
          {
            path: "registry/demo/eip712.json",
            encodeTypeHashes: [ENCODE_TYPE_HASH],
          },
        ],
      },
    },
  };
  return {
    descriptorResolverOptions: {
      type: "custom",
      resolver: {
        index,
        fetchDescriptor: async (path) => {
          if (!(path in descriptors))
            throw new Error(`Missing descriptor ${path}`);
          return descriptors[path];
        },
        ...(schemas && {
          fetchSchema: async (ref) => {
            onFetch?.(ref);
            if (!(ref in schemas)) throw new Error(`Missing schema ${ref}`);
            return schemas[ref];
          },
        }),
      },
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ERC-7730 $schema version validation", () => {
  it.each(["2.0.0", "2.1.0", "2.99.5", "2.0.0+build.1"])(
    "accepts finalized v2 version '%s'",
    async (version) => {
      const res = await format(
        { chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA },
        customOpts(
          { "registry/demo/calldata.json": mkCalldata("./s.json") },
          { "./s.json": { version } },
        ),
      );
      expect(res.intent).toBe("Send");
      expect(res.warnings).toBeUndefined();
    },
  );

  it("reads version from the schema JSON rather than the filename", async () => {
    const spoofed = await format(
      { chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA },
      customOpts(
        {
          "registry/demo/calldata.json": mkCalldata("./erc7730-v2.schema.json"),
        },
        { "./erc7730-v2.schema.json": { version: "1.0.0" } },
      ),
    );
    expect(spoofed.warnings?.[0].code).toBe("UNSUPPORTED_SCHEMA_VERSION");
    expect(spoofed.rawCalldataFallback?.selector).toBe("0xa9059cbb");

    const opaque = await format(
      { chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA },
      customOpts(
        { "registry/demo/calldata.json": mkCalldata("./opaque.json") },
        { "./opaque.json": { version: "2.1.0" } },
      ),
    );
    expect(opaque.intent).toBe("Send");
  });

  it.each([
    "1.0.0",
    "0.1.0",
    "3.0.0",
    "3.0.0-next",
    "3.0.0-rc.1",
    "2.0.0-next",
    "2.1.0-rc.1",
    "v2.0.0",
    "2.0",
    "02.0.0",
    "",
  ])("rejects unsupported/invalid version '%s'", async (version) => {
    const res = await format(
      { chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA },
      customOpts(
        { "registry/demo/calldata.json": mkCalldata("./s.json") },
        { "./s.json": { version } },
      ),
    );
    expect(res.intent).toBeUndefined();
    expect(res.rawCalldataFallback?.selector).toBe("0xa9059cbb");
    expect(res.warnings?.[0].code).toBe("UNSUPPORTED_SCHEMA_VERSION");
  });

  it.each([
    ["missing $schema", mkCalldata(undefined)],
    ["empty $schema", mkCalldata("  ")],
    ["non-string $schema", mkCalldata(2)],
    ["file URI scheme", mkCalldata("file:///etc/passwd")],
    [
      "data URI scheme",
      mkCalldata('data:application/json,{"version":"2.0.0"}'),
    ],
  ])("fails closed on %s before schema fetch", async (_label, desc) => {
    const spy = vi.fn();
    const res = await format(
      { chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA },
      customOpts({ "registry/demo/calldata.json": desc }, {}, spy),
    );
    expect(res.warnings?.[0].code).toBe("UNSUPPORTED_SCHEMA_VERSION");
    expect(res.rawCalldataFallback).toBeDefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it("fails closed when a custom resolver omits fetchSchema for a relative $schema (POLY-01)", async () => {
    const res = await format(
      { chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA },
      customOpts(
        {
          "registry/demo/calldata.json": mkCalldata("./erc7730-v2.schema.json"),
        },
        undefined,
      ),
    );
    expect(res.intent).toBeUndefined();
    expect(res.warnings?.[0].code).toBe("UNSUPPORTED_SCHEMA_VERSION");
    expect(res.warnings?.[0].message).toContain("fetchSchema");
  });

  it("does not fetch $schema when attestation verification fails (POLY-04)", async () => {
    const schemaSpy = vi.fn();
    const opts = customOpts(
      { "registry/demo/calldata.json": mkCalldata("./s.json") },
      { "./s.json": { version: "2.1.0" } },
      schemaSpy,
    );
    if (!opts.descriptorResolverOptions) {
      throw new Error("Expected descriptorResolverOptions");
    }
    const res = await resolveCalldataDescriptor(
      CHAIN_ID,
      CONTRACT,
      {
        ...opts.descriptorResolverOptions,
        attestations: {
          trustedAttesters: ["0x3846c3A30E62075Fa916216b35EF04B8F53931f6"],
        },
      },
      { call: async () => "0x" + "00".repeat(32) },
    );
    expect("warning" in res && res.warning.code).toBe(
      "ATTESTATION_OPTIONS_INCOMPLETE",
    );
    expect(schemaSpy).not.toHaveBeenCalled();
  });

  it("does not fetch $schema when fetchAttestation rejects with NO_TRUSTED_ATTESTATION (AKR-04)", async () => {
    const schemaSpy = vi.fn(async () => ({ version: "2.1.0" }));
    const fetchAttestationSpy = vi.fn(async () => null);
    const opts = customOpts(
      { "registry/demo/calldata.json": mkCalldata("./s.json") },
      undefined,
    );
    if (
      !opts.descriptorResolverOptions ||
      opts.descriptorResolverOptions.type !== "custom"
    ) {
      throw new Error("Expected custom descriptorResolverOptions");
    }
    const res = await resolveCalldataDescriptor(
      CHAIN_ID,
      CONTRACT,
      {
        type: "custom",
        resolver: {
          ...opts.descriptorResolverOptions.resolver,
          fetchAttestation: fetchAttestationSpy,
          fetchSchema: schemaSpy,
        },
        attestations: {
          trustedAttesters: ["0x3846c3A30E62075Fa916216b35EF04B8F53931f6"],
        },
      },
      { call: async () => "0x" + "00".repeat(32) },
    );
    expect("warning" in res && res.warning.code).toBe("NO_TRUSTED_ATTESTATION");
    expect(fetchAttestationSpy).toHaveBeenCalledTimes(1);
    expect(schemaSpy).not.toHaveBeenCalled();
  });

  it("rejects non-object schema payloads, missing version keys, and surfaces fetch errors", async () => {
    for (const bad of [null, [], "2.0.0", { type: "object" }, { version: 2 }]) {
      const res = await format(
        { chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA },
        customOpts(
          { "registry/demo/calldata.json": mkCalldata("./s.json") },
          { "./s.json": bad },
        ),
      );
      expect(res.warnings?.[0].code).toBe("UNSUPPORTED_SCHEMA_VERSION");
    }
    const ioErr = await format(
      { chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA },
      customOpts(
        { "registry/demo/calldata.json": mkCalldata("./missing.json") },
        {},
      ),
    );
    expect(ioErr.warnings?.[0].code).toBe("DESCRIPTOR_FETCH_ERROR");
  });

  it("validates across includes chains and entry points (formatTypedData, formatEip5792Batch, builder)", async () => {
    const opts = customOpts(
      {
        "registry/demo/calldata.json": {
          $schema: "./v2.json",
          includes: "./child.json",
          context: {
            contract: {
              deployments: [{ chainId: CHAIN_ID, address: CONTRACT }],
            },
          },
        },
        "registry/demo/child.json": {
          $schema: "./v1.json",
          display: mkCalldata().display,
        },
        "registry/demo/eip712.json": mkTypedData("./v3-next.json"),
      },
      {
        "./v2.json": { version: "2.1.0" },
        "./v1.json": { version: "1.0.0" },
        "./v3-next.json": { version: "3.0.0-next" },
      },
    );
    expect(
      (await format({ chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA }, opts))
        .warnings?.[0].code,
    ).toBe("UNSUPPORTED_SCHEMA_VERSION");
    expect((await formatTypedData(TYPED_DATA, opts)).warnings?.[0].code).toBe(
      "UNSUPPORTED_SCHEMA_VERSION",
    );
    expect(
      (
        await formatEip5792Batch(
          { chainId: CHAIN_ID, calls: [{ to: CONTRACT, data: CALLDATA }] },
          opts,
        )
      ).callDisplays[0].warnings?.[0].code,
    ).toBe("UNSUPPORTED_SCHEMA_VERSION");
    const builderRes = await getCalldataInputModels(CHAIN_ID, CONTRACT, opts);
    expect(builderRes.models).toBeUndefined();
    expect(builderRes.warnings?.[0].code).toBe("UNSUPPORTED_SCHEMA_VERSION");
  });

  it("works with GitHub resolver (relative & /blob/ URLs), filesystem resolver, and trustedTokens", async () => {
    const index: RegistryIndex = {
      calldataIndex: {
        [`eip155:${CHAIN_ID}:${CONTRACT.toLowerCase()}`]:
          "registry/demo/calldata.json",
      },
      typedDataIndex: {
        [`eip155:${CHAIN_ID}:${CONTRACT.toLowerCase()}`]: {
          Mail: [
            {
              path: "registry/demo/eip712.json",
              encodeTypeHashes: [ENCODE_TYPE_HASH],
            },
          ],
        },
      },
    };
    const responses = new Map<string, unknown>([
      [
        "https://raw.githubusercontent.com/ethereum/clear-signing-erc7730-registry/master/registry/demo/calldata.json",
        mkCalldata("../../specs/v2.json"),
      ],
      [
        "https://raw.githubusercontent.com/ethereum/clear-signing-erc7730-registry/master/specs/v2.json",
        { version: "2.1.0" },
      ],
      [
        "https://raw.githubusercontent.com/ethereum/clear-signing-erc7730-registry/master/registry/demo/eip712.json",
        mkTypedData(
          "https://github.com/LedgerHQ/clear-signing-erc7730-registry/blob/master/specs/v1.json",
        ),
      ],
      [
        "https://raw.githubusercontent.com/LedgerHQ/clear-signing-erc7730-registry/master/specs/v1.json",
        { version: "1.0.0" },
      ],
    ]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        return responses.has(url)
          ? new Response(JSON.stringify(responses.get(url)), { status: 200 })
          : new Response("Not Found", { status: 404 });
      }),
    );
    expect(
      (
        await format(
          { chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA },
          { descriptorResolverOptions: { type: "github", index } },
        )
      ).intent,
    ).toBe("Send");
    expect(
      "warning" in
        (await resolveTypedDataDescriptor(TYPED_DATA, {
          type: "github",
          index,
        })),
    ).toBe(true);

    const tmp = mkdtempSync(join(tmpdir(), "cs-akribeia-fs-"));
    try {
      mkdirSync(join(tmp, "specs"), { recursive: true });
      mkdirSync(join(tmp, "registry", "demo"), { recursive: true });
      writeFileSync(join(tmp, "specs", "v2.json"), '{"version":"2.1.0"}');
      writeFileSync(
        join(tmp, "registry", "demo", "ok.json"),
        JSON.stringify(mkCalldata("../../specs/v2.json")),
      );
      const fsRes = await format(
        { chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA },
        {
          descriptorResolverOptions: {
            type: "custom",
            resolver: createFilesystemResolver({
              descriptorDirectory: tmp,
              index: {
                calldataIndex: {
                  [`eip155:${CHAIN_ID}:${CONTRACT.toLowerCase()}`]:
                    "registry/demo/ok.json",
                },
                typedDataIndex: {},
              },
            }),
          },
        },
      );
      expect(fsRes.intent).toBe("Send");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    const tt = await format(
      { chainId: CHAIN_ID, to: CONTRACT, data: CALLDATA },
      {
        descriptorResolverOptions: {
          type: "github",
          index: { calldataIndex: {}, typedDataIndex: {} },
          trustedTokens: { [CHAIN_ID]: { [CONTRACT.toLowerCase()]: "erc20" } },
        },
      },
    );
    expect(tt.intent).toBe("Send");
  });
});
