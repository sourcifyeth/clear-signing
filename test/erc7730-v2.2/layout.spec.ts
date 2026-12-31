import { describe, expect, it } from "vitest";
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

/** A descriptor showing `bytes data` with the given layout, plus extra fields. */
function layout(params: unknown, extra: unknown[] = [], metadata = {}) {
  return descriptor(
    CONTRACT,
    {
      "f(bytes data)": {
        intent: "F",
        fields: [{ path: "data", format: "customEncoding", params }, ...extra],
      },
    },
    metadata,
  );
}

const entry = (name: string, schema: unknown, rest = {}) => ({
  name,
  schema,
  ...rest,
});
const object = (...entries: unknown[]) => ({ type: "object", entries });
const u = (length: number) => ({ type: "packed_uint", length });
const addr = (length: number) => ({ type: "packed_address", length });

async function run(params: unknown, data: string, extra: unknown[] = []) {
  return formatWith([layout(params, extra)], {
    data: call("f(bytes data)", { data }),
  });
}

describe("customEncoding primitives", () => {
  it("reads unsigned, signed, address and bool entries in order", async () => {
    const model = await run(
      object(
        entry("a", u(2), { label: "A" }),
        entry("b", { type: "packed_int", length: 1 }, { label: "B" }),
        entry("c", addr(20), { label: "C" }),
        entry("d", { type: "packed_bool", length: 1 }, { label: "D" }),
      ),
      packed(uint(65535, 2), "0xff", A, "0x01"),
    );
    expect(model.warnings).toBeUndefined();
    expect(rows(model)).toEqual(["A: 65535", "B: -1", `C: ${A}`, "D: true"]);
  });

  it.each([
    ["a read past the end", object(entry("a", u(4), { label: "A" })), "0x0001"],
    ["trailing bytes", object(entry("a", u(1), { label: "A" })), "0x0102"],
    [
      "dirty high bytes in a 32-byte address",
      object(entry("a", addr(32), { label: "A" })),
      uint(1n << 200n, 32),
    ],
    [
      "a bool other than 0 or 1",
      object(entry("a", { type: "packed_bool", length: 1 })),
      "0x02",
    ],
  ])("rejects %s", async (_name, params, data) => {
    const model = await run(params, data);
    expect(codes(model)).toEqual(["INVALID_FOR_INPUT"]);
    expect(model.fields).toBeUndefined();
  });

  it.each([
    ["a length over 32", object(entry("a", u(33)))],
    ["an address of 21 bytes", object(entry("a", addr(21)))],
    [
      "packed_bytes with two length attributes",
      object(entry("a", { type: "packed_bytes", length: 1, toEnd: true })),
    ],
    [
      "a node that runs to the end but is not last",
      object(
        entry("a", { type: "packed_bytes", toEnd: true }),
        entry("b", u(1)),
      ),
    ],
  ])("treats %s as an invalid descriptor", async (_name, params) => {
    const model = await run(params, "0x01");
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it("skips offset bytes and applies implied schemas", async () => {
    const model = await run(
      object(
        { name: "to", label: "To", format: "addressName", offset: 1 },
        { name: "n", label: "N", format: "duration" },
      ),
      packed("0xaa", uint(BigInt(A), 32), uint(61, 32)),
    );
    expect(rows(model)).toEqual([`To: ${A}`, "N: 00:01:01"]);
  });
});

describe("object and sequence", () => {
  const txs = {
    type: "sequence",
    element: object(
      entry("len", u(1), { visible: "never" }),
      entry(
        "body",
        { type: "packed_bytes", lengthPath: "~.len" },
        { label: "Body" },
      ),
    ),
  };

  it("repeats the element until the buffer is exhausted", async () => {
    const model = await run(txs, "0x01aa02bbcc");
    expect(rows(model)).toEqual(["[]", "  Body: 0xaa", "[]", "  Body: 0xbbcc"]);
  });

  it("decodes an empty buffer to an empty sequence", async () => {
    const model = await run(txs, "0x");
    expect(model.warnings).toBeUndefined();
    expect(rows(model)).toEqual([]);
  });

  it("lets display fields address entries, including from the end", async () => {
    const path = object(
      entry("first", addr(20)),
      entry("hops", {
        type: "sequence",
        element: object(entry("fee", u(3)), entry("token", addr(20))),
      }),
    );
    const model = await run(path, packed(A, uint(500, 3), B), [
      { path: "data.first", label: "In", format: "addressName" },
      { path: "data.hops.[-1].token", label: "Out", format: "addressName" },
      { path: "data.hops.[].fee", label: "Fee", format: "raw" },
    ]);
    expect(rows(model)).toEqual([`In: ${A}`, `Out: ${B}`, "[]", "  Fee: 500"]);
  });

  it("rejects an index outside the sequence", async () => {
    const model = await run(txs, "0x", [
      { path: "data.[0].body", label: "B", format: "raw" },
    ]);
    expect(codes(model).length).toBe(1);
    expect(model.fields).toBeUndefined();
  });

  it("forbids an entry to be displayed both inline and by path", async () => {
    const model = await run(object(entry("a", u(1), { label: "A" })), "0x01", [
      { path: "data.a", label: "A again", format: "raw" },
    ]);
    expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
  });

  it("maps a sibling entry to the selector", async () => {
    const token = descriptor(A, {
      "transfer(address to,uint256 amount)": {
        intent: "Send",
        fields: [{ path: "to", label: "To", format: "addressName" }],
      },
    });
    const outer = layout(
      object(
        entry("kind", u(1), {
          visible: "never",
        }),
        entry("target", addr(20), { label: "Target", format: "addressName" }),
        entry(
          "args",
          { type: "packed_bytes", toEnd: true },
          {
            label: "Call",
            format: "calldata",
            params: {
              calleePath: "~.target",
              selector: { map: "$.metadata.maps.sel", keyPath: "~.kind" },
            },
          },
        ),
      ),
      [],
      { maps: { sel: { values: { "1": "0xa9059cbb" } } } },
    );
    const args = call("transfer(address to,uint256 amount)", {
      to: B,
      amount: 5n,
    }).slice(10);
    const model = await formatWith([outer, token], {
      data: call("f(bytes data)", { data: packed("0x01", A, args) }),
    });
    expect(rows(model).slice(-2)).toEqual(["  <Send>", `  To: ${B}`]);
  });
});

describe("paths into a bytes value", () => {
  const SIG = "f(bytes c,bytes d,uint256[] list)";
  const element = { type: "packed_uint", length: 2 };
  const layout = {
    path: "c",
    visible: "never",
    format: "customEncoding",
    params: { type: "sequence", element },
  };
  const show = (path: string) =>
    formatWith(
      [
        descriptor(CONTRACT, {
          [SIG]: { fields: [layout, { path, label: "V", format: "raw" }] },
        }),
      ],
      {
        data: call(SIG, { c: "0x01020304", d: "0x01020304", list: [1n, 2n] }),
      },
    );

  it.each([
    ["c.[0]", "258"],
    ["c.[-1]", "772"],
    ["d.[0]", "1"],
    ["d.[0:2]", "0x0102"],
  ])("%s is %s", async (path, value) => {
    expect(rows(await show(path))).toEqual([`V: ${value}`]);
  });

  it.each(["c.[0:1]", "c.[0:1].[]", "list.[0:1]", "list.[0:1].[]"])(
    "rejects the array slice %s",
    async (path) => {
      const model = await show(path);
      expect(codes(model)).toEqual(["INVALID_DESCRIPTOR"]);
      expect(model.fields).toBeUndefined();
    },
  );
});
