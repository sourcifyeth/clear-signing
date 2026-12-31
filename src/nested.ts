/** Calls made by the described call: `calldata` fields and `interaction`. */

import type {
  DisplayField,
  EmbeddedCalldata,
  FormatCalldata,
  Transaction,
  Warning,
} from "./types.js";
import type { ResolvePath } from "./descriptor.js";
import { resolvedToAddress } from "./descriptor.js";
import { invalidForInput } from "./errors.js";
import type { Item } from "./fields.js";
import {
  bytesToHex,
  hexToBytes,
  isFieldGroup,
  normalizeAddress,
  toChecksumAddress,
  warn,
} from "./utils.js";

export interface NestedCall {
  chainId: number;
  callee: string;
  data: string;
  /** Not set if the descriptor does not say: it is then a `CALL`. */
  operation?: string;
  amount?: bigint;
  spender?: string;
}

function containerAddress(
  path: string,
  resolvePath: ResolvePath,
): string | undefined {
  const address = resolvedToAddress(resolvePath(path));
  return address && bytesToHex(address.bytes);
}

/**
 * The transaction as the callee's descriptor sees it. A delegatecall keeps the
 * container values of the calling descriptor. In a `CALL` the caller is the
 * contract that is called now. If the field names neither the operation nor a
 * spender, the caller is not known: descriptors written before 2.2.0 could not
 * say that a call is a delegatecall.
 */
function innerTransaction(
  call: NestedCall,
  resolvePath: ResolvePath,
): Transaction {
  const { chainId, data } = call;
  const self = containerAddress("@.to", resolvePath);
  if (call.operation === "DELEGATECALL") {
    const from = containerAddress("@.from", resolvePath);
    const value = resolvePath("@.value");
    return {
      chainId,
      data,
      to: self ?? invalidForInput("A delegatecall needs the address '@.to'"),
      ...(from && { from }),
      ...(value?.type === "uint" && { value: value.value }),
    };
  }
  const from = call.spender ?? (call.operation ? self : undefined);
  return {
    chainId,
    data,
    to: call.callee,
    ...(from && { from }),
    ...(call.amount !== undefined && { value: call.amount }),
  };
}

export async function formatNestedCall(
  call: NestedCall,
  resolvePath: ResolvePath,
  format: FormatCalldata | undefined,
): Promise<{ embedded: EmbeddedCalldata; warning?: Warning }> {
  const { callee, operation } = call;
  const tx = innerTransaction(call, resolvePath);
  const delegated = operation === "DELEGATECALL";
  const display = !format
    ? {}
    : await (delegated ? format(tx, callee) : format(tx));
  const embedded: EmbeddedCalldata = {
    display,
    callee: toChecksumAddress(hexToBytes(callee)),
    ...(operation && { operation }),
  };
  if (delegated && !sameAddress(callee, tx.to) && !display.fields) {
    return {
      embedded,
      warning: warn(
        "UNDESCRIBED_DELEGATECALL",
        `No descriptor allows the delegatecall to ${embedded.callee}. ` +
          "The wallet should reject signing.",
      ),
    };
  }
  return { embedded };
}

export function sameAddress(a: string, b: string): boolean {
  return normalizeAddress(a) === normalizeAddress(b);
}

/**
 * What must still be shown of rows that the descriptor hides: delegatecalls,
 * except those of a contract to itself.
 */
export function hiddenDelegatecalls(
  items: Item[],
  resolvePath: ResolvePath,
): DisplayField[] {
  const self = containerAddress("@.to", resolvePath);
  return items.flatMap((item) => {
    if (isFieldGroup(item)) {
      return hiddenDelegatecalls(item.fields, resolvePath);
    }
    const { operation, callee } = item.embeddedCalldata ?? {};
    if (operation !== "DELEGATECALL") return [];
    if (self && callee && sameAddress(callee, self)) return [];
    return [
      {
        ...item,
        warning:
          item.warning ??
          warn("HIDDEN_DELEGATECALL", "The descriptor hides this delegatecall"),
      },
    ];
  });
}
