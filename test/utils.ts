import { computeEncodeType, extractPrimaryType } from "../src/eip712.js";
import { createFilesystemResolver } from "../src/filesystem.js";
import type {
  ExternalDataProvider,
  FormatOptions,
  RegistryIndex,
  TypeMember,
} from "../src/types.js";
import {
  bigIntToBytes,
  bytesToHex,
  keccak256,
  utf8ToBytes,
} from "../src/utils.js";

/**
 * Compute the EIP-712 `encodeType` string for a primary type, throwing if
 * the primary type isn't declared in `types`.
 */
export function computeEncodeTypeOrThrow(
  primaryType: string,
  types: Record<string, TypeMember[]>,
): string {
  const encodeType = computeEncodeType(primaryType, types);
  if (!encodeType) {
    throw new Error(`Could not compute encodeType for ${primaryType}`);
  }
  return encodeType;
}

type CalldataDescriptorFileEntry = {
  chainId: number;
  address: string;
  file: string;
};

type Eip712DescriptorFileEntry = CalldataDescriptorFileEntry & {
  /**
   * EIP-712 `encodeType` strings the descriptor supports — these are the
   * keys of `display.formats` in the descriptor file. The helper extracts
   * each primary type and hashes the string to build the typed-data index.
   */
  encodeTypes: string[];
};

/**
 * Build FormatOptions backed by the filesystem resolver.
 * Useful for spec test cases where descriptor JSON files live alongside the test.
 */
export function buildFilesystemResolverOpts(
  descriptorDirectory: string,
  files: {
    calldataDescriptorFiles?: CalldataDescriptorFileEntry[];
    eip712DescriptorFiles?: Eip712DescriptorFileEntry[];
  },
  externalDataProvider?: ExternalDataProvider,
): FormatOptions {
  const index: RegistryIndex = {
    calldataIndex: {},
    typedDataIndex: {},
  };

  for (const { chainId, address, file } of files.calldataDescriptorFiles ??
    []) {
    index.calldataIndex[`eip155:${chainId}:${address.toLowerCase()}`] = file;
  }

  for (const {
    chainId,
    address,
    file,
    encodeTypes,
  } of files.eip712DescriptorFiles ?? []) {
    const caip = `eip155:${chainId}:${address.toLowerCase()}`;
    const byPrimaryType = (index.typedDataIndex[caip] ??= {});

    // Group encodeType hashes by primary type — a descriptor may declare
    // multiple format keys that share the same primary type.
    const hashesByPrimaryType = new Map<string, string[]>();
    for (const encodeTypeStr of encodeTypes) {
      const primaryType = extractPrimaryType(encodeTypeStr);
      if (!primaryType) continue;
      const hash = bytesToHex(keccak256(utf8ToBytes(encodeTypeStr)));
      const list = hashesByPrimaryType.get(primaryType) ?? [];
      list.push(hash);
      hashesByPrimaryType.set(primaryType, list);
    }

    for (const [primaryType, encodeTypeHashes] of hashesByPrimaryType) {
      const entries = (byPrimaryType[primaryType] ??= []);
      entries.push({ path: file, encodeTypeHashes });
    }
  }

  const fsResolver = createFilesystemResolver({ index, descriptorDirectory });
  const MOCK_V2_REFS = new Set([
    "./erc7730-v2.schema.json",
    "../specs/erc7730-v2.schema.json",
    "../../specs/erc7730-v2.schema.json",
    "https://github.com/LedgerHQ/clear-signing-erc7730-registry/blob/master/specs/erc7730-v2.schema.json",
  ]);

  return {
    descriptorResolverOptions: {
      type: "custom",
      resolver: {
        ...fsResolver,
        fetchSchema: async (schemaRef, descriptorPath) => {
          if (MOCK_V2_REFS.has(schemaRef)) {
            return { version: "2.1.0" };
          }
          if (fsResolver.fetchSchema) {
            return fsResolver.fetchSchema(schemaRef, descriptorPath);
          }
          throw new Error(`Unexpected schema ref: ${schemaRef}`);
        },
      },
    },
    externalDataProvider,
  };
}

/** Left-pad a hex string without 0x prefix to one 32-byte ABI word. */
export function pad32(hex: string): string {
  return hex.padStart(64, "0");
}

/** Encode an address as one 32-byte ABI word. */
export function padAddr(addr: string): string {
  return pad32(addr.toLowerCase().slice(2));
}

/** Encode a signed or unsigned integer as one two's-complement ABI word. */
export function padInt(n: bigint): string {
  return bytesToHex(bigIntToBytes(n)).slice(2);
}

/** Right-pad a hex string without 0x prefix to a multiple of 32 bytes. */
export function padRight32(hex: string): string {
  return hex.length % 64 === 0 ? hex : hex + "0".repeat(64 - (hex.length % 64));
}
