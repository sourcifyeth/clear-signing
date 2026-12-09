import { afterEach, assert, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse, sep } from "node:path";
import { createFilesystemResolver } from "../src/filesystem.js";
import { resolveCalldataDescriptor } from "../src/resolver.js";
import type { Descriptor, RegistryIndex } from "../src/types.js";

const EMPTY_INDEX: RegistryIndex = {
  calldataIndex: {},
  typedDataIndex: {},
};

const SAMPLE_DESCRIPTOR: Descriptor = {
  $schema: "../../specs/erc7730-v2.schema.json",
  metadata: {
    owner: "Sample",
  },
  display: {
    formats: {
      "ping()": {
        intent: "Ping",
      },
    },
  },
};

const ATTESTER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

describe.sequential("createFilesystemResolver", () => {
  const createdDirs: string[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "clear-signing-fs-"));
    createdDirs.push(dir);
    return dir;
  }

  async function writeJson(filePath: string, data: unknown): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, JSON.stringify(data), "utf-8");
  }

  function resolverFor(
    descriptorDirectory: string,
    index: RegistryIndex = EMPTY_INDEX,
  ) {
    return createFilesystemResolver({ index, descriptorDirectory });
  }

  async function withCwd<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const prevCwd = process.cwd();
    process.chdir(dir);
    try {
      return await fn();
    } finally {
      process.chdir(prevCwd);
    }
  }

  afterEach(async () => {
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it("loads descriptors with spaces and Unicode segments from absolute paths", async () => {
    const dir = await makeTempDir();
    await writeJson(
      join(dir, "dir with spaces", "café", "calldata.json"),
      SAMPLE_DESCRIPTOR,
    );

    expect(
      await resolverFor(dir).fetchDescriptor(
        "dir with spaces/café/calldata.json",
      ),
    ).toEqual(SAMPLE_DESCRIPTOR);
  });

  it("handles trailing platform separators on descriptorDirectory", async () => {
    const dir = await makeTempDir();
    await writeJson(join(dir, "nested", "calldata.json"), SAMPLE_DESCRIPTOR);

    const withTrailing = dir.endsWith(sep) ? dir : `${dir}${sep}`;
    expect(
      await resolverFor(withTrailing).fetchDescriptor("nested/calldata.json"),
    ).toEqual(SAMPLE_DESCRIPTOR);
  });

  it("resolves relative descriptorDirectory values including '.', './sub', and '' (cwd)", async () => {
    const dir = await makeTempDir();
    await writeJson(
      join(dir, "dir with spaces", "café", "calldata.json"),
      SAMPLE_DESCRIPTOR,
    );

    await withCwd(dir, async () => {
      for (const [rootDir, relPath] of [
        [".", "dir with spaces/café/calldata.json"],
        ["./dir with spaces", "café/calldata.json"],
        ["", "dir with spaces/café/calldata.json"],
      ] as const) {
        expect(await resolverFor(rootDir).fetchDescriptor(relPath)).toEqual(
          SAMPLE_DESCRIPTOR,
        );
      }
    });
  });

  it("resolves root descriptorDirectory ('/' and Windows '\\' / drive root) without UNC corruption", async () => {
    const dir = await makeTempDir();
    const targetFile = join(dir, "dir with spaces", "calldata.json");
    await writeJson(targetFile, SAMPLE_DESCRIPTOR);

    const parsedRoot = parse(targetFile).root;
    const relFromRoot = targetFile
      .slice(parsedRoot.length)
      .split(sep)
      .join("/");

    await withCwd(dir, async () => {
      const roots =
        process.platform === "win32" ? ["/", "\\", parsedRoot] : ["/"];
      for (const rootDir of roots) {
        expect(await resolverFor(rootDir).fetchDescriptor(relFromRoot)).toEqual(
          SAMPLE_DESCRIPTOR,
        );
      }
    });
  });

  it("loads attestations via join and returns null on ENOENT", async () => {
    const dir = await makeTempDir();
    const sampleAttestation = {
      sig: {
        version: 2,
        uid: "0x" + "11".repeat(32),
      },
    };
    await writeJson(
      join(
        dir,
        "dir with spaces",
        "sigs",
        `calldata.eip155-1-${ATTESTER}.json`,
      ),
      sampleAttestation,
    );

    const parsedRoot = parse(dir).root;
    const descriptorFromRoot = join(dir, "dir with spaces", "calldata.json")
      .slice(parsedRoot.length)
      .split(sep)
      .join("/");

    const absResolver = resolverFor(dir);
    expect(
      await absResolver.fetchAttestation?.(
        "dir with spaces/calldata.json",
        ATTESTER.toLowerCase(),
      ),
    ).toEqual(sampleAttestation);
    expect(
      await absResolver.fetchAttestation?.(
        "dir with spaces/missing.json",
        ATTESTER,
      ),
    ).toBeNull();

    await withCwd(dir, async () => {
      expect(
        await resolverFor("").fetchAttestation?.(
          "dir with spaces/calldata.json",
          ATTESTER,
        ),
      ).toEqual(sampleAttestation);

      expect(
        await resolverFor("/").fetchAttestation?.(descriptorFromRoot, ATTESTER),
      ).toEqual(sampleAttestation);
    });
  });

  it("propagates ENOENT when descriptor files or directories do not exist", async () => {
    const dir = await makeTempDir();
    await expect(
      resolverFor(dir).fetchDescriptor("missing-dir/calldata.json"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resolves includes chains through resolveCalldataDescriptor across path styles", async () => {
    const dir = await makeTempDir();
    const included: Descriptor = {
      metadata: {
        owner: "Demo Protocol",
      },
      display: {
        formats: {
          "ping()": {
            intent: "Ping",
          },
        },
      },
    };
    const mainDescriptor: Descriptor = {
      includes: "../../ercs/shared.json",
      context: {
        contract: {
          deployments: [
            {
              chainId: 1,
              address: "0x1111111111111111111111111111111111111111",
            },
          ],
        },
      },
      display: {
        formats: {
          "pong()": {
            intent: "Pong",
          },
        },
      },
    };

    await writeJson(join(dir, "ercs", "shared.json"), included);
    await writeJson(
      join(dir, "registry", "demo", "calldata-Demo.json"),
      mainDescriptor,
    );

    const index: RegistryIndex = {
      calldataIndex: {
        "eip155:1:0x1111111111111111111111111111111111111111":
          "registry/demo/calldata-Demo.json",
      },
      typedDataIndex: {},
    };

    const absResult = await resolveCalldataDescriptor(
      1,
      "0x1111111111111111111111111111111111111111",
      {
        type: "custom",
        resolver: resolverFor(dir, index),
      },
    );
    assert("descriptor" in absResult);
    expect(absResult.descriptor.metadata?.owner).toBe("Demo Protocol");
    expect(absResult.descriptor.includes).toBeUndefined();
    expect(Object.keys(absResult.descriptor.display?.formats ?? {})).toEqual([
      "ping()",
      "pong()",
    ]);

    await withCwd(dir, async () => {
      const cwdResult = await resolveCalldataDescriptor(
        1,
        "0x1111111111111111111111111111111111111111",
        {
          type: "custom",
          resolver: resolverFor("", index),
        },
      );
      assert("descriptor" in cwdResult);
      expect(cwdResult.descriptor.metadata?.owner).toBe("Demo Protocol");
    });
  });

  it("treats a leading-slash descriptor path as relative to descriptorDirectory", async () => {
    const dir = await makeTempDir();
    await writeJson(join(dir, "sample.json"), SAMPLE_DESCRIPTOR);

    expect(await resolverFor(dir).fetchDescriptor("/sample.json")).toEqual(
      SAMPLE_DESCRIPTOR,
    );
  });
});
