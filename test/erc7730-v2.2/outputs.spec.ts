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
const REF = { $ref: "$.metadata.enums.e" };

function run(fields: unknown[], data: string, label: string) {
  const d = descriptor(
    CONTRACT,
    { "f(bytes data)": { intent: "F", fields } },
    { enums: { e: { "1": label } } },
  );
  return formatWith([d], { data: call("f(bytes data)", { data }) });
}

const layout = (...entries: unknown[]) => ({
  path: "data",
  format: "customEncoding",
  params: { type: "object", entries },
});

const dispatch = (path: string) => ({
  path: "data.body",
  label: "Body",
  switch: {
    expression: path,
    cases: { "0x01": { label: "one" }, $default: { label: "other" } },
  },
});

describe("a path expression cannot read an enum output", () => {
  // A label that is text, and one that reads as bytes.
  it.each(["DELEGATECALL", "0xa9059cbb"])(
    "of a layout entry labelled %s",
    async (label) => {
      const model = await run(
        [
          layout(
            {
              name: "kind",
              schema: u8,
              format: "enum",
              params: REF,
              visible: "never",
            },
            { name: "body", schema: { type: "packed_bytes", toEnd: true } },
          ),
          dispatch("data.kind"),
        ],
        "0x01ff",
        label,
      );
      expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
    },
  );

  it("of a named field", async () => {
    const d = descriptor(
      CONTRACT,
      {
        "f(uint8 kind,bytes data)": {
          intent: "F",
          fields: [
            {
              path: "kind",
              name: "kindName",
              format: "enum",
              params: REF,
              visible: "never",
            },
            {
              path: "data",
              label: "Body",
              switch: {
                expression: "kindName",
                cases: { $default: { label: "other" } },
              },
            },
          ],
        },
      },
      { enums: { e: { "1": "one" } } },
    );
    const model = await formatWith([d], {
      data: call("f(uint8 kind,bytes data)", { kind: 1n, data: "0x" }),
    });
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });
});

describe("a layout entry without label or format", () => {
  it("is not displayed because it has a visibility rule", async () => {
    const model = await run(
      [layout({ name: "a", schema: u8, visible: { ifNotIn: [0] } })],
      "0x05",
      "x",
    );
    expect(model.warnings).toBeUndefined();
    expect(rows(model)).toEqual([]);
  });
});
