/**
 * Unit tests for the field processing pipeline (fields.ts).
 * Tests applyFieldFormats() with mocked resolvePath and getArrayLength
 * to verify field groups, iteration modes, separators, and slice handling.
 */

import { describe, it, expect, assert } from "vitest";
import {
  applyFieldFormats,
  applyByteSlice,
  bytesSliceToArgumentValue,
  bytesSliceToFieldType,
  parseByteSlice,
  parsePlaintextType,
} from "../src/fields.js";
import type { ArgumentValue, BaseResolvePath } from "../src/descriptor.js";
import { stripStructuredRootPrefix } from "../src/descriptor.js";
import type {
  DescriptorFieldEncryption,
  DescriptorFieldFormat,
  DescriptorFieldGroup,
  DescriptorFormatSpec,
  DescriptorMetadata,
  ExternalDataProvider,
} from "../src/types.js";
import { hexToBytes, isFieldGroup, toChecksumAddress } from "../src/utils.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a BaseResolvePath from a simple key→ArgumentValue map. */
function mapResolvePath(map: Record<string, ArgumentValue>): BaseResolvePath {
  return (path: string) => map[stripStructuredRootPrefix(path)];
}

/** Build a getArrayLength from a map of path→length. */
function mapArrayLength(map: Record<string, number>) {
  return (path: string) => map[path] ?? 0;
}

const UINT = (n: bigint): ArgumentValue => ({ type: "uint", value: n });
const ADDR = (hex: string): ArgumentValue => ({
  type: "address",
  bytes: hexToBytes(hex),
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("applyFieldFormats", () => {
  describe("single fields", () => {
    it("renders a simple raw uint field", async () => {
      const format: DescriptorFormatSpec = {
        fields: [{ path: "amount", label: "Amount", format: "raw" }],
      };
      const resolvePath = mapResolvePath({ amount: UINT(42n) });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
      );

      assert(!("warnings" in result));
      expect(result.fields).toHaveLength(1);
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.label).toBe("Amount");
      expect(field.value).toBe("42");
      expect(field.fieldType).toBe("uint");
      expect(field.format).toBe("raw");
    });

    it("skips fields with visible=never", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          { path: "amount", label: "Amount", format: "raw" },
          {
            path: "hidden",
            label: "Hidden",
            format: "raw",
            visible: "never",
          },
        ],
      };
      const resolvePath = mapResolvePath({
        amount: UINT(1n),
        hidden: UINT(2n),
      });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
      );

      assert(!("warnings" in result));
      expect(result.fields).toHaveLength(1);
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.label).toBe("Amount");
    });

    it("merges field with $ref definition", async () => {
      const definitions: Record<string, DescriptorFieldFormat> = {
        myDef: { label: "Defined Label", format: "raw" },
      };
      const format: DescriptorFormatSpec = {
        fields: [{ path: "value", $ref: "$.display.definitions.myDef" }],
      };
      const resolvePath = mapResolvePath({ value: UINT(99n) });

      const result = await applyFieldFormats(
        format,
        definitions,
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
      );

      assert(!("warnings" in result));
      expect(result.fields).toHaveLength(1);
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.label).toBe("Defined Label");
      expect(field.value).toBe("99");
    });

    it("field params override definition params", async () => {
      const definitions: Record<string, DescriptorFieldFormat> = {
        dateDef: {
          label: "Date",
          format: "date",
          params: { encoding: "timestamp" },
        },
      };
      const format: DescriptorFormatSpec = {
        fields: [
          {
            path: "ts",
            $ref: "$.display.definitions.dateDef",
            label: "Custom Date",
          },
        ],
      };
      const resolvePath = mapResolvePath({ ts: UINT(1700000000n) });

      const result = await applyFieldFormats(
        format,
        definitions,
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.label).toBe("Custom Date");
      expect(field.value).toContain("2023");
    });

    it("returns warning for missing field value", async () => {
      const format: DescriptorFormatSpec = {
        fields: [{ path: "missing", label: "Missing", format: "raw" }],
      };
      const resolvePath = mapResolvePath({});

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
      );

      assert("warnings" in result);
      expect(result.warnings[0].code).toBe("INVALID_DESCRIPTOR");
    });

    it("returns CONTAINER_MISSING_REQUIRED_PATH for missing container field", async () => {
      const format: DescriptorFormatSpec = {
        fields: [{ path: "@.from", label: "Sender", format: "raw" }],
      };
      const resolvePath = mapResolvePath({});

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
      );

      assert("warnings" in result);
      expect(result.warnings[0].code).toBe("CONTAINER_MISSING_REQUIRED_PATH");
      expect(result.warnings[0].message).toContain("@.from");
    });
  });

  describe("field group with group-level array path (pattern 1)", () => {
    it("iterates group over array elements", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            path: "items.[]",
            label: "Items",
            fields: [
              { path: "name", label: "Name", format: "raw" },
              { path: "value", label: "Value", format: "raw" },
            ],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({
        "items.[0].name": { type: "string", value: "Alice" },
        "items.[0].value": UINT(100n),
        "items.[1].name": { type: "string", value: "Bob" },
        "items.[1].value": UINT(200n),
      });
      const getArrayLength = mapArrayLength({ items: 2 });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        getArrayLength,
        1,
        undefined,
      );

      assert(!("warnings" in result));
      expect(result.fields).toHaveLength(1);

      const group = result.fields[0];
      assert(isFieldGroup(group));
      expect(group.label).toBe("Items");
      expect(group.fields).toHaveLength(4);
      expect(group.fields[0].label).toBe("Name");
      expect(group.fields[0].value).toBe("Alice");
      expect(group.fields[1].label).toBe("Value");
      expect(group.fields[1].value).toBe("100");
      expect(group.fields[2].label).toBe("Name");
      expect(group.fields[2].value).toBe("Bob");
      expect(group.fields[3].label).toBe("Value");
      expect(group.fields[3].value).toBe("200");
    });

    it("returns EMPTY_ARRAY warning for empty group array", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            path: "items.[]",
            label: "Items",
            fields: [{ path: "name", label: "Name", format: "raw" }],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({});
      const getArrayLength = mapArrayLength({ items: 0 });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        getArrayLength,
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const group = result.fields[0];
      assert(isFieldGroup(group));
      expect(group.fields).toHaveLength(0);
      assert(group.warning);
      expect(group.warning.code).toBe("EMPTY_ARRAY");
    });
  });

  describe("field group with child-level array paths (pattern 2)", () => {
    it("sequential mode: iterates each child array fully", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            label: "Group",
            iteration: "sequential",
            fields: [
              {
                path: "addrs.[]",
                label: "Address",
                format: "raw",
              },
              {
                path: "vals.[]",
                label: "Value",
                format: "raw",
              },
            ],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({
        "addrs.[0]": ADDR("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        "addrs.[1]": ADDR("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        "vals.[0]": UINT(10n),
        "vals.[1]": UINT(20n),
      });
      const getArrayLength = mapArrayLength({ addrs: 2, vals: 2 });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        getArrayLength,
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const group = result.fields[0];
      assert(isFieldGroup(group));
      // Sequential: addrs[0], addrs[1], vals[0], vals[1]
      expect(group.fields).toHaveLength(4);
      expect(group.fields[0].label).toBe("Address");
      expect(group.fields[1].label).toBe("Address");
      expect(group.fields[2].label).toBe("Value");
      expect(group.fields[3].label).toBe("Value");
    });

    it("bundled mode: interleaves array elements", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            label: "Group",
            iteration: "bundled",
            fields: [
              { path: "addrs.[]", label: "Address", format: "raw" },
              { path: "vals.[]", label: "Value", format: "raw" },
            ],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({
        "addrs.[0]": ADDR("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        "addrs.[1]": ADDR("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        "vals.[0]": UINT(10n),
        "vals.[1]": UINT(20n),
      });
      const getArrayLength = mapArrayLength({ addrs: 2, vals: 2 });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        getArrayLength,
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const group = result.fields[0];
      assert(isFieldGroup(group));
      // Bundled: addrs[0], vals[0], addrs[1], vals[1]
      expect(group.fields).toHaveLength(4);
      expect(group.fields[0].label).toBe("Address");
      expect(group.fields[1].label).toBe("Value");
      expect(group.fields[2].label).toBe("Address");
      expect(group.fields[3].label).toBe("Value");
    });

    it("bundled mode: returns error for mismatched array lengths", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            label: "Group",
            iteration: "bundled",
            fields: [
              { path: "addrs.[]", label: "Address", format: "raw" },
              { path: "vals.[]", label: "Value", format: "raw" },
            ],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({});
      const getArrayLength = mapArrayLength({ addrs: 2, vals: 3 });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        getArrayLength,
        1,
        undefined,
      );

      assert("warnings" in result);
      expect(result.warnings[0].code).toBe("BUNDLED_ARRAY_SIZE_MISMATCH");
    });

    it("bundled mode: returns warning for a field that is not an array", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            label: "Group",
            iteration: "bundled",
            fields: [
              { path: "token", label: "Token", format: "raw" },
              { path: "addrs.[]", label: "Address", format: "raw" },
              { path: "vals.[]", label: "Value", format: "raw" },
            ],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({
        token: ADDR("0xcccccccccccccccccccccccccccccccccccccccc"),
        "addrs.[0]": ADDR("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        "addrs.[1]": ADDR("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        "vals.[0]": UINT(10n),
        "vals.[1]": UINT(20n),
      });
      const getArrayLength = mapArrayLength({ addrs: 2, vals: 2 });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        getArrayLength,
        1,
        undefined,
      );

      assert("warnings" in result);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0].code).toBe("BUNDLED_GROUP_NON_ARRAY_FIELD");
      expect(result.warnings[0].message).toBe(
        "Field 'token' of a bundled group is not an array: every field of a bundled group must have a path with .[]",
      );
    });

    it("bundled mode: returns warning for a group with no array field", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            label: "Group",
            iteration: "bundled",
            fields: [{ path: "token", label: "Token", format: "raw" }],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({
        token: ADDR("0xcccccccccccccccccccccccccccccccccccccccc"),
      });
      const getArrayLength = mapArrayLength({});

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        getArrayLength,
        1,
        undefined,
      );

      assert("warnings" in result);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0].code).toBe("BUNDLED_GROUP_NON_ARRAY_FIELD");
    });

    it("bundled mode: accepts the full paths of the members of one struct array", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            label: "Payments",
            iteration: "bundled",
            fields: [
              { path: "payments.[].to", label: "To", format: "raw" },
              { path: "payments.[].amount", label: "Amount", format: "raw" },
            ],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({
        "payments.[0].to": ADDR("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        "payments.[0].amount": UINT(100n),
        "payments.[1].to": ADDR("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        "payments.[1].amount": UINT(50n),
      });
      const getArrayLength = mapArrayLength({ payments: 2 });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        getArrayLength,
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const group = result.fields[0];
      assert(isFieldGroup(group));
      expect(group.label).toBe("Payments");
      expect(group.fields.map((f) => [f.label, f.value])).toEqual([
        ["To", "0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa"],
        ["Amount", "100"],
        ["To", "0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB"],
        ["Amount", "50"],
      ]);
    });

    it("sequential mode: accepts a field that is not an array", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            label: "Group",
            iteration: "sequential",
            fields: [
              { path: "token", label: "Token", format: "raw" },
              { path: "addrs.[]", label: "Address", format: "raw" },
            ],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({
        token: ADDR("0xcccccccccccccccccccccccccccccccccccccccc"),
        "addrs.[0]": ADDR("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
      });
      const getArrayLength = mapArrayLength({ addrs: 1 });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        getArrayLength,
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const group = result.fields[0];
      assert(isFieldGroup(group));
      expect(group.fields.map((f) => f.label)).toEqual(["Token", "Address"]);
    });

    it("returns warning when a parameter array has different length than the field array", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            label: "Group",
            iteration: "sequential",
            fields: [
              {
                path: "amounts.[]",
                label: "Amount",
                format: "tokenAmount",
                params: { tokenPath: "tokens.[]" },
              },
            ],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({
        "amounts.[0]": UINT(100n),
        "amounts.[1]": UINT(200n),
        "tokens.[0]": ADDR("0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
        "tokens.[1]": ADDR("0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
        "tokens.[2]": ADDR("0xcccccccccccccccccccccccccccccccccccccccc"),
      });
      const getArrayLength = mapArrayLength({ amounts: 2, tokens: 3 });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        getArrayLength,
        1,
        undefined,
      );

      assert("warnings" in result);
      expect(result.warnings[0].code).toBe("PARAM_ARRAY_SIZE_MISMATCH");
    });
  });

  describe("separator handling", () => {
    it("exposes the separator as its own property and keeps rendered values clean", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            label: "Group",
            iteration: "sequential",
            fields: [
              {
                path: "vals.[]",
                label: "Value",
                format: "raw",
                separator: "Item {index}",
              },
            ],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({
        "vals.[0]": UINT(10n),
        "vals.[1]": UINT(20n),
      });
      const getArrayLength = mapArrayLength({ vals: 2 });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        getArrayLength,
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const group = result.fields[0];
      assert(isFieldGroup(group));
      expect(group.fields[0].value).toBe("10");
      expect(group.fields[0].separator).toBe("Item 0");
      expect(group.fields[1].value).toBe("20");
      expect(group.fields[1].separator).toBe("Item 1");
      expect(result.renderedValues.get("vals.[]")).toBe("10 and 20");
      expect(result.renderedValues.get("vals")).toBe("10 and 20");
    });
  });

  describe("byte slice paths (end-to-end via applyFieldFormats)", () => {
    it("resolves a byte slice on a uint256 field to extract an address for tokenPath", async () => {
      // srcToken is a uint256 where the last 20 bytes encode an address
      const srcTokenValue =
        0x000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48n;
      const format: DescriptorFormatSpec = {
        fields: [
          {
            path: "inputAmount",
            label: "Amount",
            format: "tokenAmount",
            params: { tokenPath: "srcToken.[-20:]" },
          },
        ],
      };
      const resolvePath = mapResolvePath({
        inputAmount: UINT(1000000n),
        srcToken: UINT(srcTokenValue),
      });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        {
          resolveToken: async (_chainId, addr) => {
            if (addr === "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48") {
              return { name: "USD Coin", symbol: "USDC", decimals: 6 };
            }
            return null;
          },
        },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("1 USDC");
    });

    it("resolves a byte slice to extract a uint timestamp via date format", async () => {
      // goodUntil.[-4:] → last 4 bytes as uint (timestamp)
      const goodUntilValue = BigInt(1700000000);
      const format: DescriptorFormatSpec = {
        fields: [
          {
            path: "goodUntil.[-4:]",
            label: "Expires",
            format: "date",
            params: { encoding: "timestamp" },
          },
        ],
      };
      const resolvePath = mapResolvePath({
        goodUntil: UINT(goodUntilValue),
      });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toContain("2023");
    });

    it("resolves byte range slice on bytes value with raw format", async () => {
      // data.[:1] → first byte, format=raw → bytes type
      const bytesData = new Uint8Array(64);
      bytesData[0] = 82; // 0x52
      const format: DescriptorFormatSpec = {
        fields: [
          {
            path: "data.[:1]",
            label: "Selector",
            format: "raw",
          },
        ],
      };
      const resolvePath = mapResolvePath({
        data: { type: "bytes", bytes: bytesData },
      });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      // raw format on bytes → hex rendering
      expect(field.value).toBe("0x52");
      expect(field.fieldType).toBe("bytes");
    });

    it("converts byte slice to address when field format is addressName", async () => {
      // beneficiaryAndApproveFlag.[-20:] with addressName format
      // uint256 with address in last 20 bytes
      const flagValue =
        0x000000000000000000000000d8da6bf26964af9d7eed9e03e53415d37aa96045n;
      const format: DescriptorFormatSpec = {
        fields: [
          {
            path: "flag.[-20:]",
            label: "Beneficiary",
            format: "addressName",
          },
        ],
      };
      const resolvePath = mapResolvePath({
        flag: UINT(flagValue),
      });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.fieldType).toBe("address");
      expect(field.format).toBe("addressName");
      // Falls back to checksum address with UNKNOWN_ADDRESS warning
      assert(field.warning);
      expect(field.warning.code).toBe("UNKNOWN_ADDRESS");
    });
  });

  describe("byte slice utility functions", () => {
    it("parseByteSlice parses negative start slice", () => {
      const result = parseByteSlice("srcToken.[-20:]");
      assert(result);
      expect(result.basePath).toBe("srcToken");
      expect(result.slice.start).toBe(-20);
      expect(result.slice.end).toBeUndefined();
    });

    it("parseByteSlice parses range slice", () => {
      const result = parseByteSlice("data.[292:324]");
      assert(result);
      expect(result.basePath).toBe("data");
      expect(result.slice.start).toBe(292);
      expect(result.slice.end).toBe(324);
    });

    it("parseByteSlice parses start-only slice", () => {
      const result = parseByteSlice("data.[:1]");
      assert(result);
      expect(result.basePath).toBe("data");
      expect(result.slice.start).toBeUndefined();
      expect(result.slice.end).toBe(1);
    });

    it("parseByteSlice returns null for array index (no colon)", () => {
      expect(parseByteSlice("orders.[0]")).toBeNull();
      expect(parseByteSlice("orders.[-1]")).toBeNull();
    });

    it("parseByteSlice returns null for plain path", () => {
      expect(parseByteSlice("srcToken")).toBeNull();
    });

    it("applyByteSlice extracts last 20 bytes", () => {
      const bytes = new Uint8Array(32);
      bytes[12] = 0xaa;
      bytes[31] = 0xbb;
      const sliced = applyByteSlice(bytes, { start: -20 });
      expect(sliced.length).toBe(20);
      expect(sliced[0]).toBe(0xaa);
      expect(sliced[19]).toBe(0xbb);
    });

    it("applyByteSlice extracts first byte", () => {
      const bytes = new Uint8Array([0x52, 0x00, 0x00]);
      const sliced = applyByteSlice(bytes, { end: 1 });
      expect(sliced.length).toBe(1);
      expect(sliced[0]).toBe(0x52);
    });

    it("applyByteSlice extracts range", () => {
      const bytes = new Uint8Array(400);
      bytes[292] = 0xab;
      bytes[323] = 0xcd;
      const sliced = applyByteSlice(bytes, { start: 292, end: 324 });
      expect(sliced.length).toBe(32);
      expect(sliced[0]).toBe(0xab);
      expect(sliced[31]).toBe(0xcd);
    });

    it("applyByteSlice returns empty for invalid range", () => {
      const bytes = new Uint8Array(10);
      const sliced = applyByteSlice(bytes, { start: 5, end: 3 });
      expect(sliced.length).toBe(0);
    });

    it("bytesSliceToArgumentValue converts to address for tokenAmount format", () => {
      const addrBytes = hexToBytes(
        "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      );
      const result = bytesSliceToArgumentValue(
        { type: "bytes-slice", bytes: addrBytes },
        "tokenAmount",
      );
      // tokenAmount → uint type
      expect(result.type).toBe("uint");
    });

    it("bytesSliceToArgumentValue converts to address for addressName format", () => {
      const addrBytes = hexToBytes(
        "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      );
      const result = bytesSliceToArgumentValue(
        { type: "bytes-slice", bytes: addrBytes },
        "addressName",
      );
      expect(result.type).toBe("address");
    });

    it("bytesSliceToFieldType converts 20 bytes to address", () => {
      const addrBytes = hexToBytes(
        "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
      );
      const result = bytesSliceToFieldType(addrBytes, "address");
      expect(result.type).toBe("address");
      assert(result.type === "address");
      expect(result.bytes.length).toBe(20);
    });

    it("bytesSliceToFieldType converts 32-byte ABI-encoded address", () => {
      const abiEncoded = new Uint8Array(32);
      // 12 zero bytes + 20 address bytes
      abiEncoded.set(
        hexToBytes("0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48"),
        12,
      );
      const result = bytesSliceToFieldType(abiEncoded, "address");
      expect(result.type).toBe("address");
      assert(result.type === "address");
      expect(result.bytes.length).toBe(20);
    });

    it("bytesSliceToFieldType converts bytes to uint", () => {
      const bytes = new Uint8Array([0x00, 0x01]);
      const result = bytesSliceToFieldType(bytes, "uint");
      expect(result.type).toBe("uint");
      assert(result.type === "uint");
      expect(result.value).toBe(1n);
    });

    it("bytesSliceToFieldType returns raw bytes for bytes type", () => {
      const bytes = new Uint8Array([0x52]);
      const result = bytesSliceToFieldType(bytes, "bytes");
      expect(result.type).toBe("bytes");
      assert(result.type === "bytes");
      expect(result.bytes[0]).toBe(0x52);
    });
  });

  describe("parsePlaintextType", () => {
    it("maps canonical Solidity value types to field types and widths", () => {
      expect(parsePlaintextType("bool")).toEqual({
        fieldType: "bool",
        maxBytes: 1,
      });
      expect(parsePlaintextType("address")).toEqual({
        fieldType: "address",
        maxBytes: 20,
      });
      expect(parsePlaintextType("uint8")).toEqual({
        fieldType: "uint",
        maxBytes: 1,
      });
      expect(parsePlaintextType("uint64")).toEqual({
        fieldType: "uint",
        maxBytes: 8,
      });
      expect(parsePlaintextType("uint256")).toEqual({
        fieldType: "uint",
        maxBytes: 32,
      });
      expect(parsePlaintextType("int8")).toEqual({
        fieldType: "int",
        maxBytes: 1,
      });
      expect(parsePlaintextType("int256")).toEqual({
        fieldType: "int",
        maxBytes: 32,
      });
      expect(parsePlaintextType("bytes1")).toEqual({
        fieldType: "bytes",
        maxBytes: 1,
      });
      expect(parsePlaintextType("bytes32")).toEqual({
        fieldType: "bytes",
        maxBytes: 32,
      });
    });

    it("leaves the dynamic types unbounded", () => {
      expect(parsePlaintextType("bytes")).toEqual({ fieldType: "bytes" });
      expect(parsePlaintextType("string")).toEqual({ fieldType: "string" });
    });

    it("rejects non-canonical and invalid types", () => {
      // "uint" / "int" aliases are not canonical Solidity per the ERC-7730 spec
      expect(parsePlaintextType("uint")).toBeUndefined();
      expect(parsePlaintextType("int")).toBeUndefined();
      // Widths must be multiples of 8, and byte lengths within 1..32
      expect(parsePlaintextType("uint7")).toBeUndefined();
      expect(parsePlaintextType("uint512")).toBeUndefined();
      expect(parsePlaintextType("bytes0")).toBeUndefined();
      expect(parsePlaintextType("bytes33")).toBeUndefined();
      expect(parsePlaintextType("euint64")).toBeUndefined();
      expect(parsePlaintextType("")).toBeUndefined();
    });
  });

  describe("encryption (end-to-end via applyFieldFormats)", () => {
    const HANDLE =
      "0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
    const CONTRACT = "0x1111111111111111111111111111111111111111";

    /** A field whose bytes32 value is an fhevm ciphertext handle. */
    function encryptedField(
      encryption: DescriptorFieldFormat["encryption"],
    ): DescriptorFormatSpec {
      return {
        fields: [
          { path: "amount", label: "Amount", format: "raw", encryption },
        ],
      };
    }

    const FHEVM_UINT64: DescriptorFieldEncryption = {
      scheme: "fhevm",
      plaintextType: "uint64",
      fallbackLabel: "[Encrypted Amount]",
    };

    const resolvePath = mapResolvePath({
      amount: { type: "bytes", bytes: hexToBytes(HANDLE) },
      "@.to": ADDR(CONTRACT),
    });

    it("decrypts a value and re-interprets it as the declared plaintextType", async () => {
      const result = await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        {
          resolveDecryptedValue: async () => ({ value: "0x00000000000f4240" }),
        },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("1000000");
      expect(field.fieldType).toBe("uint");
      expect(field.warning).toBeUndefined();
      // Reported even on success, so the wallet can show the encrypted value
      // next to the plaintext.
      expect(field.rawEncryptedValue).toBe(HANDLE);
      // The decrypted plaintext, not the handle, feeds interpolation
      expect(result.renderedValues.get("amount")).toBe("1000000");
    });

    it("leaves rawEncryptedValue unset on fields with no encryption annotation", async () => {
      const result = await applyFieldFormats(
        { fields: [{ path: "amount", label: "Amount", format: "raw" }] },
        {},
        mapResolvePath({ amount: UINT(42n) }),
        mapArrayLength({}),
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.rawEncryptedValue).toBeUndefined();
    });

    it("passes the handle, scheme and container `@.to` to the wallet", async () => {
      const calls: unknown[] = [];
      await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        resolvePath,
        mapArrayLength({}),
        137,
        undefined,
        {
          resolveDecryptedValue: async (chainId, encryptedValue, params) => {
            calls.push([chainId, encryptedValue, params]);
            return { value: "0x01" };
          },
        },
      );

      expect(calls).toEqual([
        [
          137,
          HANDLE,
          {
            scheme: "fhevm",
            contractAddress: toChecksumAddress(hexToBytes(CONTRACT)),
          },
        ],
      ]);
    });

    it("omits contractAddress when the container has no `@.to`", async () => {
      const calls: unknown[] = [];
      await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        mapResolvePath({
          amount: { type: "bytes", bytes: hexToBytes(HANDLE) },
        }),
        mapArrayLength({}),
        1,
        undefined,
        {
          resolveDecryptedValue: async (_chainId, _encryptedValue, params) => {
            calls.push(params);
            return { value: "0x01" };
          },
        },
      );

      expect(calls).toEqual([{ scheme: "fhevm", contractAddress: undefined }]);
    });

    it("renders the fallbackLabel with DECRYPTION_FAILED when no provider is given", async () => {
      const result = await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("[Encrypted Amount]");
      expect(field.fieldType).toBe("bytes");
      expect(field.format).toBe("raw");
      expect(field.warning?.code).toBe("DECRYPTION_FAILED");
      // ERC-7730 recommends showing the raw value beside the placeholder
      expect(field.rawEncryptedValue).toBe(HANDLE);
    });

    it("renders the fallbackLabel when the wallet cannot decrypt", async () => {
      const result = await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        { resolveDecryptedValue: async () => null },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("[Encrypted Amount]");
      expect(field.warning?.code).toBe("DECRYPTION_FAILED");
    });

    it("falls back to a generic placeholder when the descriptor declares no fallbackLabel", async () => {
      const result = await applyFieldFormats(
        encryptedField({ scheme: "fhevm", plaintextType: "uint64" }),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        { resolveDecryptedValue: async () => null },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      // Never the ciphertext — that would read as if it were the value. The
      // raw value is still available on rawEncryptedValue.
      expect(field.value).toBe("[Encrypted]");
      expect(field.rawEncryptedValue).toBe(HANDLE);
      expect(field.warning?.code).toBe("DECRYPTION_FAILED");
    });

    it("renders the fallbackLabel with DECRYPTION_FAILED when resolveDecryptedValue rejects", async () => {
      const result = await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        {
          resolveDecryptedValue: async () => {
            throw new Error("coprocessor unreachable");
          },
        },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("[Encrypted Amount]");
      expect(field.fieldType).toBe("bytes");
      expect(field.format).toBe("raw");
      expect(field.rawEncryptedValue).toBe(HANDLE);
      expect(field.warning).toEqual({
        code: "DECRYPTION_FAILED",
        message: "Could not decrypt 'fhevm' value",
      });
    });

    it("renders the fallbackLabel with DECRYPTION_FAILED when resolveDecryptedValue throws synchronously", async () => {
      const result = await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        {
          resolveDecryptedValue: () => {
            throw new Error("wallet signer not initialized");
          },
        },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("[Encrypted Amount]");
      expect(field.fieldType).toBe("bytes");
      expect(field.format).toBe("raw");
      expect(field.rawEncryptedValue).toBe(HANDLE);
      expect(field.warning).toEqual({
        code: "DECRYPTION_FAILED",
        message: "Could not decrypt 'fhevm' value",
      });
    });

    it("preserves the provider receiver for class-based ExternalDataProvider implementations", async () => {
      class ClassProvider implements ExternalDataProvider {
        private readonly plaintext = "0x0f4240";

        async resolveDecryptedValue() {
          return { value: this.plaintext };
        }
      }

      const result = await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        new ClassProvider(),
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("1000000");
      expect(field.fieldType).toBe("uint");
      expect(field.format).toBe("raw");
      expect(field.rawEncryptedValue).toBe(HANDLE);
      expect(field.warning).toBeUndefined();
    });

    it("reports DECRYPTION_FAILED when the plaintext is too wide for its type", async () => {
      const result = await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        // 9 significant bytes cannot be a uint64 — rendering it would show a
        // wildly wrong amount rather than a wrong-looking one.
        {
          resolveDecryptedValue: async () => ({
            value: "0x01ffffffffffffffff",
          }),
        },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("[Encrypted Amount]");
      expect(field.warning?.code).toBe("DECRYPTION_FAILED");
    });

    it("accepts a zero-padded plaintext whose value fits the type", async () => {
      const result = await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        // A wallet handing back the full 32-byte ABI word is fine: leading
        // zeros carry no value for an integer.
        {
          resolveDecryptedValue: async () => ({
            value: `0x${"00".repeat(29)}0f4240`,
          }),
        },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("1000000");
      expect(field.warning).toBeUndefined();
    });

    it("rejects a bytesN plaintext wider than the declared size", async () => {
      const result = await applyFieldFormats(
        encryptedField({
          scheme: "fhevm",
          plaintextType: "bytes4",
          fallbackLabel: "[Encrypted Amount]",
        }),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        // Unlike integers, every byte of a bytesN is part of the value, so
        // leading zeros do not make this fit.
        { resolveDecryptedValue: async () => ({ value: "0x00cafebabe" }) },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("[Encrypted Amount]");
      expect(field.warning?.code).toBe("DECRYPTION_FAILED");
    });

    // The declared width, not the returned length, decides where a signed
    // value's sign bit sits — otherwise a minimally-encoded positive whose top
    // bit happens to be set would render as a negative number.
    it("interprets a signed plaintext at its declared width, not the returned length", async () => {
      const asInt64 = async (value: string) => {
        const result = await applyFieldFormats(
          encryptedField({ scheme: "fhevm", plaintextType: "int64" }),
          {},
          resolvePath,
          mapArrayLength({}),
          1,
          undefined,
          { resolveDecryptedValue: async () => ({ value }) },
        );
        assert(!("warnings" in result));
        const field = result.fields[0];
        assert(!isFieldGroup(field));
        return field;
      };

      // 200 minimally encoded is 0xc8, whose top bit is set. Read at 8 bits it
      // would be -56; at the declared 64 it is 200.
      expect((await asInt64("0xc8")).value).toBe("200");
      expect((await asInt64("0x00000000000000c8")).value).toBe("200");
      // Small positives were never affected.
      expect((await asInt64("0x0a")).value).toBe("10");
      // Negatives are returned at the full declared width.
      expect((await asInt64("0xffffffffffffffff")).value).toBe("-1");
      expect((await asInt64("0xffffffffffffff38")).value).toBe("-200");
      // fieldType still reports the declared category
      expect((await asInt64("0xc8")).fieldType).toBe("int");
    });

    it("keeps a narrower signed type's own width", async () => {
      const result = await applyFieldFormats(
        encryptedField({ scheme: "fhevm", plaintextType: "int8" }),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        { resolveDecryptedValue: async () => ({ value: "0xff" }) },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("-1");
    });

    it("reports DECRYPTION_FAILED when the wallet returns invalid hex", async () => {
      const result = await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        // Odd-length hex — the `"0x" + n.toString(16)` bug
        { resolveDecryptedValue: async () => ({ value: "0xf4240" }) },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("[Encrypted Amount]");
      expect(field.warning?.code).toBe("DECRYPTION_FAILED");
    });

    // A malformed `encryption` annotation is a descriptor bug rather than a
    // decryption outcome, so it aborts the format instead of falling back.
    it("fails with INVALID_DESCRIPTOR for an unsupported plaintextType", async () => {
      const result = await applyFieldFormats(
        encryptedField({
          scheme: "fhevm",
          plaintextType: "euint64",
          fallbackLabel: "[Encrypted Amount]",
        }),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        { resolveDecryptedValue: async () => ({ value: "0x0f4240" }) },
      );

      assert("warnings" in result);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0].code).toBe("INVALID_DESCRIPTOR");
      expect(result.warnings[0].message).toContain("euint64");
    });

    it("fails with INVALID_DESCRIPTOR when scheme or plaintextType is missing", async () => {
      const result = await applyFieldFormats(
        encryptedField({ plaintextType: "uint64" }),
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        { resolveDecryptedValue: async () => ({ value: "0x0f4240" }) },
      );

      assert("warnings" in result);
      expect(result.warnings[0].code).toBe("INVALID_DESCRIPTOR");
    });

    it("reports DECRYPTION_FAILED when the container has no chainId", async () => {
      const result = await applyFieldFormats(
        encryptedField(FHEVM_UINT64),
        {},
        resolvePath,
        mapArrayLength({}),
        undefined,
        undefined,
        { resolveDecryptedValue: async () => ({ value: "0x0f4240" }) },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("[Encrypted Amount]");
      expect(field.warning?.code).toBe("DECRYPTION_FAILED");
    });

    it("resolves `encryption` through a $ref definition", async () => {
      const result = await applyFieldFormats(
        {
          fields: [{ path: "amount", $ref: "$.display.definitions.encAmount" }],
        },
        {
          encAmount: {
            label: "Amount",
            format: "raw",
            encryption: FHEVM_UINT64,
          },
        },
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
        {
          resolveDecryptedValue: async () => ({ value: "0x00000000000f4240" }),
        },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("1000000");
      expect(field.warning).toBeUndefined();
    });
  });

  describe("metadata.maps references (end-to-end via applyFieldFormats)", () => {
    const WRAPPER = "0xda9396b82634Ea99243cE51258B6A5Ae512D4893";
    const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
    const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

    const metadata: DescriptorMetadata = {
      maps: {
        // Keyed on the called wrapper (checksummed keys)
        underlying: {
          $keyType: "wrapper address",
          values: { [WRAPPER]: WETH },
        },
        // Keyed on the chain ID
        byChain: {
          $keyType: "Chain ID",
          values: { "1": WETH, "137": USDC },
        },
        // Yields a number, for the numeric chainId param
        homeChain: {
          values: { [WRAPPER]: 137 },
        },
      },
    };

    const resolveToken: ExternalDataProvider["resolveToken"] = async (
      chainId,
      tokenAddress,
    ) => {
      if (tokenAddress === WETH.toLowerCase()) {
        return { name: "Wrapped Ether", symbol: "WETH", decimals: 18 };
      }
      if (tokenAddress === USDC.toLowerCase()) {
        return { name: "USD Coin", symbol: `USDC${chainId}`, decimals: 6 };
      }
      return null;
    };

    /** A tokenAmount field whose token param is a map reference. */
    function mappedTokenField(
      map: string,
      keyPath: string,
      extraParams: DescriptorFieldFormat["params"] = {},
    ): DescriptorFormatSpec {
      return {
        fields: [
          {
            path: "amount",
            label: "Amount",
            format: "tokenAmount",
            params: { token: { map, keyPath }, ...extraParams },
          },
        ],
      };
    }

    it("resolves a checksummed address key from the lowercased @.to", async () => {
      const result = await applyFieldFormats(
        mappedTokenField("$.metadata.maps.underlying", "@.to"),
        {},
        mapResolvePath({
          amount: UINT(1_000_000_000_000_000_000n),
          "@.to": ADDR(WRAPPER),
        }),
        mapArrayLength({}),
        1,
        metadata,
        { resolveToken },
      );

      assert(!("warnings" in result));
      expect(result.fields).toHaveLength(1);
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.label).toBe("Amount");
      expect(field.value).toBe("1 WETH");
      expect(field.fieldType).toBe("uint");
      expect(field.format).toBe("tokenAmount");
      expect(field.tokenAddress).toBe(WETH);
      expect(field.warning).toBeUndefined();
      expect(result.renderedValues.get("amount")).toBe("1 WETH");
    });

    it("resolves an integer key from @.chainId", async () => {
      const result = await applyFieldFormats(
        mappedTokenField("$.metadata.maps.byChain", "@.chainId"),
        {},
        mapResolvePath({
          amount: UINT(2_000_000n),
          "@.chainId": UINT(137n),
        }),
        mapArrayLength({}),
        137,
        metadata,
        { resolveToken },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("2 USDC137");
      expect(field.tokenAddress).toBe(USDC);
      expect(field.warning).toBeUndefined();
    });

    it("keeps the JSON type of the mapped value for a numeric param", async () => {
      const calls: number[] = [];
      const result = await applyFieldFormats(
        mappedTokenField("$.metadata.maps.byChain", "@.chainId", {
          chainId: { map: "$.metadata.maps.homeChain", keyPath: "@.to" },
        }),
        {},
        mapResolvePath({
          amount: UINT(3_000_000n),
          "@.to": ADDR(WRAPPER),
          "@.chainId": UINT(137n),
        }),
        mapArrayLength({}),
        1,
        metadata,
        {
          resolveToken: async (chainId, tokenAddress) => {
            calls.push(chainId);
            return resolveToken(chainId, tokenAddress);
          },
        },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      // The token is resolved on the mapped chain, not the container's
      expect(calls).toEqual([137]);
      expect(field.value).toBe("3 USDC137");
      expect(field.warning).toBeUndefined();
    });

    it("substitutes map references coming from a $ref definition", async () => {
      const definitions: Record<string, DescriptorFieldFormat> = {
        wrappedAmount: {
          label: "Amount",
          format: "tokenAmount",
          params: {
            token: { map: "$.metadata.maps.underlying", keyPath: "@.to" },
          },
        },
      };
      const result = await applyFieldFormats(
        {
          fields: [
            { path: "amount", $ref: "$.display.definitions.wrappedAmount" },
          ],
        },
        definitions,
        mapResolvePath({
          amount: UINT(1_000_000_000_000_000_000n),
          "@.to": ADDR(WRAPPER),
        }),
        mapArrayLength({}),
        1,
        metadata,
        { resolveToken },
      );

      assert(!("warnings" in result));
      const field = result.fields[0];
      assert(!isFieldGroup(field));
      expect(field.value).toBe("1 WETH");
      expect(field.tokenAddress).toBe(WETH);
    });

    it("expands a keyPath with .[] for each iterated element", async () => {
      const TOKEN_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const TOKEN_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
      const format: DescriptorFormatSpec = {
        fields: [
          {
            path: "amounts.[]",
            label: "Amount",
            format: "tokenAmount",
            params: {
              token: {
                map: "$.metadata.maps.underlying",
                keyPath: "tokens.[]",
              },
            },
          },
        ],
      };
      const result = await applyFieldFormats(
        format,
        {},
        mapResolvePath({
          "amounts.[0]": UINT(1_000_000_000_000_000_000n),
          "amounts.[1]": UINT(2_000_000n),
          "tokens.[0]": ADDR(TOKEN_A),
          "tokens.[1]": ADDR(TOKEN_B),
        }),
        mapArrayLength({ amounts: 2 }),
        1,
        {
          maps: {
            underlying: {
              values: { [TOKEN_A]: WETH, [TOKEN_B]: USDC },
            },
          },
        },
        { resolveToken },
      );

      assert(!("warnings" in result));
      const group = result.fields[0];
      assert(isFieldGroup(group));
      expect(group.fields).toHaveLength(2);
      expect(group.fields[0].value).toBe("1 WETH");
      expect(group.fields[0].tokenAddress).toBe(WETH);
      expect(group.fields[1].value).toBe("2 USDC1");
      expect(group.fields[1].tokenAddress).toBe(USDC);
    });

    it("abandons the format with INVALID_DESCRIPTOR when no map entry matches", async () => {
      const OTHER = "0x0000000000000000000000000000000000000009";
      const result = await applyFieldFormats(
        mappedTokenField("$.metadata.maps.underlying", "@.to"),
        {},
        mapResolvePath({ amount: UINT(1n), "@.to": ADDR(OTHER) }),
        mapArrayLength({}),
        1,
        metadata,
        { resolveToken },
      );

      assert("warnings" in result);
      expect(result.warnings).toEqual([
        {
          code: "INVALID_DESCRIPTOR",
          message: `No entry for key '${OTHER}' in map '$.metadata.maps.underlying' (param 'token' of field 'Amount')`,
        },
      ]);
    });

    it("abandons the format with INVALID_DESCRIPTOR for an unknown map", async () => {
      const result = await applyFieldFormats(
        mappedTokenField("$.metadata.maps.nope", "@.to"),
        {},
        mapResolvePath({ amount: UINT(1n), "@.to": ADDR(WRAPPER) }),
        mapArrayLength({}),
        1,
        metadata,
        { resolveToken },
      );

      assert("warnings" in result);
      expect(result.warnings).toEqual([
        {
          code: "INVALID_DESCRIPTOR",
          message: `No entry for key '${WRAPPER.toLowerCase()}' in map '$.metadata.maps.nope' (param 'token' of field 'Amount')`,
        },
      ]);
    });

    it("reports a missing container key path as CONTAINER_MISSING_REQUIRED_PATH", async () => {
      const result = await applyFieldFormats(
        mappedTokenField("$.metadata.maps.byChain", "@.chainId"),
        {},
        mapResolvePath({ amount: UINT(1n) }),
        mapArrayLength({}),
        undefined,
        metadata,
        { resolveToken },
      );

      assert("warnings" in result);
      expect(result.warnings).toEqual([
        {
          code: "CONTAINER_MISSING_REQUIRED_PATH",
          message:
            "Descriptor requires container field '@.chainId' for param 'token' of field 'Amount', but it was not provided in the container",
        },
      ]);
    });

    it("reports a missing data key path as INVALID_DESCRIPTOR", async () => {
      const result = await applyFieldFormats(
        mappedTokenField("$.metadata.maps.underlying", "pool"),
        {},
        mapResolvePath({ amount: UINT(1n) }),
        mapArrayLength({}),
        1,
        metadata,
        { resolveToken },
      );

      assert("warnings" in result);
      expect(result.warnings).toEqual([
        {
          code: "INVALID_DESCRIPTOR",
          message:
            "No value found for key path 'pool' of param 'token' of field 'Amount'",
        },
      ]);
    });

    it("does not mutate the descriptor's params", async () => {
      const params: DescriptorFieldFormat["params"] = {
        token: { map: "$.metadata.maps.underlying", keyPath: "@.to" },
      };
      await applyFieldFormats(
        {
          fields: [
            { path: "amount", label: "Amount", format: "tokenAmount", params },
          ],
        },
        {},
        mapResolvePath({ amount: UINT(1n), "@.to": ADDR(WRAPPER) }),
        mapArrayLength({}),
        1,
        metadata,
        { resolveToken },
      );

      expect(params.token).toEqual({
        map: "$.metadata.maps.underlying",
        keyPath: "@.to",
      });
    });
  });

  describe("renderedValues for interpolation", () => {
    it("stores rendered values keyed by path", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          { path: "a", label: "A", format: "raw" },
          { path: "b", label: "B", format: "raw" },
        ],
      };
      const resolvePath = mapResolvePath({
        a: UINT(1n),
        b: { type: "string", value: "hello" },
      });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        mapArrayLength({}),
        1,
        undefined,
      );

      assert(!("warnings" in result));
      expect(result.renderedValues.get("a")).toBe("1");
      expect(result.renderedValues.get("b")).toBe("hello");
    });

    it("stores joined rendered values for child array paths", async () => {
      const format: DescriptorFormatSpec = {
        fields: [
          {
            label: "Items",
            iteration: "bundled",
            fields: [
              { path: "items.[].name", label: "Name", format: "raw" },
              { path: "items.[].amount", label: "Amount", format: "raw" },
            ],
          } as DescriptorFieldGroup,
        ],
      };
      const resolvePath = mapResolvePath({
        "items.[0].name": { type: "string", value: "Alice" },
        "items.[0].amount": UINT(1n),
        "items.[1].name": { type: "string", value: "Bob" },
        "items.[1].amount": UINT(2n),
      });

      const result = await applyFieldFormats(
        format,
        {},
        resolvePath,
        mapArrayLength({ items: 2 }),
        1,
        undefined,
      );

      assert(!("warnings" in result));
      expect(result.renderedValues.get("items.[].name")).toBe("Alice and Bob");
      expect(result.renderedValues.get("items.[].amount")).toBe("1 and 2");
    });
  });
});
