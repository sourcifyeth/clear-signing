/** Keys of `cases` and maps, `visible` on decoded fields, `interaction`. */
import { describe, expect, it } from "vitest";
import {
  A,
  abi,
  B,
  call,
  codes,
  CONTRACT,
  descriptor,
  formatWith,
  rows,
} from "./helpers.js";

/** Shows `token` picked from a map by the value of one parameter. */
function byMap(type: string, value: unknown, keys: string[], mask?: string) {
  const signature = `f(${type} key,bytes data)`;
  const values = Object.fromEntries(keys.map((k) => [k, "0xa9059cbb"]));
  const d = descriptor(
    CONTRACT,
    {
      [signature]: {
        intent: "F",
        fields: [
          {
            path: "data",
            label: "Call",
            format: "calldata",
            params: {
              callee: A,
              selector: { map: "$.metadata.maps.m", keyPath: "key", mask },
            },
          },
        ],
      },
    },
    { maps: { m: { values } } },
  );
  return formatWith([d], {
    data: call(signature, { key: value, data: "0x" }),
  });
}

describe("map keys", () => {
  it.each([
    ["uint8", 11n, "0x000b"],
    ["bool", true, "True"],
    ["address", B, B.toUpperCase().replace("0X", "0x")],
    ["bytes2", "0x0001", "0x0001"],
    ["string", "USDC", "USDC"],
  ])("match a %s by value", async (type, value, key) => {
    const model = await byMap(type, value, [key]);
    expect(rows(model)[0]).toBe("Call: 0xa9059cbb");
  });

  it.each([
    ["bytes2", "0x0001", ["0x01"]],
    ["string", "usdc", ["USDC"]],
    ["uint8", 1n, ["1", "0x01"]],
  ])("reject a %s with the value %s and the keys %s", async (type, v, keys) => {
    expect(codes(await byMap(type, v, keys))).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it("apply the mask first", async () => {
    const model = await byMap("uint8", 0x8bn, ["11"], "0x7f");
    expect(rows(model)[0]).toBe("Call: 0xa9059cbb");
  });
});

const SIG = "f(uint8 kind,bytes data)";
const payload = abi("address to", { to: A });
const field = (rest: Record<string, unknown>) =>
  descriptor(CONTRACT, {
    [SIG]: { intent: "F", fields: [{ path: "data", label: "P", ...rest }] },
  });
const run = (rest: Record<string, unknown>, kind = 1, data = payload) =>
  formatWith([field(rest)], { data: call(SIG, { kind, data }) });

describe("two case keys for one value", () => {
  const cases = { "0x01": "reject", "0x0001": { label: "Safe to sign" } };

  it("are invalid for an integer", async () => {
    const model = await run({ switch: { expression: "kind", cases } });
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it("are different byte strings", async () => {
    const sw = { expression: "data.[0:2]", cases };
    expect(rows(await run({ switch: sw }, 1, "0x0001"))).toEqual([
      "P: Safe to sign",
    ]);
  });
});

describe("visible on a switch", () => {
  const to = { path: "~.to", label: "To", format: "raw" };
  const sw = {
    expression: "kind",
    cases: { "0x01": { "(address to)": { fields: [to] } } },
  };

  it.each([
    ["never", 0],
    [{ ifNotIn: [payload] }, 0],
    [{ ifNotIn: ["0x"] }, 1],
    [{ mustMatch: [payload] }, 0],
  ])("compares the value before decoding: %j", async (visible, shown) => {
    const model = await run({ switch: sw, visible });
    expect(model.warnings).toBeUndefined();
    expect(model.fields).toHaveLength(shown);
  });

  it("still decodes a hidden field", async () => {
    const hidden = { switch: sw, visible: "never" };
    expect(codes(await run(hidden, 1, "0x12"))).toEqual(["INVALID_FOR_INPUT"]);
    expect(codes(await run(hidden, 2))).toEqual(["REJECTED_BY_DESCRIPTOR"]);
  });
});

describe("arrays in an interaction", () => {
  const SEND = "send(address token,address[] tos,uint256[] amounts)";
  const show = (path: string) => ({ path, label: path, format: "raw" });
  const token = descriptor(A, {
    "transfer(address to,uint256 amount)": {
      intent: "Send",
      fields: [show("to"), show("amount")],
    },
    "batchTransfer(address[] tos,uint256[] amounts)": {
      intent: "Batch",
      fields: [show("amounts.[]")],
    },
  });
  const send = (spec: Record<string, unknown>, amounts = [1n, 2n]) =>
    formatWith([descriptor(CONTRACT, { [SEND]: { fields: [spec] } }), token], {
      data: call(SEND, { token: A, tos: [A, B], amounts }),
    });
  const each = (path?: string) => ({
    path,
    interaction: {
      calleePath: "token",
      signature: "transfer(address,uint256)",
      args: [{ path: "tos.[]" }, { path: "amounts.[]" }],
    },
  });

  it("makes one call for each element", async () => {
    const out = rows(await send(each("tos.[]"))).map((r) => r.trim());
    expect(out.filter((r) => /^(to|amount):/.test(r))).toEqual([
      `to: ${A}`,
      "amount: 1",
      `to: ${B}`,
      "amount: 2",
    ]);
  });

  it("passes whole arrays to one call", async () => {
    const model = await send({
      interaction: {
        calleePath: "token",
        signature: "batchTransfer(address[],uint256[])",
        args: [{ path: "tos" }, { path: "amounts" }],
      },
    });
    const out = rows(model).map((r) => r.trim());
    expect(out.filter((r) => r === "<Batch>")).toHaveLength(1);
    expect(out).toContain("amounts.[]: 2");
  });

  it("rejects `.[]` in a field that does not iterate", async () => {
    expect(codes(await send(each()))).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it("rejects arrays of different lengths", async () => {
    expect(codes(await send(each("tos.[]"), [1n]))).toEqual([
      "PARAM_ARRAY_SIZE_MISMATCH",
    ]);
  });

  it("does not take a visibility rule", async () => {
    const model = await send({
      ...each("tos.[]"),
      visible: { ifNotIn: [0] },
    });
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it("lets a nested field use the element of the field around it", async () => {
    const OUTER = "g((uint256 amount)[] details,address[] tokens,uint8 k)";
    const d = descriptor(CONTRACT, {
      [OUTER]: {
        fields: [
          {
            path: "details.[]",
            fields: [
              {
                path: "amount",
                label: "Amount",
                switch: {
                  expression: "#.k",
                  cases: {
                    "0x01": {
                      format: "tokenAmount",
                      params: { tokenPath: "#.tokens.[]" },
                    },
                  },
                },
              },
              { path: "#.k", label: "K" },
            ],
          },
        ],
      },
    });
    const model = await formatWith([d], {
      data: call(OUTER, {
        details: [{ amount: 1n }, { amount: 2n }],
        tokens: [A, B],
        k: 1,
      }),
    });
    expect(JSON.stringify(model.fields)).toContain(B);
  });
});
