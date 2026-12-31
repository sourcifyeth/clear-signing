/** Loads the descriptors and formats real transactions against them. */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Descriptor,
  DisplayField,
  DisplayFieldGroup,
  DisplayModel,
  ExternalDataProvider,
} from "../../src/types.js";
import { isFieldGroup } from "../../src/utils.js";
import { formatWith } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));

export interface CorpusTx {
  hash: string;
  chainId: number;
  from: string;
  to: string;
  value: string;
  data: string;
}

/**
 * `list` with the descriptor of `implementation` also bound to `account`. A
 * wallet finds the implementation in the code or the storage of the account.
 */
export function withAccount(
  list: Descriptor[],
  account: string,
  implementation: string,
): Descriptor[] {
  return list.map((d) => {
    const deployments = d.context?.contract?.deployments ?? [];
    const chainId = deployments.find(
      (x) => x.address?.toLowerCase() === implementation.toLowerCase(),
    )?.chainId;
    if (chainId === undefined) return d;
    const bound = [...deployments, { chainId, address: account }];
    return { ...d, context: { contract: { deployments: bound } } };
  });
}

/** The accounts of the fixtures and the implementation that each one runs. */
const accounts: Record<string, string> = JSON.parse(
  readFileSync(join(here, "fixtures", "accounts.json"), "utf8"),
);

const SAFE = "0x41675C099F32341bf84BFc5382aF534df5C7461a";

export const descriptors: Descriptor[] = Object.entries(accounts).reduce(
  (list, [account, implementation]) =>
    withAccount(list, account, implementation),
  readdirSync(join(here, "descriptors"))
    .filter((f) => f.endsWith(".json"))
    .map(
      (f) =>
        JSON.parse(
          readFileSync(join(here, "descriptors", f), "utf8"),
        ) as Descriptor,
    ),
);

function descriptorsFor(tx: CorpusTx): Descriptor[] {
  return isSafeTx(tx) ? withAccount(descriptors, tx.to, SAFE) : descriptors;
}

export function formatTx(
  tx: CorpusTx,
  provider?: ExternalDataProvider,
): Promise<DisplayModel> {
  return formatWith(
    descriptorsFor(tx),
    {
      chainId: tx.chainId,
      to: tx.to,
      from: tx.from,
      value: BigInt(tx.value),
      data: tx.data,
    },
    provider,
  );
}

export function isSafeTx(tx: CorpusTx): boolean {
  return tx.data.startsWith("0x6a761202");
}

/**
 * Every problem in a display model, nested calls included. A nested call to a
 * contract without a descriptor here is expected and not counted.
 * `safe` is the (lower-case) address of the Safe that was called.
 */
export function problems(model: DisplayModel, safe?: string): string[] {
  const out = (model.warnings ?? []).map((w) => `${w.code}: ${w.message}`);
  const walk = (fields: (DisplayField | DisplayFieldGroup)[]): void => {
    for (const f of fields) {
      if (isFieldGroup(f)) {
        walk(f.fields);
        continue;
      }
      // UNKNOWN_*: no wallet data provider in these runs.
      if (f.warning && !f.warning.code.startsWith("UNKNOWN_")) {
        out.push(`field ${f.label}: ${f.warning.code}`);
      }
      const inner = f.embeddedCalldata?.display;
      // A batch may call a Safe function other than execTransaction.
      const otherSafeCall =
        inner?.warnings?.[0]?.code === "NO_FORMAT_MATCH" &&
        f.embeddedCalldata?.callee?.toLowerCase() === safe;
      if (
        inner &&
        inner.warnings?.[0]?.code !== "NO_DESCRIPTOR" &&
        !otherSafeCall
      ) {
        out.push(...problems(inner, safe).map((p) => `in ${f.label}: ${p}`));
      }
    }
  };
  walk(model.fields ?? []);
  return out;
}
