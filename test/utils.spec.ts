/**
 * Unit tests for the shared utility functions (utils.ts).
 */

import { describe, expect, it } from "vitest";
import {
  bigIntToBytes,
  bytesToSignedBigInt,
  coerceBigInt,
  parseChainId,
  safeIntegerToBigInt,
} from "../src/utils.js";

describe("bytesToSignedBigInt", () => {
  // The ABI sign-extends a narrow signed integer to a 32-byte word. The
  // declared width must decide where the sign bit sits, not the word length.
  it("decodes narrow-width boundary values from sign-extended ABI words", () => {
    for (const bits of [8, 24, 64, 128]) {
      const half = 1n << BigInt(bits - 1);
      for (const value of [-half, -1n, 0n, 1n, half - 1n]) {
        expect(bytesToSignedBigInt(bigIntToBytes(value), bits)).toBe(value);
      }
    }
  });

  it("decodes int256 boundary values from full-width ABI words", () => {
    const half = 1n << 255n;
    for (const value of [-half, -1n, 0n, 1n, half - 1n]) {
      expect(bytesToSignedBigInt(bigIntToBytes(value), 256)).toBe(value);
    }
  });

  it("decodes int24 Uniswap ticks from ABI words", () => {
    for (const value of [-887272n, -198310n, -197910n, 887272n]) {
      expect(bytesToSignedBigInt(bigIntToBytes(value), 24)).toBe(value);
    }
  });

  it("uses the byte length as the width when no width is given", () => {
    expect(bytesToSignedBigInt(new Uint8Array([0xff]))).toBe(-1n);
    expect(bytesToSignedBigInt(new Uint8Array([0x7f]))).toBe(127n);
    expect(bytesToSignedBigInt(new Uint8Array())).toBe(0n);
  });
});

describe("safeIntegerToBigInt", () => {
  it("converts integers that a double holds exactly", () => {
    expect(safeIntegerToBigInt(0)).toBe(0n);
    expect(safeIntegerToBigInt(-42)).toBe(-42n);
    expect(safeIntegerToBigInt(Number.MAX_SAFE_INTEGER)).toBe(
      9007199254740991n,
    );
    expect(safeIntegerToBigInt(Number.MIN_SAFE_INTEGER)).toBe(
      -9007199254740991n,
    );
  });

  it("gives undefined for an integer outside the safe range", () => {
    expect(safeIntegerToBigInt(2 ** 53)).toBeUndefined();
    expect(safeIntegerToBigInt(-(2 ** 53))).toBeUndefined();
    // JSON.parse has already rounded this number to 1234567890123456768.
    expect(
      safeIntegerToBigInt(JSON.parse("1234567890123456789") as number),
    ).toBeUndefined();
    expect(safeIntegerToBigInt(1e18)).toBeUndefined();
  });

  it("gives undefined for a fraction and for a non-finite number", () => {
    expect(safeIntegerToBigInt(1.5)).toBeUndefined();
    expect(safeIntegerToBigInt(Infinity)).toBeUndefined();
    expect(safeIntegerToBigInt(NaN)).toBeUndefined();
  });
});

describe("coerceBigInt", () => {
  it("does not convert a number that is not a safe integer", () => {
    expect(coerceBigInt(7)).toBe(7n);
    expect(coerceBigInt(1.5)).toBeUndefined();
    expect(coerceBigInt(2 ** 53)).toBeUndefined();
    expect(coerceBigInt("1234567890123456789")).toBe(1234567890123456789n);
  });
});

describe("parseChainId", () => {
  it("gives undefined for a fractional chain ID", () => {
    expect(parseChainId(1)).toBe(1);
    expect(parseChainId(1.5)).toBeUndefined();
  });
});
