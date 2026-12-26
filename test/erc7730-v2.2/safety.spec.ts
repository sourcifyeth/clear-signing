/** What a signer must not be able to miss in a Safe batch or a delegation. */
import { describe, expect, it } from "vitest";
import { descriptors, problems, withAccount } from "./corpus.js";
import {
  A,
  abi,
  B,
  call,
  codes,
  descriptor,
  formatWith,
  packed,
  rows,
  uint,
} from "./helpers.js";

const MULTISEND = "0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526";
const CALL_ONLY = "0x9641d764fc13c8B624c04430C7356C1C7C8102e2";
const DELEGATION = "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3";

const entry = (operation: number, to: string, value: number, data = "0x") =>
  packed(
    uint(operation, 1),
    to,
    uint(value, 32),
    uint((data.length - 2) / 2, 32),
    data,
  );

const SAFE = "0x41675C099F32341bf84BFc5382aF534df5C7461a";
const EXEC =
  "execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)";
const ZERO = "0x" + "00".repeat(20);

/** A Safe transaction that delegatecalls `to`. */
const viaSafe = (to: string, data: string) =>
  formatWith(descriptors, {
    to: SAFE,
    from: B,
    data: call(EXEC, {
      to,
      value: 0,
      data,
      operation: 1,
      safeTxGas: 0,
      baseGas: 0,
      gasPrice: 0,
      gasToken: ZERO,
      refundReceiver: ZERO,
      signatures: "0x",
    }),
  });

const multiSend = (...entries: string[]) =>
  call("multiSend(bytes transactions)", { transactions: packed(...entries) });

const batch = (to: string, ...entries: string[]) =>
  viaSafe(to, multiSend(...entries));

/** Rows without their indentation. */
const lines = (model: Parameters<typeof rows>[0]) =>
  rows(model).map((r) => r.trim());

describe("MultiSend", () => {
  it("shows the recipient and value of a plain transfer", async () => {
    for (const contract of [MULTISEND, CALL_ONLY]) {
      const out = lines(await batch(contract, entry(0, A, 5)));
      expect(out).toContain(`To: ${A}`);
      expect(out).toContain("Value: 5");
    }
  });

  it("shows which entry is a delegatecall", async () => {
    const out = lines(
      await batch(
        MULTISEND,
        entry(0, A, 0, "0x12345678"),
        entry(1, B, 0, "0x12345678"),
      ),
    );
    expect(out.filter((r) => /Operation|CALL/.test(r))).toEqual([
      "Operation: Delegate call",
      "<DELEGATECALL>",
      "Operation: Call",
      "<CALL>",
      "Operation: Delegate call",
      "<DELEGATECALL>",
    ]);
  });

  it("is described only when it is delegatecalled", async () => {
    const direct = (to: string) =>
      formatWith(descriptors, { to, from: B, data: multiSend(entry(0, A, 5)) });
    expect(codes(await direct(MULTISEND))).toEqual(["CALL_TYPE_MISMATCH"]);
    // MultiSendCallOnly also accepts a normal call.
    expect(codes(await direct(CALL_ONLY))).toEqual([]);
  });

  it("does not describe a token transfer that the Safe delegatecalls", async () => {
    const model = await viaSafe(SAFE.replace("41", "42"), "0xa9059cbb");
    expect(JSON.stringify(model)).toContain("UNDESCRIBED_DELEGATECALL");
  });

  it("warns about a delegatecall that CallOnly would revert on", async () => {
    const model = await batch(CALL_ONLY, entry(1, A, 0, "0x12345678"));
    expect(JSON.stringify(model)).toContain("MUSTMATCH_VIOLATION");
  });

  it("rejects a batch whose last entry is cut short", async () => {
    const whole = entry(0, A, 0, "0x12345678");
    const model = await batch(MULTISEND, whole.slice(0, -2));
    expect(rows(model)).toContain("  !INVALID_FOR_INPUT");
  });
});

describe("DelegationManager", () => {
  const DELEGATOR = "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B";
  const TARGET = "0x" + "33".repeat(20);
  const DELEGATIONS =
    "(address delegate,address delegator,bytes32 authority,(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature)[] chain";
  // `A` and `B` run MetaMask's account code. The target shows who calls it.
  const known = [
    ...withAccount(withAccount(descriptors, A, DELEGATOR), B, DELEGATOR),
    descriptor(TARGET, {
      "ping()": {
        intent: "Ping",
        fields: [{ path: "@.from", label: "Caller", format: "raw" }],
      },
    }),
  ];

  /** One execution for each chain. A chain lists its delegators. */
  const redeem = (
    chains: string[][],
    execution = packed(TARGET, uint(0, 32), call("ping()", {})),
    mode = "0x00",
    list = known,
  ) =>
    formatWith(list, {
      to: DELEGATION,
      from: B,
      data: call(
        "redeemDelegations(bytes[] permissionContexts,bytes32[] modes,bytes[] executionCallDatas)",
        {
          permissionContexts: chains.map((delegators) =>
            abi(DELEGATIONS, {
              chain: delegators.map((delegator, i) => ({
                delegate: B,
                delegator,
                authority: "0x" + "ff".repeat(32),
                // Caveats move the next delegation in the encoding.
                caveats: Array(i + 1).fill({
                  enforcer: DELEGATION,
                  terms: "0x12",
                  args: "0x",
                }),
                salt: 1,
                signature: "0x",
              })),
            }),
          ),
          modes: chains.map(() => mode.padEnd(66, "0")),
          executionCallDatas: chains.map(() => execution),
        },
      ),
    });
  const callers = (model: Parameters<typeof rows>[0]) =>
    lines(model).filter((r) => r.startsWith("Caller"));

  it("names the account as the caller of the target", async () => {
    const model = await redeem([[A]]);
    expect(problems(model)).toEqual([]);
    expect(callers(model)).toEqual([`Caller: ${A}`]);
  });

  it("takes the last delegator of each chain", async () => {
    const model = await redeem([[B, A], [B]]);
    expect(problems(model)).toEqual([]);
    expect(callers(model)).toEqual([`Caller: ${A}`, `Caller: ${B}`]);
  });

  it("uses the sender's own account without a delegation", async () => {
    const model = await redeem([[]]);
    expect(problems(model)).toEqual([]);
    expect(callers(model)).toEqual([`Caller: ${B}`]);
  });

  it("names the account as the caller of every call in a batch", async () => {
    const one = { target: TARGET, value: 0, callData: call("ping()", {}) };
    const batch = abi(
      "(address target,uint256 value,bytes callData)[] executions",
      { executions: [one, one] },
    );
    const model = await redeem([[A]], batch, "0x01");
    expect(problems(model)).toEqual([]);
    expect(callers(model)).toEqual([`Caller: ${A}`, `Caller: ${A}`]);
  });

  it("shows the account but no calls if its code is not known", async () => {
    const model = await redeem([[A]], undefined, undefined, descriptors);
    expect(lines(model)).toContain("!NO_DESCRIPTOR");
    expect(lines(model)).toContain(`Granted by: ${A}`);
    expect(callers(model)).toEqual([]);
  });

  it.each(["0xff", "0xfe"])(
    "rejects the call type %s, which the account reverts on",
    async (mode) => {
      const model = await redeem([[A]], packed(TARGET, "0x12345678"), mode);
      expect(lines(model)).toContain("!REJECTED_BY_DESCRIPTOR");
    },
  );

  it("shows a try-mode execution as one that may continue", async () => {
    const model = await redeem([[A]], undefined, "0x0001");
    expect(lines(model)).toContain("If it fails: Continue");
  });
});

describe("Zodiac Roles", () => {
  const MODULE = "0x4805a4608449a14d76fb3ab55ed9190155cdc0cb";
  const ITS_SAFE = "0x5a209E1DdA43cD42A0867B14C740b14Fe4C1068b";
  const target = descriptor(A, {
    "ping()": {
      intent: "Ping",
      fields: [{ path: "@.from", label: "Caller", format: "raw" }],
    },
  });
  const run = (to: string, data: string, operation: number) =>
    formatWith([...descriptors, target], {
      to: MODULE,
      from: B,
      data: call(
        "execTransactionWithRole(address to,uint256 value,bytes data,uint8 operation,bytes32 roleKey,bool shouldRevert)",
        {
          to,
          value: 0,
          data,
          operation,
          roleKey: "0x" + "00".repeat(32),
          shouldRevert: true,
        },
      ),
    });
  const ping = call("ping()", {});

  it.each([
    ["a call", A, ping, 0],
    ["a delegatecalled batch", MULTISEND, multiSend(entry(0, A, 0, ping)), 1],
  ])("names the Safe as the caller in %s", async (_name, to, data, op) => {
    const model = await run(to, data, op);
    expect(problems(model)).toEqual([]);
    expect(lines(model)).toContain(`Caller: ${ITS_SAFE}`);
  });
});
