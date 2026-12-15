import { describe, expect, test } from "bun:test";

import { evaluate, evaluateExpression } from "./expression";

describe("ui/expression safe recursive-descent math evaluator", () => {
  test("evaluates standard arithmetic, precedence, parentheses, unary signs, decimals, and whitespace", () => {
    expect(evaluateExpression("330+32")).toBe(362);
    expect(evaluateExpression("1 - 2 - 3")).toBe(-4);
    expect(evaluateExpression("2+3*4")).toBe(14);
    expect(evaluateExpression("(2+3)*4")).toBe(20);
    expect(evaluateExpression("-(4 + 2) / -8")).toBe(0.75);
    expect(evaluateExpression("+12.5 * 2")).toBe(25);
    expect(evaluateExpression("1.5e2")).toBe(150);
    expect(evaluateExpression(".5 + 0.25")).toBe(0.75);
    expect(evaluateExpression("  ( 10 - 3 ) * ( 2 + 1 )  ")).toBe(21);
    expect(evaluateExpression("-16")).toBe(-16);
    expect(evaluateExpression("-0")).toBe(0);
    expect(Object.is(evaluateExpression("-0"), -0)).toBe(false);
  });

  test("keeps signed literals and unary expressions absolute even when current is finite", () => {
    expect(evaluateExpression("-8", 100)).toBe(-8);
    expect(evaluateExpression("+8", 100)).toBe(8);
    expect(evaluateExpression("-16", 100)).toBe(-16);
    expect(evaluateExpression("-10+2", 100)).toBe(-8);
    expect(evaluateExpression("-(4+2)", 100)).toBe(-6);
    expect(evaluateExpression("(2+3)*4", 100)).toBe(20);
    expect(evaluateExpression("42", 100)).toBe(42);
  });

  test("evaluates explicit relative prefixes anchored to finite current values and rejects unanchored relative ops", () => {
    expect(evaluateExpression("+=16", 100)).toBe(116);
    expect(evaluateExpression("-=8", 100)).toBe(92);
    expect(evaluateExpression("-= 2 + 3", 100)).toBe(95);
    expect(evaluateExpression("+= -5", 100)).toBe(95);
    expect(evaluateExpression("-= -5", 100)).toBe(105);
    expect(evaluateExpression("*0.5", 100)).toBe(50);
    expect(evaluateExpression("*2", 100)).toBe(200);
    expect(evaluateExpression("*=2", 100)).toBe(200);
    expect(evaluateExpression("*= 2 + 3", 100)).toBe(500);
    expect(evaluateExpression("/2", 100)).toBe(50);
    expect(evaluateExpression("/=2", 100)).toBe(50);
    expect(evaluateExpression("/= 2 + 3", 100)).toBe(20);
    expect(evaluateExpression("-=8", 0)).toBe(-8);
    expect(evaluateExpression("-=10", -50)).toBe(-60);
    expect(evaluateExpression("* -2", 100)).toBe(-200);

    for (const rel of ["+=16", "-=8", "*2", "*=2", "/2", "/=2"]) {
      expect(evaluateExpression(rel)).toBeNull();
      expect(evaluateExpression(rel, Number.NaN)).toBeNull();
      expect(evaluateExpression(rel, Number.POSITIVE_INFINITY)).toBeNull();
    }
  });

  test("rejects malformed syntax, division by zero, non-finite intermediates, and excessive nesting depth cleanly", () => {
    const invalidCases = [
      "",
      "   ",
      "abc",
      "1 2",
      "3+",
      "-",
      "+=",
      "-=",
      "*=",
      "/=",
      "*",
      "/",
      "(1",
      "1)",
      "()",
      "1 + ()",
      "2**3",
      "2(3)",
      "1.",
      ".",
      "1..2",
      "1.5e",
      "0x10",
      "Infinity",
      "NaN",
      "1e999",
      "1 / 0",
      "10 / (5 - 5)",
      "1 / 1e999",
      "1 / (1e308 * 10)",
      "1e308 * 10 - 1e308 * 10",
      "-1e999",
      "+1e999",
    ];
    for (const text of invalidCases) {
      expect(evaluateExpression(text)).toBeNull();
      expect(evaluateExpression(text, 100)).toBeNull();
      expect(evaluate(text)).toBeNaN();
    }
    expect(evaluateExpression("/0", 100)).toBeNull();
    expect(evaluateExpression("/=0", 100)).toBeNull();
    expect(evaluateExpression("/(2-2)", 100)).toBeNull();
    expect(evaluateExpression("*1e999", 100)).toBeNull();
    expect(evaluateExpression("+=1e999", 100)).toBeNull();
    expect(evaluateExpression("*1e308", 1e10)).toBeNull();

    const deepParens = "(".repeat(200) + "1" + ")".repeat(200);
    expect(evaluateExpression(deepParens)).toBeNull();
    const deepUnary = "-".repeat(200) + "1";
    expect(evaluateExpression(deepUnary)).toBeNull();
  });

  test("legacy evaluate wrapper stays compatible with NaN failure contract", () => {
    expect(
      ["330+32", "1 - 2 - 3", "2+3*4", "-(4 + 2) / -8", "1.5e2", ".5"].map((s) => evaluate(s)),
    ).toEqual([362, -4, 14, 0.75, 150, 0.5]);
    expect(evaluate("*0.5", 100)).toBe(50);
    expect(evaluate("-=16", 100)).toBe(84);
    expect(evaluate("-16", 100)).toBe(-16);
  });
});
