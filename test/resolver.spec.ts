/**
 * Unit tests for resolver.ts: the includes merge (`mergeDescriptors`) and the
 * check for JSON numbers outside the safe integer range.
 */

import { describe, it, expect, assert } from "vitest";
import {
  computeDescriptorHash,
  format,
  isFieldGroup,
  mergeDescriptors,
  resolveCalldataDescriptor,
} from "../src/index.js";
import type {
  Descriptor,
  DescriptorFieldFormat,
  FormatOptions,
} from "../src/types.js";
import { bytesToHex, selectorForSignature } from "../src/utils.js";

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

describe("JSON numbers outside the safe integer range", () => {
  const CONTRACT = "0x00112233445566778899aabbccddeeff00112233";
  const KEY = "approve(address spender,uint256 value)";
  const MAX_UINT256 =
    "115792089237316195423570985008687907853269984665640564039457584007913129639935";
  const UNSAFE_PATH = `$.display.formats.${KEY}.fields[1].visible.ifNotIn[0]`;

  /** Build a descriptor as a JSON parser gives it, with one `ifNotIn` entry. */
  function descriptorWithCandidate(candidateJson: string): Descriptor {
    return JSON.parse(`{
      "context": { "contract": { "deployments": [{ "chainId": 1, "address": "${CONTRACT}" }] } },
      "display": { "formats": { "${KEY}": {
        "intent": "Approve",
        "fields": [
          { "path": "spender", "label": "Spender", "format": "raw" },
          { "path": "value", "label": "Amount", "format": "raw",
            "visible": { "ifNotIn": [${candidateJson}] } }
        ]
      } } }
    }`) as Descriptor;
  }

  function optionsFor(files: Record<string, Descriptor>): FormatOptions {
    return {
      descriptorResolverOptions: {
        type: "custom",
        resolver: {
          index: {
            calldataIndex: { [`eip155:1:${CONTRACT}`]: "main.json" },
            typedDataIndex: {},
          },
          fetchDescriptor: (path) => Promise.resolve(files[path]),
        },
      },
    };
  }

  const approveMax =
    bytesToHex(selectorForSignature("approve(address,uint256)")) +
    "0".repeat(24) +
    "1234567890abcdef1234567890abcdef12345678" +
    "f".repeat(64);

  it("rejects a descriptor with a number above 2^53 - 1", async () => {
    const options = optionsFor({
      "main.json": descriptorWithCandidate(MAX_UINT256),
    });

    const result = await resolveCalldataDescriptor(
      1,
      CONTRACT,
      options.descriptorResolverOptions,
    );

    assert("warning" in result);
    expect(result.warning.code).toBe("INVALID_DESCRIPTOR");
    expect(result.warning.message).toBe(
      `Descriptor 'main.json' has a number outside the safe integer range at '${UNSAFE_PATH}'. Write a large integer as a string.`,
    );
  });

  it("rejects a number below -(2^53 - 1) and a number in an included file", async () => {
    const negative = await resolveCalldataDescriptor(
      1,
      CONTRACT,
      optionsFor({ "main.json": descriptorWithCandidate("-9007199254740992") })
        .descriptorResolverOptions,
    );
    assert("warning" in negative);
    expect(negative.warning.code).toBe("INVALID_DESCRIPTOR");

    const included = await resolveCalldataDescriptor(
      1,
      CONTRACT,
      optionsFor({
        "main.json": { includes: "./common.json" },
        "common.json": descriptorWithCandidate(MAX_UINT256),
      }).descriptorResolverOptions,
    );
    assert("warning" in included);
    expect(included.warning.code).toBe("INVALID_DESCRIPTOR");
    expect(included.warning.message).toContain(`'${UNSAFE_PATH}'`);
  });

  it("accepts the safe range limits, a fraction and a large integer string", async () => {
    for (const candidate of [
      "9007199254740991",
      "-9007199254740991",
      "1.5",
      `"${MAX_UINT256}"`,
    ]) {
      const descriptor = descriptorWithCandidate(candidate);
      const result = await resolveCalldataDescriptor(
        1,
        CONTRACT,
        optionsFor({ "main.json": descriptor }).descriptorResolverOptions,
      );
      assert("descriptor" in result);
      expect(result.descriptor).toBe(descriptor);
    }
  });

  it("format() gives the raw calldata fallback for a rejected descriptor", async () => {
    const result = await format(
      { chainId: 1, to: CONTRACT, data: approveMax },
      optionsFor({ "main.json": descriptorWithCandidate(MAX_UINT256) }),
    );

    expect(result.intent).toBeUndefined();
    expect(result.interpolatedIntent).toBeUndefined();
    expect(result.fields).toBeUndefined();
    expect(result.metadata).toBeUndefined();
    expect(result.rawCalldataFallback).toEqual({
      selector: "0x095ea7b3",
      args: [
        `${"0".repeat(24)}1234567890abcdef1234567890abcdef12345678`,
        "f".repeat(64),
      ],
    });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings?.[0].code).toBe("INVALID_DESCRIPTOR");
  });

  it("format() hides the max uint256 when the rule is a string", async () => {
    const result = await format(
      { chainId: 1, to: CONTRACT, data: approveMax },
      optionsFor({
        "main.json": descriptorWithCandidate(`"${MAX_UINT256}"`),
      }),
    );

    expect(result.intent).toBe("Approve");
    expect(result.rawCalldataFallback).toBeUndefined();
    expect(result.warnings).toBeUndefined();
    assert(result.fields);
    expect(result.fields).toHaveLength(1);
    const field = result.fields[0];
    assert(!isFieldGroup(field));
    expect(field.label).toBe("Spender");
    expect(field.value).toBe("0x1234567890AbcdEF1234567890aBcdef12345678");
  });
});
