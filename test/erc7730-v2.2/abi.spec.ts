import { describe, expect, it } from "vitest";
import {
  A,
  abi,
  call,
  codes,
  CONTRACT,
  descriptor,
  formatWith,
  rows,
} from "./helpers.js";

async function run(params: unknown, data: string, field = {}) {
  const fields = [
    { path: "data", label: "D", format: "abi", params, ...field },
  ];
  return formatWith(
    [descriptor(CONTRACT, { "f(bytes data)": { intent: "F", fields } })],
    { data: call("f(bytes data)", { data }) },
  );
}

const show = (type: string, path: string) => ({
  type,
  fields: [{ path, label: "X", format: "raw" }],
});

describe("abi", () => {
  const x = { x: 5n, who: A };

  it.each([
    ["(uint256 x,address who)", "~.x", abi("uint256 x,address who", x)],
    [
      "((uint256 x,address who) p)",
      "~.p.x",
      abi("(uint256 x,address who) p", { p: x }),
    ],
    [
      "(uint256 x,address who)[]",
      "~.[].x",
      abi("(uint256 x,address who)[] a", { a: [x] }),
    ],
  ])("decodes %s", async (type, path, data) => {
    expect(rows(await run(show(type, path), data)).join()).toContain("X: 5");
  });

  it.each([{}, { visible: "never" }])(
    "rejects a value that does not decode (%j)",
    async (field) => {
      const model = await run(show("(uint256 x)", "~.x"), "0x01", field);
      expect(codes(model)).toEqual(["INVALID_FOR_INPUT"]);
    },
  );

  it("rejects a descriptor without a tuple type", async () => {
    const model = await run({ fields: [] }, "0x");
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it("is only for display fields", async () => {
    const params = show("(uint256 x)", "~.x");
    const data = abi("uint256 x", { x: 5n });
    const inCase = {
      format: undefined,
      params: undefined,
      switch: {
        expression: "data.[31:32]",
        cases: { $default: { format: "abi", params } },
      },
    };
    const schema = { type: "packed_bytes", length: 32 };
    const inEntry = {
      format: "customEncoding",
      params: {
        type: "object",
        entries: [{ name: "a", label: "A", schema, format: "abi", params }],
      },
    };
    for (const field of [inCase, inEntry]) {
      const model = await run(params, data, field);
      expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
    }
  });
});
