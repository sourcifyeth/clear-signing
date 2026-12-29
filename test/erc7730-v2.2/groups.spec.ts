/** A path with a root inside a group: only a path without one is relative. */
import { describe, expect, it } from "vitest";
import { formatEip712 } from "../../src/eip712.js";
import type { DescriptorFieldFormat, TypedData } from "../../src/types.js";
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

const OTHER = "0x3333333333333333333333333333333333333333";
const PING = call("ping()", {});
const callee = descriptor(A, {
  "ping()": {
    fields: ["@.from", "@.value"].map((path) => ({
      path,
      label: path,
      format: "raw",
    })),
  },
});

// `to`, `value` and `data` exist both in the group and at the top level.
const SIG =
  "multi((address to,uint256 value,bytes data)[] calls,(address to,uint256 value,bytes data) one,address to,uint256 value,bytes data,address[] list,uint256[] none)";
const DATA = {
  calls: [{ to: A, value: 3n, data: PING }],
  one: { to: A, value: 3n, data: PING },
  to: B,
  value: 9n,
  data: PING,
  list: [OTHER, B],
  none: [],
};

const inGroup = (
  path: string,
  fields: Record<string, unknown>[],
  metadata = {},
) =>
  formatWith(
    [
      descriptor(
        CONTRACT,
        { [SIG]: { intent: "M", fields: [{ path, label: "G", fields }] } },
        metadata,
      ),
      callee,
    ],
    { data: call(SIG, DATA) },
  );

const GROUPS = ["calls.[]", "#.calls.[]", "one", "#.one", "calls.[0]"];

describe.each(GROUPS)("a field of the group '%s'", (path) => {
  const raw = (path: string) => ({ path, label: path, format: "raw" });

  it("has a path that is relative without a root", async () => {
    const model = await inGroup(path, [
      raw("value"),
      raw("#.value"),
      raw("#.list.[0]"),
      raw("#.list.[-1]"),
      raw("#.data.[:2]"),
    ]);
    expect(rows(model)).toEqual([
      "[G]",
      "  value: 3",
      "  #.value: 9",
      `  #.list.[0]: ${OTHER}`,
      `  #.list.[-1]: ${B}`,
      `  #.data.[:2]: ${PING.slice(0, 6)}`,
    ]);
  });

  it.each([
    ["to", "value", A, 3],
    ["#.to", "#.value", B, 9],
    ["#.list.[0]", "value", OTHER, 3],
  ])(
    "has the params %s and %s",
    async (spenderPath, amountPath, from, value) => {
      const params = { callee: A, spenderPath, amountPath };
      const model = await inGroup(path, [
        { path: "data", label: "C", format: "calldata", params },
      ]);
      expect(rows(model).slice(2)).toEqual([
        `    @.from: ${from}`,
        `    @.value: ${value}`,
      ]);
    },
  );

  it.each([
    ["value", "5"],
    ["#.value", "6"],
  ])("has the map key %s", async (keyPath, value) => {
    const amount = { map: "$.metadata.maps.m", keyPath };
    const params = { callee: A, amount, operation: "CALL" };
    const model = await inGroup(
      path,
      [{ path: "data", label: "C", format: "calldata", params }],
      { maps: { m: { values: { 3: "5", 9: "6" } } } },
    );
    expect(rows(model)).toContain(`    @.value: ${value}`);
  });

  it.each([
    ["value", "to", "Three", A],
    ["#.value", "#.to", "Nine", B],
  ])("has the switch %s", async (expression, spenderPath, label, from) => {
    const params = { callee: A, spenderPath, amount: "0" };
    const cases = {
      "0x03": { label: "Three", format: "calldata", params },
      "0x09": { label: "Nine", format: "calldata", params },
    };
    const model = await inGroup(path, [
      { path: "data", switch: { expression, cases } },
    ]);
    expect(rows(model).slice(1, 3)).toEqual([
      `  ${label}: ${PING}`,
      `    @.from: ${from}`,
    ]);
  });

  it.each([
    ["to", "value", A, "3"],
    ["#.to", "#.value", B, "9"],
    ["#.list.[0]", "#.value", OTHER, "9"],
  ])("has the interaction %s", async (spenderPath, arg, from, value) => {
    const interaction = {
      callee: A,
      signature: "ping()",
      args: [],
      spenderPath,
      amountPath: arg,
    };
    const model = await inGroup(path, [{ label: "I", interaction }]);
    expect(rows(model).slice(3)).toEqual([
      `    @.from: ${from}`,
      `    @.value: ${value}`,
    ]);
  });

  it("has the interaction argument '#.list', which may be empty", async () => {
    const signature = "pay(address[] list,uint256[] none)";
    const interaction = {
      callee: A,
      signature,
      args: [{ path: "#.list" }, { path: "#.none" }],
    };
    const model = await inGroup(path, [{ label: "I", interaction }]);
    const { list, none } = DATA;
    expect(rows(model)[1]).toBe(`  I: ${call(signature, { list, none })}`);
  });
});

it("a group in a switch case can use every root", async () => {
  const signature = "f(uint8 kind,address who,(address to) pair,bytes data)";
  const tuple = "((address to) pair,address who)";
  const raw = (path: string) => ({ path, label: path, format: "raw" });
  const fields = [
    { path: "~.pair", fields: [raw("to"), raw("~.who"), raw("#.who")] },
    { path: "#.pair", fields: [raw("to")] },
  ];
  const d = descriptor(CONTRACT, {
    [signature]: {
      intent: "F",
      fields: [
        {
          path: "data",
          label: "D",
          switch: {
            expression: "kind",
            cases: { "0x01": { [tuple]: { fields } } },
          },
        },
      ],
    },
  });
  const data = abi("(address to) pair,address who", {
    pair: { to: A },
    who: B,
  });
  const model = await formatWith([d], {
    data: call(signature, { kind: 1, who: OTHER, pair: { to: OTHER }, data }),
  });
  expect(codes(model)).toEqual([]);
  expect(rows(model).filter((row) => row.includes(": "))).toEqual([
    expect.stringContaining(`to: ${A}`),
    expect.stringContaining(`~.who: ${B}`),
    expect.stringContaining(`#.who: ${OTHER}`),
    expect.stringContaining(`to: ${OTHER}`),
  ]);
});

describe.each(["calls.[]", "#.one"])("a message group '%s'", (path) => {
  const type =
    "Multi(Call[] calls,Call one,address to,uint256 value,address[] list)Call(address to,uint256 value,bytes data)";
  const field = (path: string, name: string) => ({ name: path, type: name });
  const typedData: TypedData = {
    account: B,
    domain: { chainId: 1, verifyingContract: CONTRACT },
    primaryType: "Multi",
    types: {
      Multi: [
        field("calls", "Call[]"),
        field("one", "Call"),
        field("to", "address"),
        field("value", "uint256"),
        field("list", "address[]"),
      ],
      Call: [
        field("to", "address"),
        field("value", "uint256"),
        field("data", "bytes"),
      ],
    },
    message: {
      calls: [{ to: A, value: "3", data: PING }],
      one: { to: A, value: "3", data: PING },
      to: B,
      value: "9",
      list: [OTHER, B],
    },
  };
  const inMessage = (child: DescriptorFieldFormat) =>
    formatEip712(
      typedData,
      {
        context: {
          eip712: { deployments: [{ chainId: 1, address: CONTRACT }] },
        },
        display: {
          formats: {
            [type]: { fields: [{ path, label: "G", fields: [child] }] },
          },
        },
      },
      undefined,
      (inner) => formatWith([callee], inner),
    );

  it.each([
    ["value", "3"],
    ["#.value", "9"],
    ["#.list.[-1]", B],
  ])("has the field %s", async (path, value) => {
    const model = await inMessage({ path, label: "F", format: "raw" });
    expect(rows(model)).toEqual(["[G]", `  F: ${value}`]);
  });

  it.each([
    ["to", "value", A, 3],
    ["#.to", "#.value", B, 9],
    ["#.list.[0]", "value", OTHER, 3],
  ])(
    "has the params %s and %s",
    async (spenderPath, amountPath, from, value) => {
      const model = await inMessage({
        path: "data",
        label: "C",
        format: "calldata",
        params: { calleePath: "to", spenderPath, amountPath },
      });
      expect(rows(model).slice(2)).toEqual([
        `    @.from: ${from}`,
        `    @.value: ${value}`,
      ]);
    },
  );

  it("does not show a call whose spender does not resolve", async () => {
    const model = await inMessage({
      path: "data",
      label: "C",
      format: "calldata",
      params: { calleePath: "to", spenderPath: "missing" },
    });
    expect(JSON.stringify(model)).toContain("FORMAT_PARAM_RESOLUTION_ERROR");
    expect(JSON.stringify(model)).not.toContain("embeddedCalldata");
  });
});
