// @vitest-environment node
import { describe, expect, it } from "vitest";
import { getContributorRecognitionTier } from "./contributor-recognition";
import { createRecognitionQrMatrix } from "./recognition-qr";

describe("contributor recognition levels", () => {
  it.each([
    [0, null],
    [1, "bronze"],
    [4, "bronze"],
    [5, "silver"],
    [9, "silver"],
    [10, "gold"],
    [19, "gold"],
    [20, "diamond"],
    [250, "diamond"],
  ] as const)("maps %i merged pull requests to the current tier", (count, expected) => {
    expect(getContributorRecognitionTier(count)?.id ?? null).toBe(expected);
  });

  it("does not issue a tier for negative, fractional, or invalid counts", () => {
    expect(getContributorRecognitionTier(-1)).toBeNull();
    expect(getContributorRecognitionTier(1.5)).toBeNull();
    expect(getContributorRecognitionTier(Number.NaN)).toBeNull();
  });
});

describe("recognition QR code", () => {
  it("creates a complete version 8 QR matrix for the verification URL", () => {
    const matrix = createRecognitionQrMatrix(
      "https://getassembly.vercel.app/recognition/verify?user=octocat&id=ASM-123456789-27&count=27",
    );
    expect(matrix).toHaveLength(49);
    expect(matrix.every((row) => row.length === 49)).toBe(true);
    expect(matrix.flat().every((module) => typeof module === "boolean")).toBe(true);
  });

  it("includes the three QR finder patterns", () => {
    const matrix = createRecognitionQrMatrix(
      "https://getassembly.vercel.app/recognition/verify?user=octocat&id=ASM-123456789-27&count=27",
    );
    expect(matrix[0][0]).toBe(true);
    expect(matrix[3][3]).toBe(true);
    expect(matrix[3][1]).toBe(false);
    expect(matrix[0][48]).toBe(true);
    expect(matrix[48][0]).toBe(true);
  });
});
