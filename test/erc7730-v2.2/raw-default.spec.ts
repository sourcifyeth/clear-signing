import { describe, expect, it } from "vitest";
import {
  A,
  call,
  codes,
  CONTRACT,
  descriptor,
  formatWith,
  rows,
} from "./helpers.js";

const SIG =
  "f(address to,uint256 amount,int8 delta,bool flag,bytes data,string memo)";
const VALUES = {
  to: A,
  amount: 5n,
  delta: -1n,
  flag: true,
  data: "0xdeadbeef",
  memo: "hello",
};

function show(fields: unknown[], definitions?: unknown) {
  const d = descriptor(CONTRACT, { [SIG]: { intent: "F", fields } });
  if (definitions) Object.assign(d.display ?? {}, { definitions });
  return formatWith([d], { data: call(SIG, VALUES) });
}

describe("a field without a format", () => {
  it("is shown as raw, whatever its type", async () => {
    const model = await show(
      ["to", "amount", "delta", "flag", "data", "memo"].map((path) => ({
        path,
        label: path,
      })),
    );
    expect(model.warnings).toBeUndefined();
    expect(rows(model)).toEqual([
      `to: ${A}`,
      "amount: 5",
      "delta: -1",
      "flag: true",
      "data: 0xdeadbeef",
      "memo: hello",
    ]);
  });

  it("is shown as raw for a byte slice", async () => {
    const model = await show([{ path: "data.[0:2]", label: "Head" }]);
    expect(rows(model)).toEqual(["Head: 0xdead"]);
  });

  it("keeps the format of its definition", async () => {
    const model = await show(
      [{ $ref: "$.display.definitions.who", path: "to" }],
      { who: { label: "Who", format: "addressName" } },
    );
    expect(model.fields?.[0]).toMatchObject({ format: "addressName" });
  });

  it("still needs a label", async () => {
    const model = await show([{ path: "amount" }]);
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });
});
