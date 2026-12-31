import { describe, expect, it } from "vitest";
import type { DisplayField } from "../../src/types.js";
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

const callee = descriptor(A, {
  "grant(address account,uint256 amount)": {
    intent: "Grant",
    fields: [
      { path: "account", label: "Account", format: "addressName" },
      { path: "amount", label: "Amount", format: "raw" },
      { path: "@.from", label: "Caller", format: "addressName" },
      { path: "@.value", label: "Value", format: "raw" },
    ],
  },
});

describe("operation on calldata", () => {
  const SIG = "exec(address to,bytes data,uint8 operation)";
  const d = descriptor(CONTRACT, {
    [SIG]: {
      intent: "Exec",
      fields: [
        {
          path: "data",
          label: "Call",
          format: "calldata",
          params: {
            calleePath: "to",
            operation: {
              expression: "operation",
              cases: { "0x01": "DELEGATECALL", $default: "CALL" },
            },
          },
        },
      ],
    },
  });
  const data = call("grant(address account,uint256 amount)", {
    account: B,
    amount: 1n,
  });

  it.each([
    [0, "CALL"],
    [1, "DELEGATECALL"],
  ])("maps %i to %s", async (operation, expected) => {
    const model = await formatWith([d, callee], {
      data: call(SIG, { to: A, data, operation }),
      from: B,
      value: 0n,
    });
    expect(rows(model)).toContain(`  <${expected}>`);
  });
});

describe("interaction", () => {
  const SIG = "send(address target,address account,uint256 amount,uint256 fee)";
  const d = descriptor(CONTRACT, {
    [SIG]: {
      intent: "Send",
      fields: [
        {
          label: "Reward",
          interaction: {
            calleePath: "target",
            signature: "grant(address,uint256)",
            args: [{ path: "account" }, { value: 9 }],
            amountPath: "fee",
          },
        },
      ],
    },
  });

  it("builds the call from decoded values", async () => {
    const model = await formatWith([d, callee], {
      data: call(SIG, { target: A, account: B, amount: 1n, fee: 3n }),
      from: B,
    });
    expect(model.warnings).toBeUndefined();
    expect(rows(model).slice(1)).toEqual([
      "  <CALL>",
      "  <Grant>",
      `  Account: ${B}`,
      "  Amount: 9",
      // Without spender, @.from is the contract that makes the call.
      `  Caller: ${CONTRACT}`,
      "  Value: 3",
    ]);
  });

  const withParams = (params: Record<string, unknown>) => {
    const interaction = {
      callee: A,
      signature: "grant(address,uint256)",
      args: [{ path: "account" }, { value: 9 }],
      ...params,
    };
    const format = { fields: [{ label: "Reward", interaction }] };
    return formatWith([descriptor(CONTRACT, { [SIG]: format }), callee], {
      data: call(SIG, { target: A, account: B, amount: 1n, fee: 3n }),
    });
  };

  it.each([
    [{ amount: "a lot" }, "INVALID_DESCRIPTOR"],
    [{ amount: "" }, "INVALID_DESCRIPTOR"],
    [{ amount: "-1" }, "INVALID_DESCRIPTOR"],
    [{ amount: 1.5 }, "INVALID_DESCRIPTOR"],
    [{ amountPath: "" }, "INVALID_FOR_INPUT"],
    [{ amountPath: "missing" }, "INVALID_FOR_INPUT"],
    [{ spender: "" }, "INVALID_DESCRIPTOR"],
    [{ spender: "0x1234" }, "INVALID_DESCRIPTOR"],
    [{ spender: 5 }, "INVALID_DESCRIPTOR"],
    [{ spenderPath: "" }, "INVALID_FOR_INPUT"],
    [{ spenderPath: "missing" }, "INVALID_FOR_INPUT"],
  ])("is an error if %j does not resolve", async (params, code) => {
    const model = await withParams(params);
    expect(codes(model)).toEqual([code]);
    expect(model.fields).toBeUndefined();
  });

  it.each([["5"], ["0x05"], [5]])("has the amount %j", async (amount) => {
    const out = rows(await withParams({ amount, spender: B }));
    expect(out).toContain("  Value: 5");
    expect(out).toContain(`  Caller: ${B}`);
  });

  it.each([
    [{}, undefined],
    [{ chainId: 10 }, 10],
    [{ chainIdPath: "fee" }, 3],
  ])("describes a call on the chain %j", async (params, chainId) => {
    const [reward] = (await withParams(params)).fields as DisplayField[];
    expect(reward.embeddedCalldata?.chainId).toBe(chainId);
  });

  it.each([
    [{ chainIdPath: "missing" }, "INVALID_FOR_INPUT"],
    [{ chainId: 10, chainIdPath: "fee" }, "INVALID_DESCRIPTOR"],
  ])("is an error for the chain %j", async (params, code) => {
    expect(codes(await withParams(params))).toEqual([code]);
  });

  it("dispatches a whole call with a top-level switch", async () => {
    const top = descriptor(CONTRACT, {
      "do(uint8 kind,address who)": {
        switch: {
          expression: "kind",
          cases: {
            "0x00": {
              intent: "Ping",
              fields: [{ path: "who", label: "Who", format: "addressName" }],
            },
            "0x01": {
              interaction: {
                calleePath: "who",
                signature: "grant(address,uint256)",
                args: [{ path: "@.from" }, { value: 1 }],
                amount: "0",
              },
            },
          },
        },
      },
    });
    const at = (kind: number) =>
      formatWith([top, callee], {
        data: call("do(uint8 kind,address who)", { kind, who: A }),
        from: B,
      });
    expect(rows(await at(0))).toEqual([`Who: ${A}`]);
    expect((await at(0)).intent).toBe("Ping");
    expect(rows(await at(1)).join("\n")).toContain(`Account: ${B}`);
    expect(codes(await at(2))).toEqual(["REJECTED_BY_DESCRIPTOR"]);
  });
});

describe("$fallback for short calldata", () => {
  const d = descriptor(CONTRACT, {
    $fallback: { intent: "Fallback", fields: [] },
  });

  it.each(["0x01", "0x010203"])("describes %s", async (data) => {
    expect((await formatWith([d], { data })).intent).toBe("Fallback");
  });

  it("does not describe a call without calldata", async () => {
    const model = await formatWith([d], { data: "0x" });
    expect(model.intent).toBeUndefined();
    expect(codes(model)).toEqual(["CALLDATA_TOO_SHORT"]);
  });
});

describe("$fallback", () => {
  const d = descriptor(CONTRACT, {
    $fallback: {
      switch: {
        expression: { path: "@.data.[0:1]" },
        cases: {
          "0x11": {
            intent: "Do the thing",
            fields: [
              {
                path: "@.data",
                format: "customEncoding",
                params: {
                  type: "object",
                  entries: [
                    {
                      name: "tag",
                      visible: "never",
                      schema: { type: "packed_uint", length: 1 },
                    },
                    {
                      name: "amount",
                      label: "Amount",
                      schema: { type: "packed_uint", length: 1 },
                    },
                  ],
                },
              },
            ],
          },
          $default: "reject",
        },
      },
    },
  });

  it("handles calldata that is shorter than a selector", async () => {
    const model = await formatWith([d], { data: packed("0x11", uint(5, 1)) });
    expect(model.intent).toBe("Do the thing");
    expect(rows(model)).toEqual(["Amount: 5"]);
  });

  it("applies the default case", async () => {
    const model = await formatWith([d], { data: "0x2205" });
    expect(codes(model)).toEqual(["REJECTED_BY_DESCRIPTOR"]);
  });

  it("yields to a matching selector", async () => {
    const both = descriptor(CONTRACT, {
      ...d.display?.formats,
      "ping()": { intent: "Ping", fields: [] },
    });
    const model = await formatWith([both], { data: call("ping()", {}) });
    expect(model.intent).toBe("Ping");
  });
});

describe("operation over an entry shown as an enum", () => {
  const SIG = "run(bytes packed)";
  const uintEntry = (name: string, length: number) => ({
    name,
    schema: { type: "packed_uint", length },
  });
  const d = descriptor(
    CONTRACT,
    {
      [SIG]: {
        intent: "Run",
        fields: [
          {
            path: "packed",
            format: "customEncoding",
            params: {
              type: "object",
              entries: [
                {
                  ...uintEntry("operation", 1),
                  label: "Operation",
                  format: "enum",
                  params: { $ref: "$.metadata.enums.operation" },
                },
                {
                  name: "data",
                  label: "Call",
                  format: "calldata",
                  schema: { type: "packed_bytes", toEnd: true },
                  params: {
                    calleePath: "@.to",
                    operation: {
                      expression: "~.operation",
                      cases: { "0x01": "DELEGATECALL", $default: "CALL" },
                    },
                  },
                },
              ],
            },
          },
        ],
      },
    },
    { enums: { operation: { "0": "Call", "1": "Delegate call" } } },
  );

  // The label is only for display. Matching it instead of the number would fall
  // to $default and show a delegatecall as a plain call.
  it("reads the number, not the label", async () => {
    const model = await formatWith([d], {
      data: call(SIG, { packed: packed(uint(1, 1), "0x12345678") }),
    });
    expect(rows(model)).toContain("Operation: Delegate call");
    expect(rows(model)).toContain("  <DELEGATECALL>");
  });
});

describe("interaction arguments", () => {
  const SIG =
    "f(bytes b,uint256 n,bytes32 w,address a,string s,uint256[] list)";
  const data = call(SIG, {
    b: B + "0102",
    n: 300n,
    w: "0x" + "00".repeat(31) + "07",
    a: B,
    s: "0x12",
    list: [1n, 300n],
  });
  const bind = async (type: string, arg: unknown) => {
    const path = type.endsWith("[]") ? "v.[]" : "v";
    const interaction = { callee: A, signature: `g(${type})`, args: [arg] };
    const model = await formatWith(
      [
        descriptor(
          CONTRACT,
          { [SIG]: { fields: [{ interaction }] } },
          {
            constants: { nine: "9", dead: "0xdead" },
            maps: { m: { $keyType: "uint256", values: { "300": "7" } } },
          },
        ),
        descriptor(A, {
          [`g(${type} v)`]: { fields: [{ path, label: "V", format: "raw" }] },
        }),
      ],
      { data },
    );
    const shown = rows(model).filter((row) => row.includes("V: "));
    return codes(model)[0] ?? shown.map((row) => row.split("V: ")[1]).join();
  };

  it.each([
    ["uint256", { path: "n" }, "300"],
    ["uint8", { path: "n.[31:32]" }, "44"],
    ["uint256", { path: "b.[20:22]" }, "258"],
    ["uint256", { path: "w" }, "7"],
    ["address", { path: "b.[0:20]" }, B],
    ["bytes2", { path: "b.[-2:]" }, "0x0102"],
    ["bytes32", { path: "n.[0:32]" }, "0x" + "012c".padStart(64, "0")],
    ["bytes", { path: "w" }, "0x" + "07".padStart(64, "0")],
    ["string", { path: "s" }, "0x12"],
    ["uint256[]", { path: "list" }, "1,300"],
    ["uint256", { value: "0x09" }, "9"],
    ["uint256", { path: "$.metadata.constants.nine" }, "9"],
    ["string", { path: "$.metadata.constants.nine" }, "9"],
    ["bytes", { path: "$.metadata.constants.dead" }, "0xdead"],
    ["uint256", { value: { map: "$.metadata.maps.m", keyPath: "n" } }, "7"],
    ["uint256", { path: "b.[-2:]" }, "258"],
    ["bool", { value: true }, "true"],
    ["uint256[]", { value: [1, "0x02"] }, "1,2"],
  ])("%s takes %j", async (type, arg, value) => {
    expect(await bind(type, arg)).toBe(value);
  });

  it.each([
    ["uint8", { path: "n" }],
    ["uint8[]", { path: "list" }],
    ["bytes32", { path: "b.[-2:]" }],
    ["bytes32", { path: "n" }],
    ["address", { path: "n" }],
    ["uint256", { path: "a" }],
    ["bytes", { path: "a" }],
    ["bytes20", { path: "a" }],
    ["uint256", { path: "b.[0:0]" }],
    ["uint256", { path: "b.[20:23]" }],
    ["uint256", { path: "b.[-23:]" }],
    ["bytes", { path: "b.[20:23]" }],
    ["uint256", { path: "$.metadata.constants.missing" }],
    ["uint256[3]", { path: "list" }],
    ["uint256", { value: 2 ** 53 }],
    ["string", { path: "b" }],
    ["bytes", { path: "s" }],
    ["uint256", { path: "s" }],
    ["bool", { value: 1 }],
    ["bytes4", { value: "0x09" }],
  ])("%s does not take %j", async (type, arg) => {
    expect(await bind(type, arg)).toBe("INVALID_FOR_INPUT");
  });

  it("rejects a map value without a matching key", async () => {
    const value = { map: "$.metadata.maps.m", keyPath: "w" };
    expect(await bind("uint256", { value })).toBe("INVALID_DESCRIPTOR");
  });
});
