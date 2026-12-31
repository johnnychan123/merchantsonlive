import "reflect-metadata";
import { describe, expect, test } from "bun:test";
import { probeResultSchema, type CheckId } from "@mol/contracts";
import { ProbeController } from "./probe.controller";
import { ProbeService } from "./probe.service";

describe("@mol/api ProbeService & reflection metadata", () => {
  const checkId = "6c1ce588-e90c-45b2-996a-20bef40cb498" as CheckId;

  test("ProbeController reflects ProbeService constructor metadata", () => {
    const paramTypes = Reflect.getMetadata("design:paramtypes", ProbeController);
    expect(Array.isArray(paramTypes)).toBe(true);
    expect(paramTypes[0]).toBe(ProbeService);
  });

  test("ProbeService produces schema-valid available and unavailable responses", () => {
    const svc = new ProbeService();
    expect(svc.isAccepting()).toBe(true);

    const avail = svc.evaluate(checkId);
    expect(avail).toEqual({ checkId, status: "available" });
    expect(probeResultSchema.safeParse(avail).success).toBe(true);

    // Shutdown transitions service to unavailable (semantic contract)
    svc.beforeApplicationShutdown();
    expect(svc.isAccepting()).toBe(false);

    const unavail = svc.evaluate(checkId);
    expect(unavail).toEqual({ checkId, status: "unavailable" });
    expect(probeResultSchema.safeParse(unavail).success).toBe(true);
  });

  test("producer contract schema rejects missing checkId and invalid status", () => {
    expect(probeResultSchema.safeParse({ status: "available" }).success).toBe(false);
    expect(probeResultSchema.safeParse({ checkId, status: "ok" }).success).toBe(false);
  });
});
