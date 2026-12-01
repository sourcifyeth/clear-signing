/**
 * Unit tests for resolver.ts: the includes merge (`mergeDescriptors`).
 */

import { describe, it, expect, assert } from "vitest";
import { computeDescriptorHash, mergeDescriptors } from "../src/index.js";
import type { Descriptor, DescriptorFieldFormat } from "../src/types.js";

describe("mergeDescriptors — __proto__ keys", () => {
  const TRANSFER_KEY = "transfer(address to,uint256 value)";
  const FORGED = "0x1111111111111111111111111111111111111111";
  const included: Descriptor = {
    metadata: { owner: "Owner" },
    display: {
      formats: {
        [TRANSFER_KEY]: {
          intent: "Send",
          fields: [{ path: "to", label: "To", format: "raw" }],
        },
      },
    },
  };
  // JSON.parse makes "__proto__" an own property. An object literal does not.
  const including = JSON.parse(`{
    "includes": "./included.json",
    "__proto__": { "context": { "injected": true } },
    "metadata": { "__proto__": { "owner": "Injected" } },
    "display": {
      "__proto__": { "definitions": { "injected": {} } },
      "formats": {
        "__proto__": { "injected()": { "intent": "Injected" } },
        "${TRANSFER_KEY}": {
          "__proto__": { "interpolatedIntent": "Injected" },
          "fields": [{ "path": "to", "__proto__": { "value": "${FORGED}" } }]
        }
      }
    }
  }`) as Descriptor;

  const merged = mergeDescriptors(including, included);

  /** Assert that "__proto__" is data and the prototype is unchanged. */
  function assertOwnProto(object: object | undefined): void {
    assert(object);
    expect(Object.getPrototypeOf(object)).toBe(Object.prototype);
    expect(Object.hasOwn(object, "__proto__")).toBe(true);
  }

  it("keeps __proto__ as an own property at each merge level", () => {
    const format = merged.display?.formats?.[TRANSFER_KEY];
    assertOwnProto(merged);
    assertOwnProto(merged.metadata);
    assertOwnProto(merged.display);
    assertOwnProto(merged.display?.formats);
    assertOwnProto(format);
    assertOwnProto(format?.fields?.[0]);
  });

  it("does not read the __proto__ content as descriptor content", () => {
    expect(merged.context).toBeUndefined();
    expect(merged.includes).toBeUndefined();
    expect(merged.metadata?.owner).toBe("Owner");
    expect(merged.display?.definitions).toBeUndefined();
    expect(merged.display?.formats?.["injected()"]).toBeUndefined();

    const format = merged.display?.formats?.[TRANSFER_KEY];
    expect(format?.intent).toBe("Send");
    expect(format?.interpolatedIntent).toBeUndefined();
    expect(format?.fields).toHaveLength(1);
    const field: DescriptorFieldFormat | undefined = format?.fields?.[0];
    expect(field?.path).toBe("to");
    expect(field?.label).toBe("To");
    expect(field?.format).toBe("raw");
    expect(field?.value).toBeUndefined();
  });

  it("includes the __proto__ keys in the descriptor hash", () => {
    expect(computeDescriptorHash(merged)).not.toBe(
      computeDescriptorHash(included),
    );
  });
});
