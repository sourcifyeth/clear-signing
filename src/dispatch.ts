/** A `switch` in place of `intent`/`fields`: pick what the call displays. */

import type {
  DescriptorFormatSpec,
  DescriptorInteraction,
  DescriptorSwitch,
} from "./types.js";
import type { FieldContext } from "./fields.js";
import { childContext } from "./fields.js";
import { matchCase } from "./extended.js";
import { invalidDescriptor } from "./errors.js";

const MAX_DEPTH = 8;

export function resolveEffectiveSpec(
  spec: DescriptorFormatSpec,
  ctx: FieldContext,
): DescriptorFormatSpec {
  const root = childContext(ctx, {});
  let current = spec;
  for (let depth = 0; current.switch; depth++) {
    if (depth > MAX_DEPTH) invalidDescriptor("switch is nested too deeply");
    const dispatch: DescriptorSwitch = current.switch;
    const { expression } = dispatch;
    if (typeof expression === "object" && "mask" in expression) {
      invalidDescriptor("A top-level switch cannot use mask");
    }
    const found = matchCase(dispatch, "@.data", root).found as Record<
      string,
      unknown
    >;
    current = found.interaction
      ? {
          fields: [{ interaction: found.interaction as DescriptorInteraction }],
        }
      : (found as DescriptorFormatSpec);
  }
  return current;
}
