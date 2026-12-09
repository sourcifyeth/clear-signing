import { readFileSync } from "node:fs";
import { join, parse, sep } from "node:path";
import { describe, expect, it } from "vitest";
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
});
