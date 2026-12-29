/// <reference types="node" />

/**
 * Node-only entry point for loading ERC-7730 descriptors from a local
 * filesystem directory of JSON files.
 *
 * @example
 * ```typescript
 * import { format } from "@ethereum-sourcify/clear-signing";
 * import { createFilesystemResolver } from "@ethereum-sourcify/clear-signing/filesystem";
 *
 * const resolver = createFilesystemResolver({
 *   index,
 *   descriptorDirectory: "./descriptors",
 * });
 *
 * const result = await format(tx, { descriptorResolverOptions: resolver });
 * ```
 *
 * Lives in a separate entry point so the main bundle stays isomorphic —
 * consumers that only use the GitHub resolver never pull `node:fs/promises`
 * or `node:path` into their browser bundle.
 */

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { attestationPathForDescriptor } from "./attestations.js";
import { fetchSchemaFile, isHttpUrl } from "./github-registry-client.js";
import type {
  Descriptor,
  DescriptorResolver,
  OffchainAttestation,
  RegistryIndex,
} from "./types.js";

export type { DescriptorResolver };

/**
 * Input to {@link createFilesystemResolver}. Describes a directory of
 * descriptor JSON files plus the matching {@link RegistryIndex}.
 */
export type FilesystemResolverOptions = {
  index: RegistryIndex;
  /**
   * Non-empty filesystem root that descriptor paths in `index` are resolved
   * against via `path.join(descriptorDirectory, path)`. Pass `"."` for the
   * current working directory; passing `""` throws so an unset config value
   * (e.g. `process.env.DESCRIPTORS_DIR ?? ""`) does not silently fall back
   * to `process.cwd()`. If a descriptor's `includes` chain reaches outside its
   * own directory (e.g. `../../ercs/shared.json`), the index entries must be
   * stored with enough leading directory segments to absorb the `..` traversal
   * — see the contract on {@link RegistryIndex.calldataIndex}.
   */
  descriptorDirectory: string;
};

/**
 * Build a {@link DescriptorResolver} that reads descriptor JSON files from a
 * local filesystem directory. The returned resolver is passed to
 * `FormatOptions.descriptorResolverOptions`.
 */
export function createFilesystemResolver(
  options: FilesystemResolverOptions,
): DescriptorResolver {
  if (options.descriptorDirectory === "") {
    throw new Error(
      'descriptorDirectory must be a non-empty path (use "." for the current working directory)',
    );
  }

  return {
    index: options.index,
    fetchDescriptor: async (path) => {
      const filePath = join(options.descriptorDirectory, path);
      const content = await readFile(filePath, "utf-8");
      return JSON.parse(content) as Descriptor;
    },
    fetchAttestation: async (path, attester) => {
      const filePath = join(
        options.descriptorDirectory,
        attestationPathForDescriptor(path, attester),
      );
      let content: string;
      try {
        content = await readFile(filePath, "utf-8");
      } catch (error) {
        // A missing sigs/ file means the attester published no attestation.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      return JSON.parse(content) as OffchainAttestation;
    },
    fetchSchema: async (schemaRef, descriptorPath) => {
      if (isHttpUrl(schemaRef)) {
        return fetchSchemaFile(schemaRef);
      }
      const schemaFullPath = join(
        dirname(join(options.descriptorDirectory, descriptorPath)),
        schemaRef,
      );
      const content = await readFile(schemaFullPath, "utf-8");
      return JSON.parse(content) as unknown;
    },
  };
}
