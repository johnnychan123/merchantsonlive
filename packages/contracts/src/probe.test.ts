import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  checkIdSchema,
  probeResultSchema,
  probeErrorSchema,
  INVALID_CHECK_ID_CODE,
} from "./index";

describe("@mol/contracts standalone schemas & boundary", () => {
  test("package.json has zero dependency on apps/*", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dir, "../package.json"), "utf8"),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const allDeps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
    };
    expect(Object.keys(allDeps).some((k) => k.includes("web") || k.includes("api"))).toBe(false);
  });

  test("checkIdSchema, probeResultSchema, and probeErrorSchema enforce strict contract", () => {
    const id = "6c1ce588-e90c-45b2-996a-20bef40cb498";
    expect(checkIdSchema.safeParse(id).success).toBe(true);
    expect(checkIdSchema.safeParse(id.toUpperCase()).success).toBe(false);
    expect(checkIdSchema.safeParse("not-uuid").success).toBe(false);

    expect(probeResultSchema.safeParse({ checkId: id, status: "available" }).success).toBe(true);
    expect(probeResultSchema.safeParse({ checkId: id, status: "unavailable" }).success).toBe(true);
    expect(probeResultSchema.safeParse({ checkId: id, status: "ok" }).success).toBe(false);
    expect(probeResultSchema.safeParse({ status: "available" }).success).toBe(false);
    expect(probeResultSchema.safeParse({ checkId: id, status: "available", extra: true }).success).toBe(false);

    expect(probeErrorSchema.safeParse({ code: INVALID_CHECK_ID_CODE }).success).toBe(true);
    expect(probeErrorSchema.safeParse({ code: "OTHER" }).success).toBe(false);
  });
});
