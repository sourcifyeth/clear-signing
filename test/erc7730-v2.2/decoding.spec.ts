/** Tuple cases decode as `abi.decode` in Solidity 0.9.0. */
import { describe, expect, it } from "vitest";
import {
  A,
  abi,
  call,
  codes,
  CONTRACT,
  descriptor,
  formatWith,
  packed,
  rows,
  uint,
} from "./helpers.js";

const run = (tuple: string, path: string, data: string) =>
  formatWith(
    [
      descriptor(CONTRACT, {
        "f(bytes data)": {
          intent: "F",
          fields: [
            {
              path: "data",
              label: "Payload",
              switch: {
                expression: "@.value",
                cases: {
                  $default: {
                    [tuple]: { fields: [{ path, label: "V", format: "raw" }] },
                  },
                },
              },
            },
          ],
        },
      }),
    ],
    { data: call("f(bytes data)", { data }), value: 0n },
  );

const ff = "0x" + "ff".repeat(32);

describe("a tuple case", () => {
  it.each([
    ["(address v)", packed("0x01", "00".repeat(11), A)],
    ["(bool v)", uint(2, 32)],
    ["(bool v)", packed("0x01", "00".repeat(31))],
    ["(uint8 v)", uint(300, 32)],
    ["(int8 v)", uint(128, 32)],
    ["(bytes4 v)", packed("0x1234567801", "00".repeat(27))],
    ["(uint256[] v)", packed(uint(32, 32), uint(100, 32), uint(1, 32))],
    ["(bytes v)", packed(uint(32, 32), uint(100, 32), uint(1, 32))],
    ["(uint256 v)", "0x"],
    ["(uint256[] v)", ff],
  ])("rejects %s for %s", async (tuple, data) => {
    const path = tuple.includes("[]") ? "~.v.[]" : "~.v";
    expect(codes(await run(tuple, path, data))).toEqual(["INVALID_FOR_INPUT"]);
  });

  it.each([
    ["(int8 v)", ff, "-1"],
    ["(uint256 v)", ff, String((1n << 256n) - 1n)],
    ["(bool v)", uint(1, 32), "true"],
    // Bytes that the type does not describe are ignored.
    ["(uint8 v)", packed(uint(7, 32), "0xdeadbeef"), "7"],
    // So is the padding of `bytes`, even if it is missing.
    ["(bytes v)", packed(uint(32, 32), uint(1, 32), "0xaa"), "0xaa"],
  ])("accepts %s for %s", async (tuple, data, value) => {
    const model = await run(tuple, "~.v", data);
    expect(model.warnings).toBeUndefined();
    expect(rows(model)).toEqual(["[Payload]", `  V: ${value}`]);
  });

  it("tells a list of parameters from one struct", async () => {
    const values = { path: "0xaaaaaa", amount: 5n };
    const struct = abi("(bytes path,uint256 amount) params", {
      params: values,
    });
    const list = abi("bytes path,uint256 amount", values);
    const asStruct = "((bytes path,uint256 amount) params)";
    expect(rows(await run(asStruct, "~.params.path", struct))).toContain(
      "  V: 0xaaaaaa",
    );
    expect(
      rows(await run("(bytes path,uint256 amount)", "~.path", list)),
    ).toContain("  V: 0xaaaaaa");
  });
});
