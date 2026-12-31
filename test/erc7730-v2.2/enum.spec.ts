import { describe, expect, it } from "vitest";
import {
  A,
  B,
  call,
  codes,
  CONTRACT,
  descriptor,
  formatWith,
  packed,
  rows,
  uint,
} from "./helpers.js";

const REF = { $ref: "$.metadata.enums.e" };

/** Show one ABI parameter as an enum. */
function abiEnum(
  type: string,
  value: unknown,
  entries: Record<string, string>,
) {
  const signature = `f(${type} v)`;
  const d = descriptor(
    CONTRACT,
    {
      [signature]: {
        intent: "F",
        fields: [{ path: "v", label: "V", format: "enum", params: REF }],
      },
    },
    { enums: { e: entries } },
  );
  return formatWith([d], { data: call(signature, { v: value }) });
}

/** Show a one-byte layout entry as an enum. */
function layoutEnum(
  type: "packed_uint" | "packed_bool",
  value: number,
  entries: Record<string, string>,
) {
  const d = descriptor(
    CONTRACT,
    {
      "f(bytes data)": {
        intent: "F",
        fields: [
          {
            path: "data",
            format: "customEncoding",
            params: {
              type: "object",
              entries: [
                {
                  name: "v",
                  schema: { type, length: 1 },
                  label: "V",
                  format: "enum",
                  params: REF,
                },
              ],
            },
          },
        ],
      },
    },
    { enums: { e: entries } },
  );
  return formatWith([d], {
    data: call("f(bytes data)", { data: uint(value, 1) }),
  });
}

describe("enum keys match by value", () => {
  it.each(["11", "011", "0x0b", "0x000b", "0x0B"])(
    "matches 11 against the key %s",
    async (key) => {
      const abi = await abiEnum("uint8", 11n, { [key]: "eleven" });
      expect(rows(abi)).toEqual(["V: eleven"]);
      const decoded = await layoutEnum("packed_uint", 11, { [key]: "eleven" });
      expect(rows(decoded)).toEqual(["V: eleven"]);
    },
  );

  it.each(["true", "True", "1", "0x01"])(
    "matches true against the key %s",
    async (key) => {
      const abi = await abiEnum("bool", true, { [key]: "yes" });
      expect(rows(abi)).toEqual(["V: yes"]);
      const decoded = await layoutEnum("packed_bool", 1, { [key]: "yes" });
      expect(rows(decoded)).toEqual(["V: yes"]);
    },
  );

  it.each([
    ["uint8", 1n, { "1": "a", "0x01": "b" }],
    ["uint8", 2n, { "1": "a", "0x01": "b", "2": "c" }],
    ["bool", true, { true: "a", "1": "b" }],
  ])("rejects two keys for one value (%s %s)", async (type, value, entries) => {
    const model = await abiEnum(type, value, entries);
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
    expect(model.fields).toBeUndefined();
  });

  it("rejects two keys for one value in a layout", async () => {
    const model = await layoutEnum("packed_uint", 1, {
      "1": "a",
      "0x01": "b",
    });
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it.each(["true", "1"])(
    "reads a map by a boolean entry with the key %s",
    async (key) => {
      const token = descriptor(A, {
        "approve(address spender,uint256 amount)": {
          intent: "Approve",
          fields: [{ path: "spender", label: "Spender", format: "raw" }],
        },
      });
      const outer = descriptor(
        CONTRACT,
        {
          "f(bytes data)": {
            intent: "F",
            fields: [
              {
                path: "data",
                format: "customEncoding",
                params: {
                  type: "object",
                  entries: [
                    {
                      name: "kind",
                      schema: { type: "packed_bool", length: 1 },
                      visible: "never",
                    },
                    {
                      name: "args",
                      schema: { type: "packed_bytes", toEnd: true },
                      label: "Call",
                      format: "calldata",
                      params: {
                        callee: A,
                        selector: {
                          map: "$.metadata.maps.m",
                          keyPath: "~.kind",
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
        { maps: { m: { values: { [key]: "0x095ea7b3" } } } },
      );
      const args = call("approve(address spender,uint256 amount)", {
        spender: B,
        amount: 5n,
      }).slice(10);
      const model = await formatWith([outer, token], {
        data: call("f(bytes data)", { data: packed("0x01", args) }),
      });
      expect(rows(model).slice(-2)).toEqual(["  <Approve>", `  Spender: ${B}`]);
    },
  );

  it("has no $default case", async () => {
    const model = await layoutEnum("packed_uint", 5, { $default: "other" });
    expect(rows(model)).not.toContain("V: other");
  });
});

describe("enums in descriptors written before 2.2.0", () => {
  /** An enum on the first bytes of a value. */
  const sliceEnum = (data: string, keys: Record<string, string>) =>
    formatWith(
      [
        descriptor(
          CONTRACT,
          {
            "f(bytes data)": {
              intent: "F",
              fields: [
                { path: "data.[0:2]", label: "V", format: "enum", params: REF },
              ],
            },
          },
          { enums: { e: keys } },
        ),
      ],
      { data: call("f(bytes data)", { data }) },
    );

  it.each([
    ["1", "0x0001"],
    ["258", "0x0102"],
    ["0", "0x0000"],
    ["0x0102", "0x0102"],
  ])("match the key %s to the slice %s", async (key, data) => {
    const model = await sliceEnum(data, { [key]: "yes" });
    expect(rows(model)).toEqual(["V: yes"]);
  });

  it("do not match a hex key with other bytes", async () => {
    const model = await sliceEnum("0x0001", { "0x01": "no" });
    expect(rows(model)[0]).toBe("V: 1");
  });

  it("do not read an empty slice as 0", async () => {
    const model = await sliceEnum("0x", { "0": "no" });
    expect(rows(model)).toEqual(["V: 0"]);
    expect(model.fields?.[0]).toMatchObject({
      warning: { code: "FORMAT_PARAM_RESOLUTION_ERROR" },
    });
  });

  it("cannot name one slice twice", async () => {
    const model = await sliceEnum("0x0001", { "1": "a", "0x0001": "b" });
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it("show an unknown value and say that its meaning is not known", async () => {
    for (const model of [
      await abiEnum("uint8", 7n, { "1": "one" }),
      await layoutEnum("packed_uint", 7, { "1": "one" }),
      await sliceEnum("0x0007", { "1": "one" }),
    ]) {
      expect(model.warnings).toBeUndefined();
      expect(rows(model)).toEqual(["V: 7"]);
      expect(model.fields?.[0]).toMatchObject({
        warning: {
          code: "FORMAT_PARAM_RESOLUTION_ERROR",
          message: "The meaning of this enum value is not known",
        },
      });
    }
  });
});
