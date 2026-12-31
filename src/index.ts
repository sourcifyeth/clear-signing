/**
 * Ethereum clear signing library for human-readable transaction previews.
 *
 * @example
 * ```typescript
 * import { format, formatTypedData } from '@ethereum-sourcify/clear-signing';
 *
 * // Format a transaction
 * const result = await format({ chainId: 1, to: '0xdAC17F958D2ee523a2206206994597C13D831ec7', data: '0x095ea7b3...' });
 * console.log(result.intent);
 * console.log(result.fields);
 *
 * // Format EIP-712 typed data
 * const result2 = await formatTypedData({ account: '0x...', domain: { ... }, types: { ... }, primaryType: '...', message: { ... } });
 * console.log(result2.intent);
 * ```
 */

import {
  resolveCalldataDescriptor,
  resolveTypedDataDescriptor,
} from "./resolver.js";
import {
  formatCalldata,
  parseCalldataHex,
  rawPreviewFromCalldata,
} from "./calldata.js";
import {
  computeEncodeType,
  extractPrimaryType,
  formatEip712,
} from "./eip712.js";
import { parseChainId, warn } from "./utils.js";
import type {
  DisplayModel,
  FormatOptions,
  FormatCalldata,
  Transaction,
  TypedData,
  BatchDisplayModel,
  Eip5792Batch,
  Warning,
  Descriptor,
} from "./types.js";

export type * from "./types.js";
export {
  createGitHubRegistryIndex,
  fetchPrebuiltRegistryIndex,
} from "./github-registry-index.js";
export { isFieldGroup } from "./utils.js";
export {
  resolveCalldataDescriptor,
  resolveTypedDataDescriptor,
  mergeDescriptors,
} from "./resolver.js";
export {
  attestationPathForDescriptor,
  computeDescriptorHash,
} from "./attestations.js";

/** EIP-712 utility helpers. */
export const eip712 = {
  computeEncodeType,
  extractPrimaryType,
};

/**
 * Formats a single transaction's calldata into a human-readable {@link DisplayModel}.
 *
 * Resolves an ERC-7730 descriptor for the transaction's chain and contract address,
 * decodes the calldata according to the matched function signature, and renders
 * each field using the descriptor's display format rules. When no descriptor is
 * found, returns a {@link RawCalldataFallback} with the selector and raw ABI words.
 *
 * External data (token metadata, address names, etc.) is resolved via
 * {@link FormatOptions.externalDataProvider} when provided.
 */
export async function format(
  tx: Transaction,
  opts?: FormatOptions,
): Promise<DisplayModel> {
  return formatCall(tx, opts, tx.to, tx.from ?? null);
}

/**
 * `codeAddress` is the callee of a delegatecall, else `tx.to`. `sender` is the
 * account that sends the transaction or signs the message, null if not known.
 */
async function formatCall(
  tx: Transaction,
  opts: FormatOptions | undefined,
  codeAddress: string,
  sender: string | null,
): Promise<DisplayModel> {
  try {
    let descriptor: Descriptor;
    try {
      const result = await resolveCalldataDescriptor(
        tx.chainId,
        codeAddress,
        opts?.descriptorResolverOptions,
        opts?.externalDataProvider?.chainClient,
      );

      if ("warning" in result) {
        const parsed = parseCalldataHex(tx.data);
        if ("warning" in parsed) {
          return { warnings: [result.warning, parsed.warning] };
        }
        return {
          rawCalldataFallback: rawPreviewFromCalldata(
            parsed.selector,
            parsed.calldata,
          ),
          warnings: [result.warning],
        };
      } else {
        descriptor = result.descriptor;
      }
    } catch (error) {
      return {
        warnings: [
          warn(
            "DESCRIPTOR_FETCH_ERROR",
            `Failed to resolve descriptor for chain ${tx.chainId} and address ${codeAddress}: ${String(error)}`,
          ),
        ],
      };
    }

    const formatEmbeddedCalldata: FormatCalldata = (innerTx, innerCode) =>
      formatCall(innerTx, opts, innerCode ?? innerTx.to, sender);

    return await formatCalldata(
      tx,
      descriptor,
      opts?.externalDataProvider,
      formatEmbeddedCalldata,
      codeAddress,
      sender,
    );
  } catch (error) {
    return { warnings: [unexpectedErrorWarning(error)] };
  }
}

/**
 * Formats an EIP-5792 batch of calls into a {@link BatchDisplayModel}.
 *
 * Each call is formatted independently via {@link format}. Calls without
 * `data` (native value transfers) or without `to` (contract creations) cannot
 * be formatted and produce a per-call warning instead.
 *
 * The batch-level `interpolatedIntent` joins all individual intents with
 * " and " as specified by ERC-7730. When any call lacks an
 * `interpolatedIntent`, the batch-level intent is omitted and a
 * `BATCH_INTERPOLATION_INCOMPLETE` warning is emitted.
 *
 * The returned `callDisplays` array preserves the same order as `batch.calls`.
 */
export async function formatEip5792Batch(
  batch: Eip5792Batch,
  opts?: FormatOptions,
): Promise<BatchDisplayModel> {
  try {
    if (batch.calls.length === 0) {
      return {
        callDisplays: [],
        warnings: [warn("BATCH_EMPTY", "Batch contains no calls")],
      };
    }

    const callDisplays: DisplayModel[] = [];

    for (const call of batch.calls) {
      if (!call.data) {
        callDisplays.push({
          warnings: [
            warn(
              "BATCH_VALUE_TRANSFER",
              "Call has no data field — native value transfer cannot be formatted",
            ),
          ],
        });
        continue;
      }

      if (!call.to) {
        callDisplays.push({
          warnings: [
            warn(
              "BATCH_CONTRACT_CREATION",
              "Call has no to field — contract creation cannot be formatted",
            ),
          ],
        });
        continue;
      }

      const tx: Transaction = {
        chainId: batch.chainId,
        to: call.to,
        data: call.data,
        value: call.value,
        from: batch.from,
      };

      callDisplays.push(await format(tx, opts));
    }

    const intents = callDisplays.map((d) => d.interpolatedIntent);
    if (intents.every((i): i is string => !!i)) {
      return { interpolatedIntent: intents.join(" and "), callDisplays };
    }

    return {
      callDisplays,
      warnings: [
        warn(
          "BATCH_INTERPOLATION_INCOMPLETE",
          "Batch interpolatedIntent is not available because one or more calls could not be interpolated",
        ),
      ],
    };
  } catch (error) {
    return { callDisplays: [], warnings: [unexpectedErrorWarning(error)] };
  }
}

/**
 * Formats an EIP-712 typed data message into a human-readable {@link DisplayModel}.
 *
 * Resolves an ERC-7730 descriptor for the domain's chain and verifying contract,
 * matches the message's primary type against `display.formats` keys via `encodeType`,
 * and renders each field using the descriptor's display format rules. When no
 * descriptor is found, returns a `NO_DESCRIPTOR` warning.
 *
 * Currently requires both `chainId` and `verifyingContract` in the typed data domain.
 *
 * External data (token metadata, address names, etc.) is resolved via
 * {@link FormatOptions.externalDataProvider} when provided.
 */
export async function formatTypedData(
  typedData: TypedData,
  opts?: FormatOptions,
): Promise<DisplayModel> {
  try {
    const chainId = parseChainId(typedData.domain.chainId);
    const { verifyingContract } = typedData.domain;

    if (!chainId || !verifyingContract) {
      return {
        warnings: [
          warn(
            "UNSUPPORTED_DOMAIN",
            "Currently only works on EIP-712 messages with chainId and verifyingContract in the domain",
          ),
        ],
      };
    }

    let descriptor: Descriptor;
    try {
      const result = await resolveTypedDataDescriptor(
        typedData,
        opts?.descriptorResolverOptions,
        opts?.externalDataProvider?.chainClient,
      );
      if ("warning" in result) {
        return { warnings: [result.warning] };
      } else {
        descriptor = result.descriptor;
      }
    } catch (error) {
      return {
        warnings: [
          warn(
            "DESCRIPTOR_FETCH_ERROR",
            `Failed to resolve descriptor for chain ${chainId} and address ${verifyingContract}: ${String(error)}`,
          ),
        ],
      };
    }

    const formatEmbeddedCalldata: FormatCalldata = (innerTx, innerCode) =>
      formatCall(
        innerTx,
        opts,
        innerCode ?? innerTx.to,
        typedData.account ?? null,
      );

    return await formatEip712(
      typedData,
      descriptor,
      opts?.externalDataProvider,
      formatEmbeddedCalldata,
    );
  } catch (error) {
    return { warnings: [unexpectedErrorWarning(error)] };
  }
}

function unexpectedErrorWarning(error: unknown): Warning {
  return warn(
    "UNEXPECTED_LIB_ERROR",
    `Encountered an unexpected error in @ethereum-sourcify/clear-signing. Please report to the maintainers: ${String(error)}`,
  );
}
