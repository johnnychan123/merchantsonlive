import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import {
  checkIdSchema,
  probeResultSchema,
  probeErrorSchema,
  INVALID_CHECK_ID_CODE,
} from "@mol/contracts";
import { createApiApp } from "../../apps/api/src/app.module";
import { ProbeService } from "../../apps/api/src/probe/probe.service";
import { parseProbeHttpResponse } from "../../apps/web/src/probe";

const OPENAPI_PATH = path.resolve(
  import.meta.dir,
  "../../specs/001-live-commerce-monorepo/contracts/probe.openapi.yaml",
);

describe("Probe OpenAPI & HTTP Contract (US1)", () => {
  let app: Awaited<ReturnType<typeof createApiApp>>;
  let baseUrl: string;
  let probeService: ProbeService;

  beforeAll(async () => {
    app = await createApiApp({ silent: true });
    await app.listen(0, "127.0.0.1");
    const url = await app.getUrl();
    baseUrl = url.replace("[::1]", "127.0.0.1");
    probeService = app.get(ProbeService);
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  test("OpenAPI schema matches @mol/contracts constraints", () => {
    const doc = YAML.parse(fs.readFileSync(OPENAPI_PATH, "utf8"));
    const probePath = doc.paths["/api/dev/probe"].get;
    expect(probePath.operationId).toBe("checkConnectivity");

    const checkIdPattern = new RegExp(doc.components.schemas.CheckId.pattern);
    const validId = crypto.randomUUID();
    expect(checkIdPattern.test(validId)).toBe(true);
    expect(checkIdSchema.safeParse(validId).success).toBe(true);
    expect(checkIdSchema.safeParse("not-a-uuid").success).toBe(false);
    expect(checkIdSchema.safeParse(validId.toUpperCase()).success).toBe(false);

    const statusEnum = doc.components.schemas.ProbeResult.properties.status.enum;
    expect(statusEnum).toEqual(["available", "unavailable"]);
    expect(probeResultSchema.safeParse({ checkId: validId, status: "available" }).success).toBe(true);
    expect(probeResultSchema.safeParse({ checkId: validId, status: "unavailable" }).success).toBe(true);
    expect(probeResultSchema.safeParse({ checkId: validId, status: "available", extra: 1 }).success).toBe(false);
    expect(probeErrorSchema.safeParse({ code: INVALID_CHECK_ID_CODE }).success).toBe(true);
  });

  test("200 returns echoed checkId, status available, and Cache-Control: no-store", async () => {
    probeService.setAccepting(true);
    const checkId = crypto.randomUUID();
    const res = await fetch(`${baseUrl}/api/dev/probe?checkId=${checkId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual({ checkId, status: "available" });
    expect(probeResultSchema.safeParse(body).success).toBe(true);
  });

  test("200 returns status unavailable when API is stopping/not accepting", async () => {
    probeService.setAccepting(false);
    try {
      const checkId = crypto.randomUUID();
      const res = await fetch(`${baseUrl}/api/dev/probe?checkId=${checkId}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const body = await res.json();
      expect(body).toEqual({ checkId, status: "unavailable" });
    } finally {
      probeService.setAccepting(true);
    }
  });

  test("400 on missing, duplicate, or malformed checkId without echoing raw input", async () => {
    const validId = crypto.randomUUID();
    const secretPayload = "raw-secret-input-do-not-echo-98765";
    const badUrls = [
      `${baseUrl}/api/dev/probe`,
      `${baseUrl}/api/dev/probe?checkId=${encodeURIComponent(secretPayload)}`,
      `${baseUrl}/api/dev/probe?checkId=${validId}&checkId=${validId}`,
      `${baseUrl}/api/dev/probe?checkId=${validId.toUpperCase()}`,
      // UUID v1 (version nibble 1 instead of 4)
      `${baseUrl}/api/dev/probe?checkId=6c1ce588-e90c-15b2-996a-20bef40cb498`,
    ];

    for (const url of badUrls) {
      const res = await fetch(url);
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const rawText = await res.text();
      expect(rawText).not.toContain(secretPayload);
      expect(rawText).not.toContain(validId);
      const body = JSON.parse(rawText);
      expect(body).toEqual({ code: "INVALID_CHECK_ID" });
      expect(probeErrorSchema.safeParse(body).success).toBe(true);
    }
  });

  test("502 proxy offline maps to offline state on consumer", () => {
    const checkId = crypto.randomUUID();
    const parsed = parseProbeHttpResponse(502, "", checkId);
    expect(parsed.state).toBe("offline");
    expect(parsed.status).toBeUndefined();
    expect(parsed.reason).toBe("HTTP_502");
  });
});

interface ContractDiagnostic {
  ok: boolean;
  side?: "web" | "api";
  field?: "checkId" | "status";
  category?: "missing" | "format" | "semantic";
  message?: string;
}

function checkProducerSample(
  sample: unknown,
  opts: { expectedCheckId: string; accepting: boolean },
): ContractDiagnostic {
  if (typeof sample !== "object" || sample === null) {
    return { ok: false, side: "api", field: "status", category: "format", message: "回傳不是物件" };
  }
  const rec = sample as Record<string, unknown>;
  if (!("checkId" in rec) || rec.checkId === undefined || rec.checkId === null || rec.checkId === "") {
    return { ok: false, side: "api", field: "checkId", category: "missing", message: "後端缺少 checkId" };
  }
  if (!checkIdSchema.safeParse(rec.checkId).success) {
    return { ok: false, side: "api", field: "checkId", category: "format", message: "後端 checkId 格式無效" };
  }
  if (!("status" in rec) || rec.status === undefined) {
    return { ok: false, side: "api", field: "status", category: "missing", message: "後端缺少 status" };
  }
  if (!probeResultSchema.safeParse(sample).success) {
    return { ok: false, side: "api", field: "status", category: "format", message: "後端 status 值不在契約範圍" };
  }
  if (rec.checkId !== opts.expectedCheckId) {
    return { ok: false, side: "api", field: "checkId", category: "semantic", message: "後端回送的 checkId 與請求不符" };
  }
  const expectedStatus = opts.accepting ? "available" : "unavailable";
  if (rec.status !== expectedStatus) {
    return {
      ok: false,
      side: "api",
      field: "status",
      category: "semantic",
      message: `後端停止受理時不得回傳 ${String(rec.status)}`,
    };
  }
  return { ok: true };
}

function checkConsumerInterpretation(
  payload: unknown,
  expectedCheckId: string,
  observedState: string,
): ContractDiagnostic {
  const rec =
    typeof payload === "object" && payload !== null
      ? (payload as Record<string, unknown>)
      : {};
  const hasCheckId =
    "checkId" in rec && rec.checkId !== undefined && rec.checkId !== null && rec.checkId !== "";

  if (!hasCheckId) {
    if (observedState === "available") {
      return { ok: false, side: "web", field: "checkId", category: "missing", message: "前端接受了缺少 checkId 的回覆" };
    }
    return { ok: true };
  }

  const parsed = probeResultSchema.safeParse(payload);
  if (!parsed.success) {
    if (observedState === "available") {
      return { ok: false, side: "web", field: "status", category: "format", message: "前端接受了格式不符契約的 status" };
    }
    return { ok: true };
  }

  if (parsed.data.checkId !== expectedCheckId) {
    if (observedState === "available") {
      return { ok: false, side: "web", field: "checkId", category: "semantic", message: "前端接受了識別不符的回覆" };
    }
    return { ok: true };
  }

  if (parsed.data.status === "unavailable" && observedState === "available") {
    return { ok: false, side: "web", field: "status", category: "semantic", message: "前端將 unavailable 誤判為可用" };
  }

  if (parsed.data.status === "available" && observedState !== "available") {
    return { ok: false, side: "web", field: "status", category: "semantic", message: "前端未將有效 available 判為可用" };
  }

  return { ok: true };
}

describe("Six Contract Counterexamples & Bidirectional Consistency (US2)", () => {
  const checkId = "6c1ce588-e90c-45b2-996a-20bef40cb498";

  test("1-3. Consumer (web) counterexamples: missing checkId, status:'ok', semantic misread of unavailable", () => {
    // Counterexample 1: web missing checkId
    const missingPayload = { status: "available" };
    const badConsumer1 = checkConsumerInterpretation(missingPayload, checkId, "available");
    expect(badConsumer1).toMatchObject({ ok: false, side: "web", field: "checkId", category: "missing" });
    const realWeb1 = parseProbeHttpResponse(200, JSON.stringify(missingPayload), checkId);
    expect(realWeb1.state).toBe("invalid");
    expect(checkConsumerInterpretation(missingPayload, checkId, realWeb1.state).ok).toBe(true);

    // Counterexample 2: web format error status: "ok"
    const formatPayload = { checkId, status: "ok" };
    const badConsumer2 = checkConsumerInterpretation(formatPayload, checkId, "available");
    expect(badConsumer2).toMatchObject({ ok: false, side: "web", field: "status", category: "format" });
    const realWeb2 = parseProbeHttpResponse(200, JSON.stringify(formatPayload), checkId);
    expect(realWeb2.state).toBe("invalid");
    expect(checkConsumerInterpretation(formatPayload, checkId, realWeb2.state).ok).toBe(true);

    // Counterexample 3: web semantic error (unavailable treated as available)
    const unavailablePayload = { checkId, status: "unavailable" };
    const badConsumer3 = checkConsumerInterpretation(unavailablePayload, checkId, "available");
    expect(badConsumer3).toMatchObject({ ok: false, side: "web", field: "status", category: "semantic" });
    const realWeb3 = parseProbeHttpResponse(200, JSON.stringify(unavailablePayload), checkId);
    expect(realWeb3.state).toBe("unavailable");
    expect(checkConsumerInterpretation(unavailablePayload, checkId, realWeb3.state).ok).toBe(true);

    // Valid sample passes
    const validPayload = { checkId, status: "available" };
    const realWebValid = parseProbeHttpResponse(200, JSON.stringify(validPayload), checkId);
    expect(realWebValid.state).toBe("available");
    expect(checkConsumerInterpretation(validPayload, checkId, realWebValid.state).ok).toBe(true);
  });

  test("4-6. Producer (api) counterexamples: missing checkId, status:'ok', semantic available when stopping", () => {
    const svc = new ProbeService();

    // Counterexample 4: api missing checkId
    const badApi1 = checkProducerSample({ status: "available" }, { expectedCheckId: checkId, accepting: true });
    expect(badApi1).toMatchObject({ ok: false, side: "api", field: "checkId", category: "missing" });

    // Counterexample 5: api format error status: "ok"
    const badApi2 = checkProducerSample({ checkId, status: "ok" }, { expectedCheckId: checkId, accepting: true });
    expect(badApi2).toMatchObject({ ok: false, side: "api", field: "status", category: "format" });

    // Counterexample 6: api semantic error (stopping/not accepting returns available)
    const badApi3 = checkProducerSample({ checkId, status: "available" }, { expectedCheckId: checkId, accepting: false });
    expect(badApi3).toMatchObject({ ok: false, side: "api", field: "status", category: "semantic" });

    // Real producer passes both accepting and stopping states
    svc.setAccepting(true);
    const realAvail = svc.evaluate(checkId);
    expect(checkProducerSample(realAvail, { expectedCheckId: checkId, accepting: true }).ok).toBe(true);

    svc.setAccepting(false);
    const realUnavail = svc.evaluate(checkId);
    expect(checkProducerSample(realUnavail, { expectedCheckId: checkId, accepting: false }).ok).toBe(true);
  });
});
