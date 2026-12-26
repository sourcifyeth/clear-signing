import { describe, expect, it } from "vitest";
import {
  call,
  codes,
  CONTRACT,
  descriptor,
  formatWith,
  rows,
} from "./helpers.js";

const u8 = { type: "packed_uint", length: 1 };

function run(fields: unknown[], data: string) {
  const d = descriptor(
    CONTRACT,
    { "f(bytes data)": { intent: "F", fields } },
    { enums: { e: { "1": "One" } } },
  );
  return formatWith([d], { data: call("f(bytes data)", { data }) });
}

const layout = (...entries: unknown[]) => ({
  path: "data",
  format: "customEncoding",
  params: { type: "object", entries },
});

describe("a path to a layout entry", () => {
  it("reads the decoded value, not the label of its enum", async () => {
    const model = await run(
      [
        layout(
          {
            name: "kind",
            label: "Kind",
            schema: u8,
            format: "enum",
            params: { $ref: "$.metadata.enums.e" },
          },
          { name: "body", schema: { type: "packed_bytes", toEnd: true } },
        ),
        {
          path: "data.body",
          label: "Body",
          switch: {
            expression: "data.kind",
            cases: { "0x01": { label: "one" }, $default: { label: "other" } },
          },
        },
      ],
      "0x01ff",
    );
    expect(rows(model)).toEqual(["Kind: One", "Body: one"]);
  });
});

describe("every decoded entry is shown or explicitly hidden", () => {
  const field = (path: string) => ({ path, label: "X", format: "raw" });
  const bytes = { type: "sequence", element: u8 };

  it.each([
    [
      "has neither a label nor a display field",
      [layout({ name: "a", schema: u8 })],
    ],
    [
      "has only an ifNotIn rule",
      [layout({ name: "a", schema: u8, visible: { ifNotIn: [0] } })],
    ],
    [
      "is a sequence of primitives that no field displays",
      [layout({ name: "a", schema: bytes })],
    ],
    [
      "is in a switch case and has no label",
      [
        {
          path: "data",
          label: "X",
          switch: {
            expression: "data.[0:1]",
            cases: {
              "0x05": {
                format: "customEncoding",
                params: {
                  type: "object",
                  entries: [{ name: "a", schema: u8 }],
                },
              },
            },
          },
        },
      ],
    ],
  ])("rejects an entry that %s", async (_name, fields) => {
    expect(codes(await run(fields, "0x05"))).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it.each([
    ["is hidden", [layout({ name: "a", schema: u8, visible: "never" })], 0],
    [
      "must match a value",
      [layout({ name: "a", schema: u8, visible: { mustMatch: [5] } })],
      0,
    ],
    [
      "is displayed by a field",
      [layout({ name: "a", schema: u8 }), field("data.a")],
      1,
    ],
    [
      "has one of its elements displayed",
      [layout({ name: "a", schema: bytes }), field("data.a.[-1]")],
      1,
    ],
  ])("accepts an entry that %s", async (_name, fields, shown) => {
    const model = await run(fields, "0x05");
    expect(model.warnings).toBeUndefined();
    expect(rows(model)).toHaveLength(shown);
  });
});
