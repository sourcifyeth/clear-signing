/** What a signer must not be able to miss in a Safe batch or a delegation. */
import { describe, expect, it } from "vitest";
import { descriptors, problems } from "./corpus.js";
import {
  A,
  abi,
  B,
  call,
  codes,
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
  const redeem = (mode: string, execution: string) =>
    formatWith(descriptors, {
      to: DELEGATION,
      from: B,
      data: call(
        "redeemDelegations(bytes[] permissionContexts,bytes32[] modes,bytes[] executionCallDatas)",
        {
          permissionContexts: [
            abi(
              "(address delegate,address delegator,bytes32 authority,(address enforcer,bytes terms,bytes args)[] caveats,uint256 salt,bytes signature)[] chain",
              {
                chain: [
                  {
                    delegate: B,
                    delegator: A,
                    authority: "0x" + "ff".repeat(32),
                    caveats: [],
                    salt: 1,
                    signature: "0x",
                  },
                ],
              },
            ),
          ],
          modes: [mode.padEnd(66, "0")],
          executionCallDatas: [execution],
        },
      ),
    });

  it("shows a delegatecall execution as one", async () => {
    const model = await redeem("0xff", packed(A, "0x12345678"));
    // The target has no descriptor that allows it.
    expect(problems(model)).toEqual(["field Call: UNDESCRIBED_DELEGATECALL"]);
    expect(lines(model)).toContain("<DELEGATECALL>");
  });

  it("rejects a static call type", async () => {
    const model = await redeem("0xfe", packed(A, "0x12345678"));
    expect(codes(model)).toEqual(["REJECTED_BY_DESCRIPTOR"]);
  });

  it("shows a try-mode execution as one that may continue", async () => {
    const model = await redeem("0x0001", packed(A, uint(0, 32)));
    expect(lines(model)).toContain("If it fails: Continue");
  });
});
