import { buildCalldata } from "../../src/builder.js";
import type { InputModel } from "../../src/builder.types.js";
import { formatCalldata } from "../../src/calldata.js";
import type {
  Descriptor,
  DisplayField,
  DisplayFieldGroup,
  DisplayModel,
  ExternalDataProvider,
  Transaction,
} from "../../src/types.js";
import { isFieldGroup } from "../../src/utils.js";

export const A = "0x1111111111111111111111111111111111111111";
export const B = "0x2222222222222222222222222222222222222222";
export const CONTRACT = "0x9999999999999999999999999999999999999999";

/** ABI-encode a call to `signature` (with parameter names). */
export function call(
  signature: string,
  values: Record<string, unknown>,
): string {
  const result = buildCalldata({ signature } as InputModel, values);
  if ("errors" in result) throw new Error(JSON.stringify(result.errors));
  return result.data;
}

/** ABI-encode a parameter list without the selector, like `abi.encode`. */
export function abi(params: string, values: Record<string, unknown>): string {
  return "0x" + call(`f(${params})`, values).slice(10);
}

/** Concatenate hex strings, like `abi.encodePacked` of byte strings. */
export function packed(...parts: string[]): string {
  return "0x" + parts.map((p) => p.replace(/^0x/, "")).join("");
}

export function uint(value: number | bigint, bytes: number): string {
  return (
    "0x" +
    BigInt(value)
      .toString(16)
      .padStart(bytes * 2, "0")
  );
}

export function descriptor(
  address: string,
  formats: Record<string, unknown>,
  metadata: Record<string, unknown> = {},
): Descriptor {
  return {
    context: { contract: { deployments: [{ chainId: 1, address }] } },
    metadata,
    display: { formats },
  } as Descriptor;
}

/** Format a transaction against a set of descriptors, following nested calls. */
export function formatWith(
  descriptors: Descriptor[],
  tx: Partial<Transaction> & { data: string },
  provider?: ExternalDataProvider,
  codeAddress?: string,
  sender: string | null = tx.from ?? null,
): Promise<DisplayModel> {
  const full: Transaction = { chainId: 1, to: CONTRACT, ...tx };
  const callee = codeAddress ?? full.to;
  const found = descriptors.find((d) =>
    d.context?.contract?.deployments?.some(
      (x) => x.address?.toLowerCase() === callee.toLowerCase(),
    ),
  );
  if (!found) {
    return Promise.resolve({
      warnings: [{ code: "NO_DESCRIPTOR", message: callee }],
    });
  }
  return formatCalldata(
    full,
    found,
    provider,
    (inner, code) => formatWith(descriptors, inner, provider, code, sender),
    callee,
    sender,
  );
}

/** Flatten a display model into indented `label: value` lines. */
export function rows(model: DisplayModel): string[] {
  const out: string[] = [];
  const walk = (
    fields: (DisplayField | DisplayFieldGroup)[],
    depth: number,
  ): void => {
    for (const f of fields) {
      const pad = "  ".repeat(depth);
      if (f.separator) out.push(`${pad}-- ${f.separator}`);
      if (isFieldGroup(f)) {
        const head = [f.label, f.intent && `(${f.intent})`]
          .filter(Boolean)
          .join(" ");
        out.push(`${pad}[${head}]`);
        walk(f.fields, depth + 1);
        continue;
      }
      out.push(`${pad}${f.label}: ${f.value}`);
      const inner = f.embeddedCalldata;
      if (inner) {
        const { display, operation } = inner;
        if (operation) out.push(`${pad}  <${operation}>`);
        if (display.intent) out.push(`${pad}  <${String(display.intent)}>`);
        for (const w of display.warnings ?? []) {
          out.push(`${pad}  !${w.code}`);
        }
        walk(display.fields ?? [], depth + 1);
      }
    }
  };
  walk(model.fields ?? [], 0);
  return out;
}

export function codes(model: DisplayModel): string[] {
  return (model.warnings ?? []).map((w) => w.code);
}
