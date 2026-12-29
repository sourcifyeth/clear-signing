/** `callTypes`, delegatecalls and the container values of nested calls. */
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
  rows,
} from "./helpers.js";

const container = ["@.from", "@.to", "@.value", "@.chainId"].map((path) => ({
  path,
  label: path,
  format: "raw",
}));
const PING = call("ping()", {});

const callee = (spec: Record<string, unknown> = {}, address = A) =>
  descriptor(address, {
    "ping()": { intent: "Ping", fields: container, ...spec },
  });

const SIG = "run(address to,uint256 value,bytes data)";
const caller = (
  params: Record<string, unknown>,
  field: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) =>
  descriptor(CONTRACT, {
    [SIG]: {
      intent: "Run",
      fields: [
        {
          path: "data",
          label: "Call",
          format: "calldata",
          params: { calleePath: "to", ...params },
          ...field,
        },
      ],
    },
    ...extra,
  });

const run = (d: ReturnType<typeof caller>[], to = A, data = PING) =>
  formatWith(d, {
    data: call(SIG, { to, value: 3n, data }),
    from: B,
    value: 7n,
  });

const CALL = { operation: "CALL" };
const DELEGATE = { operation: "DELEGATECALL" };
const INTERACTION = {
  format: undefined,
  params: undefined,
  path: undefined,
  interaction: { calleePath: "to", signature: "ping()", args: [] },
};

describe("container values in a nested call", () => {
  it("are those of a new call in a CALL", async () => {
    const params = { ...CALL, amountPath: "value" };
    const model = await run([caller(params), callee()]);
    expect(rows(model).slice(1)).toEqual([
      "  <CALL>",
      "  <Ping>",
      `  @.from: ${CONTRACT}`,
      `  @.to: ${A}`,
      "  @.value: 3",
      "  @.chainId: 1",
    ]);
  });

  it("takes the caller from a spender", async () => {
    const params = { spenderPath: "@.from", amount: "0" };
    const out = rows(await run([caller(params), callee()]));
    expect(out).toContain("  @.value: 0");
    expect(out).toContain(`  @.from: ${B}`);
  });

  it("has no value unless the field names one", async () => {
    for (const d of [caller(CALL), caller({}, INTERACTION)]) {
      const out = rows(await run([d, callee()]));
      expect(out).toContain("  !CONTAINER_MISSING_REQUIRED_PATH");
    }
  });

  it("has no caller if a calldata field names no operation", async () => {
    const fields = [{ path: "@.from", label: "@.from", format: "raw" }];
    const target = callee({ fields });
    const old = rows(await run([caller({}), target]));
    expect(old).toContain("  !CONTAINER_MISSING_REQUIRED_PATH");
    for (const d of [caller(CALL), caller({}, INTERACTION)]) {
      const out = rows(await run([d, target]));
      expect(out).toContain(`  @.from: ${CONTRACT}`);
    }
  });

  it("shows empty calldata as such, with the callee", async () => {
    const model = await run(
      [caller({ amountPath: "value" }), callee()],
      A,
      "0x",
    );
    expect(rows(model)[0]).toBe("Call: 0x");
    expect(model.fields?.[0]).toMatchObject({
      embeddedCalldata: { callee: A, display: { warnings: [{}] } },
    });
  });

  it("are unchanged in a DELEGATECALL", async () => {
    const model = await run([
      // The amount and the spender are ignored.
      caller({ ...DELEGATE, amountPath: "value", spenderPath: "to" }),
      callee({ callTypes: ["DELEGATECALL"] }),
    ]);
    expect(rows(model).slice(1)).toEqual([
      "  <DELEGATECALL>",
      "  <Ping>",
      `  @.from: ${B}`,
      `  @.to: ${CONTRACT}`,
      "  @.value: 7",
      "  @.chainId: 1",
    ]);
  });

  it("give `@.data` of the nested call", async () => {
    const target = callee({
      fields: [{ path: "@.data", label: "Data", format: "raw" }],
    });
    expect(rows(await run([caller({}), target]))).toContain(`  Data: ${PING}`);
  });
});

describe("callTypes", () => {
  it("defaults to CALL, so a delegatecall is not described", async () => {
    const model = await run([caller(DELEGATE), callee()]);
    expect(rows(model).slice(1)).toEqual([
      "  <DELEGATECALL>",
      "  !CALL_TYPE_MISMATCH",
    ]);
    expect(JSON.stringify(model)).toContain("UNDESCRIBED_DELEGATECALL");
  });

  it("does not fall through to $fallback", async () => {
    const target = descriptor(A, {
      "ping()": { intent: "Ping", fields: [] },
      $fallback: {
        intent: "Fallback",
        callTypes: ["CALL", "DELEGATECALL"],
        fields: [],
      },
    });
    const out = rows(await run([caller(DELEGATE), target])).join("\n");
    expect(out).toContain("!CALL_TYPE_MISMATCH");
    expect(out).not.toContain("Fallback");
  });

  it("covers a transaction to an entry for delegatecalls only", async () => {
    const d = callee({ callTypes: ["DELEGATECALL"] });
    const model = await formatWith([d], { to: A, data: PING });
    expect(codes(model)).toEqual(["CALL_TYPE_MISMATCH"]);
    expect(model.fields).toBeUndefined();
  });

  it("counts a contract that delegatecalls itself as a CALL", async () => {
    const d = caller(DELEGATE, {}, { "ping()": { fields: container } });
    const model = await run([d], CONTRACT);
    expect(rows(model)).toContain(`  @.from: ${B}`);
    expect(rows(model)).toContain("  @.value: 7");
    expect(JSON.stringify(model)).not.toContain("DELEGATECALL_");
    expect(JSON.stringify(model)).not.toContain("_DELEGATECALL");
  });
});

describe("a hidden delegatecall", () => {
  const allowed = callee({ callTypes: ["DELEGATECALL"] });
  const hidden = { visible: "never", label: undefined };

  it("is shown with a warning", async () => {
    const model = await run([caller(DELEGATE, hidden), allowed]);
    expect(model.fields?.[0]).toMatchObject({
      warning: { code: "HIDDEN_DELEGATECALL" },
    });
  });

  it("is still reported as undescribed", async () => {
    const model = await run([caller(DELEGATE, hidden), callee()]);
    expect(model.fields?.[0]).toMatchObject({
      warning: { code: "UNDESCRIBED_DELEGATECALL" },
    });
  });

  it("is found inside a hidden switch", async () => {
    const field = {
      format: undefined,
      params: undefined,
      visible: "never",
      switch: {
        expression: "value",
        cases: {
          "0x03": {
            format: "calldata",
            params: { calleePath: "to", ...DELEGATE },
          },
        },
      },
    };
    const model = await run([caller({}, field), allowed]);
    expect(JSON.stringify(model)).toContain("HIDDEN_DELEGATECALL");
  });

  const BAD_PARAMS = [
    { calleePath: "missing" },
    { calleePath: "#.to", chainIdPath: "missing" },
  ];
  /** The same call as a field, in a switch and in an entry. */
  const places = (params: Record<string, unknown>) => {
    const nested = { format: "calldata", params };
    const data = { visible: "never", format: undefined, params: undefined };
    const entry = { name: "all", ...nested, ...hidden };
    return [
      { ...hidden, params },
      { ...data, switch: { expression: "value", cases: { "0x03": nested } } },
      {
        ...hidden,
        format: "customEncoding",
        params: {
          type: "object",
          entries: [{ ...entry, schema: { type: "packed_bytes", length: 4 } }],
        },
      },
    ];
  };

  it.each(BAD_PARAMS)("is shown if %j does not resolve", async (bad) => {
    const byValue = {
      expression: "#.value",
      cases: { "0x03": "DELEGATECALL" },
    };
    for (const operation of ["DELEGATECALL", byValue]) {
      for (const field of places({ ...bad, operation })) {
        const model = await run([caller({}, field), allowed]);
        expect(model.warnings).toBeUndefined();
        expect(model.fields).toEqual([
          expect.objectContaining({
            value: PING,
            embeddedCalldata: { display: {}, operation: "DELEGATECALL" },
            warning: expect.objectContaining({
              code: "FORMAT_PARAM_RESOLUTION_ERROR",
            }),
          }),
        ]);
      }
    }
  });

  it.each(BAD_PARAMS)("stays hidden as a CALL if %j is bad", async (bad) => {
    for (const params of [bad, { ...bad, operation: "CALL" }]) {
      for (const field of places(params)) {
        const model = await run([caller({}, field), callee()]);
        expect(model.warnings).toBeUndefined();
        expect(model.fields).toEqual([]);
      }
    }
  });

  it.each([
    [{ expression: "#.missing", cases: {} }, "INVALID_DESCRIPTOR"],
    [{ expression: "#.value", cases: { "0x00": "CALL" } }, "INVALID_FOR_INPUT"],
    ["CREATE", "INVALID_DESCRIPTOR"],
  ])("is an error if the operation %j is not known", async (op, code) => {
    for (const calleePath of ["#.to", "missing"]) {
      for (const field of places({ calleePath, operation: op })) {
        const model = await run([caller({}, field), allowed]);
        expect(codes(model)).toEqual([code]);
      }
    }
  });

  it("is an error in an interaction that does not resolve", async () => {
    const interaction = {
      calleePath: "missing",
      signature: "ping()",
      args: [],
      ...DELEGATE,
    };
    const field = { ...hidden, format: undefined, params: undefined };
    const model = await run([caller({}, { ...field, interaction }), allowed]);
    expect(codes(model)).toEqual(["INVALID_FOR_INPUT"]);
  });

  it("is shown if a definition describes the elements of an array", async () => {
    const signature = "all(bytes[] list)";
    const params = { callee: A, ...DELEGATE };
    const d = descriptor(CONTRACT, {
      [signature]: {
        fields: [
          {
            path: "list.[]",
            $ref: "$.display.definitions.call",
            visible: "never",
          },
        ],
      },
    });
    const definitions = { call: { format: "calldata" as const, params } };
    d.display = { ...d.display, definitions };
    const data = call(signature, { list: [PING] });
    const model = await formatWith([d, allowed], { data, from: B, value: 7n });
    expect(JSON.stringify(model)).toContain("HIDDEN_DELEGATECALL");
  });

  it("does not matter for a call, or for a call to itself", async () => {
    expect((await run([caller({}, hidden), callee()])).fields).toEqual([]);
    const self = caller(DELEGATE, hidden, { "ping()": { fields: [] } });
    expect((await run([self], CONTRACT)).fields).toEqual([]);
  });
});

describe("operation", () => {
  it.each(["CREATE", "CREATE2", "CALLCODE"])("cannot be %s", async (name) => {
    const model = await run([caller({ operation: name }), callee()]);
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it("is never assumed when no case matches", async () => {
    const operation = { expression: "value", cases: { "0x00": "CALL" } };
    const model = await run([caller({ operation }), callee()]);
    expect(codes(model)).toEqual(["INVALID_FOR_INPUT"]);
  });
});

describe("a param of a nested call", () => {
  const field = async (params: Record<string, unknown>) => {
    const model = await run([caller(params), callee()]);
    return model.fields?.[0] as DisplayField;
  };

  it.each([
    [{ amountPath: "missing" }, "amount"],
    // The slice starts after the end of the data, so it is empty.
    [{ amountPath: "data.[90:]" }, "amount"],
    [{ amount: "a lot" }, "amount"],
    [{ amount: "" }, "amount"],
    [{ amount: "-1" }, "amount"],
    [{ amount: 1.5 }, "amount"],
    [{ spenderPath: "missing" }, "spender"],
    [{ spenderPath: "" }, "spender"],
    [{ spenderPath: "data.[:4]" }, "spender"],
    [{ spender: "0x1234" }, "spender"],
    [{ calleePath: "missing" }, "callee"],
    [{ chainIdPath: "missing" }, "chainId"],
    [{ chainIdPath: "" }, "chainId"],
  ])("is an error if %j does not resolve", async (params, name) => {
    const row = await field(params);
    expect(row.value).toBe(PING);
    expect(row.warning).toEqual({
      code: "FORMAT_PARAM_RESOLUTION_ERROR",
      message: `${name} or ${name}Path param could not be resolved`,
    });
    expect(row.embeddedCalldata).toBeUndefined();
  });

  it.each([{ selectorPath: "missing" }, { selector: "0x12" }])(
    "is an error if %j does not resolve",
    async (params) => {
      const model = await run([caller(params), callee()]);
      expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
      expect(model.fields).toBeUndefined();
    },
  );

  it.each([
    ["5", "5"],
    ["0x05", "5"],
    ["0", "0"],
    [5, "5"],
  ])("can be the literal amount %j", async (amount, shown) => {
    const out = rows(await run([caller({ ...CALL, amount }), callee()]));
    expect(out).toContain(`  @.value: ${shown}`);
  });

  it.each(["5", 5])("can be the map entry %j", async (entry) => {
    const lookup = (map: string) => ({
      map: `$.metadata.maps.${map}`,
      keyPath: "@.chainId",
    });
    const d = caller({ amount: lookup("fee"), spender: lookup("sender") });
    d.metadata = {
      maps: { fee: { values: { 1: entry } }, sender: { values: { 1: B } } },
    };
    const out = rows(await run([d, callee()]));
    expect(out).toContain("  @.value: 5");
    expect(out).toContain(`  @.from: ${B}`);
  });

  it("is ignored in a DELEGATECALL if it is an amount or a spender", async () => {
    const model = await run([
      caller({ ...DELEGATE, amountPath: "missing", spenderPath: "missing" }),
      callee({ callTypes: ["DELEGATECALL"] }),
    ]);
    expect(rows(model)).toContain("  @.value: 7");
    expect(rows(model)).toContain(`  @.from: ${B}`);
  });
});

describe("`senderAddress` in a nested call", () => {
  const ME = "0x" + "00".repeat(19) + "01";
  const owner = {
    path: "@.to",
    label: "Owner",
    format: "addressName",
    params: { senderAddress: "@.to" },
  };
  const target = callee({ fields: [owner] });

  it("does not call a contract the sender", async () => {
    const model = await run([caller(CALL), target]);
    expect(rows(model)).toContain(`  Owner: ${CONTRACT}`);
    expect(JSON.stringify(model)).not.toContain('"Sender"');
  });

  it("names the contract", async () => {
    const resolveLocalName = async (address: string) =>
      address === CONTRACT.toLowerCase()
        ? { name: "Router", typeMatch: true }
        : null;
    const model = await formatWith(
      [caller(CALL), target],
      { data: call(SIG, { to: A, value: 3n, data: PING }), from: B },
      { resolveLocalName },
    );
    expect(rows(model)).toContain("  Owner: Router");
  });

  it("still shows the account that sends the transaction", async () => {
    const model = await run([caller({ spenderPath: "@.from" }), target]);
    expect(rows(model)).toContain("  Owner: Sender");
  });

  it("does not change a transaction without nested calls", async () => {
    const d = descriptor(A, {
      "f(address to)": {
        intent: "F",
        fields: [{ ...owner, path: "to", params: { senderAddress: ME } }],
      },
    });
    const data = call("f(address to)", { to: ME });
    for (const from of [B, undefined]) {
      const model = await formatWith([d], { to: A, data, from });
      expect(rows(model)).toEqual(["Owner: Sender"]);
    }
  });
});
