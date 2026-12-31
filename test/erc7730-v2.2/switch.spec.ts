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
  packed,
  rows,
  uint,
} from "./helpers.js";

const SIG = "f(uint8 kind,bytes data)";

function withSwitch(sw: unknown, field: Record<string, unknown> = {}) {
  return descriptor(CONTRACT, {
    [SIG]: {
      intent: "F",
      fields: [{ path: "data", label: "Payload", ...field, switch: sw }],
    },
  });
}

async function run(sw: unknown, kind: number, data: string, field = {}) {
  return formatWith([withSwitch(sw, field)], {
    data: call(SIG, { kind, data }),
  });
}

const toAmount = {
  "(address to,uint256 amount)": {
    intent: "Send",
    fields: [
      { path: "~.to", label: "To", format: "addressName" },
      { path: "~.amount", label: "Amount", format: "raw" },
    ],
  },
};
const payload = abi("address to,uint256 amount", { to: A, amount: 7n });

describe("switch", () => {
  const sw = {
    expression: "kind",
    cases: {
      "0x01": toAmount,
      "0x02": { label: "Nothing to see", intent: "warning" },
      "0x03": "reject",
      "0x04": { format: "raw" },
      "0x05": { switch: { expression: "#.kind", cases: { "0x05": toAmount } } },
    },
  };

  it("decodes the payload with the matching tuple", async () => {
    const model = await run(sw, 1, payload);
    expect(rows(model)).toEqual([
      "[Payload (Send)]",
      `  To: ${A}`,
      "  Amount: 7",
    ]);
  });

  it("shows a label case without decoding", async () => {
    expect(rows(await run(sw, 2, "0xdead"))).toEqual([
      "Payload: Nothing to see",
    ]);
  });

  it("applies a plain format to the payload", async () => {
    expect(rows(await run(sw, 4, "0xdead"))).toEqual(["Payload: 0xdead"]);
  });

  it("dispatches again on a nested switch", async () => {
    expect(rows(await run(sw, 5, payload)).length).toBe(3);
  });

  it.each([
    ["an explicit reject", 3],
    ["an unmatched value without $default", 9],
  ])("refuses to display %s", async (_name, kind) => {
    const model = await run(sw, kind, payload);
    expect(codes(model)).toEqual(["REJECTED_BY_DESCRIPTOR"]);
    expect(model.fields).toBeUndefined();
  });

  it("falls back to $default", async () => {
    const model = await run(
      { expression: "kind", cases: { $default: { label: "Other" } } },
      9,
      "0x",
    );
    expect(rows(model)).toEqual(["Payload: Other"]);
  });

  it("rejects a payload too short for its tuple", async () => {
    const model = await run(sw, 1, "0x1234");
    expect(codes(model)).toEqual(["INVALID_FOR_INPUT"]);
  });

  it("masks an integer before matching", async () => {
    const model = await run(
      {
        expression: { path: "kind", mask: "0x3f" },
        cases: { "0x01": toAmount },
      },
      0x81,
      payload,
    );
    expect(rows(model).length).toBe(3);
  });

  it("matches byte strings only on identical bytes", async () => {
    const bySlice = (key: string) => ({
      expression: "data.[0:2]",
      cases: { [key]: { format: "raw" }, $default: { label: "other" } },
    });
    expect(rows(await run(bySlice("0x0001"), 0, "0x0001"))).toEqual([
      "Payload: 0x0001",
    ]);
    expect(rows(await run(bySlice("0x01"), 0, "0x0001"))).toEqual([
      "Payload: other",
    ]);
  });

  const oneByte = { type: "packed_uint", length: 1 };

  it("starts the case after the tag a layout node read", async () => {
    const model = await run(
      { expression: oneByte, cases: { "0x81": toAmount } },
      0,
      packed("0x81", payload),
    );
    expect(rows(model).map((r) => r.trim())).toEqual([
      "[Payload (Send)]",
      `To: ${A}`,
      "Amount: 7",
    ]);
  });

  it.each(["0xaa", "$default"])(
    "drops the tag for the plain case '%s'",
    async (key) => {
      const model = await run(
        { expression: oneByte, cases: { [key]: { format: "raw" } } },
        0,
        "0xaabb",
      );
      expect(rows(model)).toEqual(["Payload: 0xbb"]);
    },
  );

  it("reads the following byte in a nested layout node", async () => {
    const model = await run(
      {
        expression: oneByte,
        cases: {
          "0x01": {
            switch: {
              expression: oneByte,
              cases: { "0x02": { format: "raw" } },
            },
          },
        },
      },
      0,
      "0x010203",
    );
    expect(rows(model)).toEqual(["Payload: 0x03"]);
  });

  it("decodes a customEncoding case", async () => {
    const model = await run(
      {
        expression: "kind",
        cases: {
          "0x01": {
            format: "customEncoding",
            params: {
              type: "object",
              entries: [
                {
                  name: "n",
                  label: "N",
                  schema: { type: "packed_uint", length: 2 },
                },
              ],
            },
          },
        },
      },
      1,
      uint(258, 2),
    );
    expect(rows(model)).toEqual(["[Payload]", "  N: 258"]);
  });

  it("addresses the elements of an array tuple with ~.[]", async () => {
    const model = await run(
      {
        expression: "kind",
        cases: {
          "0x01": {
            "(address to,uint256 amount)[]": {
              fields: [{ path: "~.[].to", label: "To", format: "addressName" }],
            },
          },
        },
      },
      1,
      abi("(address to,uint256 amount)[] list", {
        list: [
          { to: A, amount: 1n },
          { to: B, amount: 2n },
        ],
      }),
    );
    expect(rows(model)).toEqual(
      ["[Payload]", "  []", `    To: ${A}`, `    To: ${B}`].map((r) =>
        r.replace("  []", "  []"),
      ),
    );
  });

  it("rejects a field that carries both switch and format", async () => {
    const model = await run(sw, 1, payload, { format: "raw" });
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it("rejects a signed switch expression", async () => {
    const d = descriptor(CONTRACT, {
      "f(int8 kind,bytes data)": {
        fields: [
          {
            path: "data",
            label: "P",
            switch: { expression: "kind", cases: { $default: "reject" } },
          },
        ],
      },
    });
    const model = await formatWith([d], {
      data: call("f(int8 kind,bytes data)", { kind: 1n, data: "0x" }),
    });
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });
});

describe("iteration", () => {
  const SIG2 = "run(bytes commands,bytes[] inputs)";
  const bySibling = {
    path: "inputs.[]",
    label: "Step",
    switch: {
      expression: { path: "commands.[]" },
      cases: {
        "0x00": {
          "(address to)": {
            fields: [{ path: "~.to", label: "To", format: "addressName" }],
          },
        },
      },
    },
  };
  const inputs = [abi("address to", { to: A }), abi("address to", { to: B })];

  it("pairs each element with its command through `.[]`", async () => {
    const d = descriptor(CONTRACT, {
      [SIG2]: { intent: "Run", fields: [bySibling] },
    });
    const model = await formatWith([d], {
      data: call(SIG2, { commands: "0x0000", inputs }),
    });
    expect(rows(model)).toEqual([
      "[]",
      "  [Step]",
      `    To: ${A}`,
      "  [Step]",
      `    To: ${B}`,
    ]);
  });

  it.each(["0x00", "0x000000"])(
    "rejects the commands %s for two inputs",
    async (list) => {
      const d = descriptor(CONTRACT, {
        [SIG2]: { intent: "Run", fields: [bySibling] },
      });
      const model = await formatWith([d], {
        data: call(SIG2, { commands: list, inputs }),
      });
      expect(codes(model)).toEqual(["PARAM_ARRAY_SIZE_MISMATCH"]);
    },
  );

  const bundle = descriptor(
    CONTRACT,
    {
      [SIG2]: {
        intent: "Run",
        fields: [
          {
            iteration: "bundled",
            label: "Steps",
            fields: [
              {
                path: "commands.[]",
                label: "Allow revert",
                separator: "Step {index}",
                format: "enum",
                params: { $ref: "$.metadata.enums.revert", mask: "0x80" },
              },
              {
                path: "inputs.[]",
                label: "Call",
                format: "calldata",
                params: {
                  calleePath: "@.to",
                  selector: {
                    map: "$.metadata.maps.sel",
                    keyPath: "commands.[]",
                    mask: "0x7f",
                  },
                },
              },
            ],
          },
        ],
      },
      "ping(address who)": {
        intent: "Ping",
        fields: [{ path: "who", label: "Who", format: "addressName" }],
      },
    },
    {
      maps: {
        sel: {
          values: {
            "0x00": call("ping(address who)", { who: A }).slice(0, 10),
          },
        },
      },
      enums: {
        revert: { "0x00": "no", "0x80": "yes" },
      },
    },
  );
  const WHO = [{ path: "who", label: "Who", format: "addressName" }];
  // Enum keys for integers are decimal in existing descriptors and hex in the
  // spec examples: both must resolve.
  const who = [abi("address who", { who: A }), abi("address who", { who: B })];

  it("walks parallel arrays in lockstep", async () => {
    const model = await formatWith([bundle], {
      data: call(SIG2, { commands: "0x0080", inputs: who }),
    });
    expect(model.warnings).toBeUndefined();
    expect(rows(model).filter((r) => /^\[|--/.test(r))).toEqual([
      "[Steps]",
      "  -- Step 0",
      "  -- Step 1",
    ]);
    expect(rows(model).join("\n")).toMatch(
      /Allow revert: no[\s\S]*Who: 0x1111/,
    );
    expect(rows(model).join("\n")).toMatch(
      /Allow revert: yes[\s\S]*Who: 0x2222/,
    );
  });

  it.each([
    [
      "switch",
      {
        path: "inputs.[]",
        switch: {
          expression: "commands.[]",
          cases: {
            "0x00": { "(address who)": { intent: "Pay", fields: WHO } },
            $default: { label: "Other" },
          },
        },
      },
    ],
    [
      "interaction",
      {
        interaction: {
          callee: CONTRACT,
          signature: "ping(address)",
          args: [{ path: "inputs.[].[12:32]" }],
        },
      },
    ],
    [
      "customEncoding",
      {
        path: "inputs.[]",
        format: "customEncoding",
        params: {
          type: "object",
          entries: [
            {
              name: "who",
              label: "Who",
              format: "addressName",
              schema: { type: "packed_address", length: 32 },
            },
          ],
        },
      },
    ],
  ])("puts a separator before each %s", async (_, field) => {
    const step = { label: "Step", separator: "Step {index}", ...field };
    const input = { path: "inputs.[]", label: "Input", format: "raw" };
    const d = descriptor(CONTRACT, {
      [SIG2]: {
        intent: "Run",
        fields: [
          { iteration: "bundled", label: "Steps", fields: [step, input] },
        ],
      },
      "ping(address who)": { intent: "Ping", fields: WHO },
    });
    const model = await formatWith([d], {
      data: call(SIG2, { commands: "0x0080", inputs: who }),
    });
    expect(model.warnings).toBeUndefined();
    const out = rows(model);
    expect(out.slice(0, 2)).toEqual(["[Steps]", "  -- Step 0"]);
    expect(out.filter((r) => r.includes("--"))).toHaveLength(2);
  });

  it("rejects bundled arrays of different lengths", async () => {
    const model = await formatWith([bundle], {
      data: call(SIG2, { commands: "0x00", inputs: who }),
    });
    expect(codes(model)).toEqual(["BUNDLED_ARRAY_SIZE_MISMATCH"]);
  });

  it("rejects a command that is not in the map", async () => {
    const model = await formatWith([bundle], {
      data: call(SIG2, { commands: "0x0009", inputs: who }),
    });
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });
});

describe("nested arrays", () => {
  const SIG = "g((address who,uint256[] amounts)[] list)";
  const d = descriptor(CONTRACT, {
    [SIG]: {
      intent: "Nested",
      fields: [{ path: "list.[].amounts.[]", label: "Amount", format: "raw" }],
    },
  });

  it("walks every level", async () => {
    const model = await formatWith([d], {
      data: call(SIG, {
        list: [
          { who: A, amounts: [1n, 2n] },
          { who: A, amounts: [3n] },
        ],
      }),
    });
    expect(model.warnings).toBeUndefined();
    expect(rows(model).filter((r) => r.includes("Amount"))).toEqual([
      "    Amount: 1",
      "    Amount: 2",
      "    Amount: 3",
    ]);
  });
});

describe("lists with nothing to show", () => {
  it("leaves no empty group when every element is hidden", async () => {
    const d = descriptor(CONTRACT, {
      "h(uint256[] list)": {
        intent: "H",
        fields: [
          {
            path: "list.[]",
            label: "Item",
            format: "raw",
            visible: { ifNotIn: [0] },
          },
        ],
      },
    });
    const model = await formatWith([d], {
      data: call("h(uint256[] list)", { list: [0n, 0n] }),
    });
    expect(model.fields).toEqual([]);
  });
});

describe("`~` inside a bundle in a switch case", () => {
  const TUPLE = "(address token,uint256[] amounts,address[] targets)";
  const payload = abi("address token,uint256[] amounts,address[] targets", {
    token: A,
    amounts: [1n, 2n],
    targets: [A, B],
  });
  const withBundle = (...fields: unknown[]) =>
    withSwitch({
      expression: "kind",
      cases: {
        "0x00": {
          [TUPLE]: { fields: [{ iteration: "bundled", fields }] },
        },
      },
    });
  const run = async (d: ReturnType<typeof withSwitch>) =>
    formatWith([d], { data: call(SIG, { kind: 0, data: payload }) });

  const amounts = {
    path: "~.amounts.[]",
    label: "Amount",
    format: "raw",
  };
  const targets = { path: "~.targets.[]", label: "To", format: "raw" };

  it("reads the payload's arrays with `~.`", async () => {
    const model = await run(withBundle(targets, amounts));
    expect(model.warnings).toBeUndefined();
    expect(
      rows(model)
        .map((r) => r.trim())
        .filter((r) => /^(To|Amount):/.test(r)),
    ).toEqual([`To: ${A}`, "Amount: 1", `To: ${B}`, "Amount: 2"]);
  });

  it("reads a sibling of the payload from a param", async () => {
    const model = await run(
      withBundle(targets, {
        ...amounts,
        format: "tokenAmount",
        params: { tokenPath: "~.token" },
      }),
    );
    expect(model.warnings?.map((w) => w.code)).toBeUndefined();
    expect(rows(model).join("\n")).toContain("Amount: 2");
  });
});

describe("array selectors on bytes", () => {
  const SIG3 = "b(bytes data,bytes32 word)";
  const run = async (...fields: Record<string, unknown>[]) =>
    formatWith([descriptor(CONTRACT, { [SIG3]: { intent: "B", fields } })], {
      data: call(SIG3, {
        data: "0x0a0b8c",
        word: "0x" + "11".repeat(32),
      }),
    });
  const byte = (path: string) => ({ path, label: "Byte", format: "raw" });
  const values = (model: Awaited<ReturnType<typeof run>>) =>
    rows(model)
      .map((r) => r.trim())
      .filter((r) => r.startsWith("Byte:"));

  it.each([
    ["data.[0]", "Byte: 10"],
    ["data.[-1]", "Byte: 140"],
    ["#.data.[-3]", "Byte: 10"],
  ])("reads %s as one number", async (path, expected) => {
    const model = await run(byte(path));
    expect(model.warnings).toBeUndefined();
    expect(values(model)).toEqual([expected]);
  });

  it("keeps a slice as bytes", async () => {
    expect(values(await run(byte("data.[0:1]")))).toEqual(["Byte: 0x0a"]);
  });

  it.each(["data.[3]", "data.[-4]"])("rejects %s", async (path) => {
    expect((await run(byte(path))).warnings).toBeDefined();
  });

  it.each(["word.[]", "word.[0]", "word.[-1]"])(
    "does not index a bytes32 with %s",
    async (path) => {
      const model = await run(byte(path));
      expect(values(model)).toEqual([]);
      expect(JSON.stringify(model)).toContain("warning");
    },
  );
});

describe("switch on a string", () => {
  const SIGNATURE = "f(string name,bytes data)";
  const ID = "oneInchV6FeeDynamic";

  function onName(cases: unknown) {
    return descriptor(CONTRACT, {
      [SIGNATURE]: {
        intent: "F",
        fields: [
          {
            path: "data",
            label: "Payload",
            switch: { expression: "name", cases },
          },
        ],
      },
    });
  }

  const run = (cases: unknown, name: string) =>
    formatWith([onName(cases)], {
      data: call(SIGNATURE, { name, data: payload }),
    });

  it("matches the key that is the string itself", async () => {
    expect(rows(await run({ [ID]: toAmount }, ID))).toEqual([
      "[Payload (Send)]",
      `  To: ${A}`,
      "  Amount: 7",
    ]);
  });

  it.each([
    ["differs in case", "oneinchv6feedynamic"],
    ["has a trailing space", `${ID} `],
    ["is the hex of the key's bytes", "0x6f6e65"],
  ])("does not match a value that %s", async (_name, value) => {
    const model = await run({ [ID]: toAmount, one: toAmount }, value);
    expect(codes(model)).toEqual(["REJECTED_BY_DESCRIPTOR"]);
  });
});

describe("switch on a slice of a string", () => {
  it("matches the slice as bytes, so the key is hex", async () => {
    const signature = "f(string name,bytes data)";
    const d = descriptor(CONTRACT, {
      [signature]: {
        intent: "F",
        fields: [
          {
            path: "data",
            label: "Payload",
            switch: {
              expression: "name.[0:3]",
              cases: { "0x6f6e65": toAmount },
            },
          },
        ],
      },
    });
    const data = call(signature, { name: "oneInch", data: payload });
    expect(rows(await formatWith([d], { data }))[1]).toBe(`  To: ${A}`);
  });
});

describe("case keys for values that are not strings", () => {
  it.each(["1", "0b1", "one"])(
    "are invalid unless written in hex: %s",
    async (key) => {
      const model = await run(
        { expression: "kind", cases: { [key]: toAmount } },
        1,
        payload,
      );
      expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
    },
  );
});
