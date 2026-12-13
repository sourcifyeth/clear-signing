/** A field group inside a field group, as in a list of orders of items. */
import { describe, expect, it } from "vitest";
import {
  A,
  B,
  call,
  CONTRACT,
  descriptor,
  formatWith,
  rows,
} from "./helpers.js";

const SIG =
  "f((address maker,(uint8 kind,address token,uint256 amount)[] items)[] orders)";

const item = {
  path: "items.[]",
  fields: [
    {
      path: "amount",
      label: "Amount",
      switch: {
        expression: "kind",
        cases: {
          "0x00": { format: "raw" },
          "0x01": { format: "tokenAmount", params: { tokenPath: "token" } },
        },
      },
    },
    { path: "token", label: "Token", format: "raw" },
  ],
};

const doc = descriptor(CONTRACT, {
  [SIG]: {
    intent: "F",
    fields: [
      {
        path: "orders.[]",
        fields: [{ path: "maker", label: "Maker", format: "raw" }, item],
      },
    ],
  },
});

describe("nested field groups", () => {
  it("resolves paths, lengths and switches against the inner element", async () => {
    const model = await formatWith([doc], {
      data: call(SIG, {
        orders: [
          {
            maker: A,
            items: [
              { kind: 0, token: B, amount: 1n },
              { kind: 1, token: A, amount: 2n },
            ],
          },
          { maker: B, items: [{ kind: 0, token: A, amount: 3n }] },
        ],
      }),
    });
    const shown = rows(model).map((r) => r.trim());
    expect(shown.filter((r) => r.startsWith("Maker:"))).toHaveLength(2);
    expect(shown.filter((r) => r.startsWith("Token:"))).toEqual([
      `Token: ${B}`,
      `Token: ${A}`,
      `Token: ${A}`,
    ]);
    expect(shown.filter((r) => r.startsWith("Amount:"))).toEqual([
      "Amount: 1",
      expect.stringContaining("2"),
      "Amount: 3",
    ]);
  });
});
