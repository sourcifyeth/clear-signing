/**
 * Encodes every case of every command table from its own tuple type and
 * formats it. Many commands never occur in the mainnet sample, so this is what
 * catches a mistyped path there. It cannot catch a wrong struct layout.
 */
import { describe, expect, it } from "vitest";
import { parseFunctionSignatureKey } from "../../src/calldata.js";
import type { Descriptor } from "../../src/types.js";
import { descriptors, problems } from "./corpus.js";
import { abi, B, call, formatWith, packed, uint } from "./helpers.js";
import { tagged } from "./provider.js";

interface Input {
  name?: string;
  type: string;
  components?: Input[];
}

/** The address a descriptor is deployed at. */
const deployed = (d: Descriptor): string =>
  d.context?.contract?.deployments?.[0].address ?? "";

/** A small valid value; `flag` picks the branch of bools and mode bytes. */
function sample(input: Input, flag: number): unknown {
  const { type } = input;
  if (type.endsWith("[]")) {
    return [sample({ ...input, type: type.slice(0, -2) }, flag)];
  }
  if (type === "tuple") {
    return Object.fromEntries(
      (input.components ?? []).map((c) => [c.name, sample(c, flag)]),
    );
  }
  if (type === "address") return B;
  if (type === "bool") return flag === 1;
  if (type === "bytes") return "0x" + "11".repeat(43);
  if (type === "bytes32") return "0x" + "22".repeat(32);
  if (type === "uint8") return flag;
  return type.startsWith("int") ? -5 : 7;
}

function encodeTuple(tuple: string, flag: number): string {
  const inputs = (parseFunctionSignatureKey(`f${tuple}`)?.inputs ??
    []) as Input[];
  return abi(
    tuple.slice(1, -1),
    Object.fromEntries(inputs.map((i) => [i.name, sample(i, flag)])),
  );
}

type Cases = Record<string, Record<string, unknown> | string>;

const tupleOf = (c: Record<string, unknown>) =>
  Object.keys(c).find((k) => k.startsWith("(")) ?? "";

/* eslint-disable @typescript-eslint/no-explicit-any */
function table(d: Descriptor, signature: string): Cases {
  const fields = (d.display?.formats as any)[signature].fields;
  return fields[0].fields[1].switch.cases;
}

function find(name: string, deployment: string): Descriptor {
  const found = descriptors.find(
    (d) =>
      d.metadata?.contractName === name &&
      deployed(d).toLowerCase().startsWith(deployment),
  );
  return found ?? expect.unreachable(`no descriptor for ${name}`);
}

const EXECUTE = "execute(bytes commands,bytes[] inputs,uint256 deadline)";
const run = (command: string, input: string) =>
  call(EXECUTE, { commands: command, inputs: [input], deadline: 1 });

const unlock = (action: string, params: string) =>
  abi("bytes actions,bytes[] params", {
    actions: action,
    params: [params],
  });

async function check(d: Descriptor, data: string) {
  const model = await formatWith(
    descriptors,
    {
      to: deployed(d),
      data,
      from: B,
      value: 0n,
    },
    tagged,
  );
  expect(problems(model)).toEqual([]);
}

const routers = [
  ["Universal Router 2.0", find("UniversalRouter", "0x66a9")],
  ["Universal Router 2.1", find("UniversalRouter", "0x2361")],
  ["Metarouter", find("Metarouter", "0x0fef")],
] as const;

describe.each(routers)("%s commands", (_name, d) => {
  const cases = table(d, EXECUTE);
  const tuples = Object.entries(cases).filter(
    // 0x10 takes a list of v4 actions, covered below.
    ([k, c]) => k !== "0x10" && typeof c === "object" && tupleOf(c) !== "",
  ) as [string, Record<string, unknown>][];

  it.each(tuples)("%s", async (command, c) => {
    for (const flag of [0, 1]) {
      await check(d, run(command, encodeTuple(tupleOf(c), flag)));
    }
  });

  it("forwards a sub-plan", async () => {
    const wrap =
      d.metadata?.contractName === "Metarouter"
        ? "(uint8 mode,uint256 value) spend"
        : "address recipient,uint256 amount";
    const inner = encodeTuple(`(${wrap})`, 0);
    await check(
      d,
      run(
        "0x21",
        abi("bytes commands,bytes[] inputs", {
          commands: "0x0b",
          inputs: [inner],
        }),
      ),
    );
  });

  it("rejects an unknown command", async () => {
    const model = await formatWith([d], {
      to: deployed(d),
      data: run("0x3e", "0x"),
    });
    expect(model.warnings?.[0].code).toBe("REJECTED_BY_DESCRIPTOR");
  });

  it("flags a command that may fail", async () => {
    const [command, c] = tuples[0];
    const flagged = "0x" + (Number(command) | 0x80).toString(16);
    const model = await formatWith([d], {
      to: deployed(d),
      data: run(flagged, encodeTuple(tupleOf(c), 0)),
    });
    expect(JSON.stringify(model.fields)).toContain('"value":"yes"');
  });
});

describe.each([routers[0], routers[1]])("%s v4 actions", (_name, d) => {
  const v4 = table(d, EXECUTE)["0x10"] as any;
  const actions = v4["(bytes actions,bytes[] params)"].fields[0].switch.cases;

  it.each(Object.entries(actions).filter(([k]) => k !== "$default"))(
    "%s",
    async (action, c) => {
      for (const flag of [0, 1]) {
        const params = encodeTuple(tupleOf(c as Record<string, unknown>), flag);
        await check(d, run("0x10", unlock(action, params)));
      }
    },
  );
});

describe("v4 PositionManager actions", () => {
  const d = find("v4 PositionManager", "0xbd21");
  const SIG = "modifyLiquidities(bytes unlockData,uint256 deadline)";
  const fields = (d.display?.formats as any)[SIG].fields;
  const actions =
    fields[0].switch.cases.$default["(bytes actions,bytes[] params)"].fields[0]
      .switch.cases;

  it.each(Object.entries(actions).filter(([k]) => k !== "$default"))(
    "%s",
    async (action, c) => {
      const params = encodeTuple(tupleOf(c as Record<string, unknown>), 0);
      await check(
        d,
        call(SIG, { unlockData: unlock(action, params), deadline: 1 }),
      );
    },
  );
});

describe("v3 and v4 position calls through the router", () => {
  const d = routers[0][1];

  it("shows a nested v4 position call", async () => {
    const inner = call("revokeNonce(uint256 nonce)", { nonce: 4 });
    await check(d, run("0x14", inner));
  });

  it.each(["0x11", "0x12"])(
    "forwards %s to the v3 manager",
    async (command) => {
      await check(d, run(command, packed("0x12345678", uint(1, 32))));
    },
  );
});
