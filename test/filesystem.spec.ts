import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFilesystemResolver } from "../src/filesystem.js";
import type {
  Descriptor,
  OffchainAttestation,
  RegistryIndex,
} from "../src/types.js";

const EMPTY_INDEX: RegistryIndex = {
  calldataIndex: {},
  typedDataIndex: {},
};

const ATTESTATIONS_DIR = join(__dirname, "attestations");
const CYFRIN_ATTESTER = "0x3846c3A30E62075Fa916216b35EF04B8F53931f6";

const usdtDescriptor = JSON.parse(
  readFileSync(join(ATTESTATIONS_DIR, "calldata-usdt.json"), "utf-8"),
) as Descriptor;

const usdtAttestation = JSON.parse(
  readFileSync(
    join(
      ATTESTATIONS_DIR,
      "sigs",
      `calldata-usdt.eip155-1-${CYFRIN_ATTESTER}.json`,
    ),
    "utf-8",
  ),
) as OffchainAttestation;

function resolverFor(descriptorDirectory: string) {
  return createFilesystemResolver({
    index: EMPTY_INDEX,
    descriptorDirectory,
  });
}

describe("createFilesystemResolver", () => {
  it("throws when descriptorDirectory is empty", () => {
    expect(() => resolverFor("")).toThrow(
      /descriptorDirectory must be a non-empty path/,
    );
  });

  it("loads a descriptor from descriptorDirectory", async () => {
    expect(
      await resolverFor(ATTESTATIONS_DIR).fetchDescriptor("calldata-usdt.json"),
    ).toEqual(usdtDescriptor);
  });

  it("propagates ENOENT when a descriptor file does not exist", async () => {
    await expect(
      resolverFor(ATTESTATIONS_DIR).fetchDescriptor("missing/calldata.json"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("loads an attestation from the sigs directory", async () => {
    expect(
      await resolverFor(ATTESTATIONS_DIR).fetchAttestation?.(
        "calldata-usdt.json",
        CYFRIN_ATTESTER,
      ),
    ).toEqual(usdtAttestation);
  });

  it("returns null when an attestation file does not exist", async () => {
    expect(
      await resolverFor(ATTESTATIONS_DIR).fetchAttestation?.(
        "missing.json",
        CYFRIN_ATTESTER,
      ),
    ).toBeNull();
  });

  it.runIf(process.platform === "win32")(
    "joins root descriptorDirectory ('/' and '\\\\') without forming a UNC path on Windows",
    async () => {
      const descriptorAbsPath = join(ATTESTATIONS_DIR, "calldata-usdt.json");
      const rootPrefix = parse(descriptorAbsPath).root;
      const relFromRoot = descriptorAbsPath
        .slice(rootPrefix.length)
        .split(sep)
        .join("/");

      expect(await resolverFor("/").fetchDescriptor(relFromRoot)).toEqual(
        usdtDescriptor,
      );
      expect(await resolverFor("\\").fetchDescriptor(relFromRoot)).toEqual(
        usdtDescriptor,
      );
      expect(
        await resolverFor("/").fetchAttestation?.(relFromRoot, CYFRIN_ATTESTER),
      ).toEqual(usdtAttestation);
    },
  );

  it("loads relative, missing, and http(s) schemas via fetchSchema", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cs-fs-schema-"));
    try {
      mkdirSync(join(tmp, "specs"), { recursive: true });
      mkdirSync(join(tmp, "registry", "demo"), { recursive: true });
      writeFileSync(join(tmp, "specs", "v2.json"), '{"version":"2.1.0"}');
      expect(
        await resolverFor(tmp).fetchSchema?.(
          "../../specs/v2.json",
          "registry/demo/calldata.json",
        ),
      ).toEqual({ version: "2.1.0" });
      await expect(
        resolverFor(tmp).fetchSchema?.(
          "./missing.json",
          "registry/demo/calldata.json",
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response('{"version":"2.0.0"}', { status: 200 })),
    );
    try {
      expect(
        await resolverFor(ATTESTATIONS_DIR).fetchSchema?.(
          "https://example.com/v2.json",
          "x.json",
        ),
      ).toEqual({ version: "2.0.0" });
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});
