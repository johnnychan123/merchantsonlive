import { createClient } from "redis";

export interface RedisVerificationResult {
  ok: boolean;
  key: string;
  setReply: string | null;
  immediateMatch: boolean;
  initialTtlMs: number;
  expiredNaturally: boolean;
  expiredAfterMs: number | null;
}

export async function runRedisVerification(params: {
  redisUrl: string;
  runId: string;
}): Promise<RedisVerificationResult> {
  const client = createClient({ url: params.redisUrl });
  await client.connect();
  try {
    const key = `verify:ttl:${params.runId}`;
    const expectedValue = `val-${params.runId}`;

    const startedAt = Date.now();
    // Single atomic SET with NX and EX 2 (never manually delete)
    const setReply = await client.set(key, expectedValue, { NX: true, EX: 2 });
    const immediateVal = await client.get(key);
    const initialTtlMs = await client.pTTL(key);
    const immediateMatch = setReply === "OK" && immediateVal === expectedValue;

    // Wait until natural 2s expiry, then poll up to 5s window
    const waitToTwoSec = Math.max(0, 2_050 - (Date.now() - startedAt));
    if (waitToTwoSec > 0) {
      await Bun.sleep(waitToTwoSec);
    }

    let expiredNaturally = false;
    let expiredAfterMs: number | null = null;
    while (Date.now() - startedAt <= 5_000) {
      const current = await client.get(key);
      if (current === null) {
        expiredNaturally = true;
        expiredAfterMs = Date.now() - startedAt;
        break;
      }
      await Bun.sleep(100);
    }

    const ok =
      immediateMatch &&
      initialTtlMs > 0 &&
      initialTtlMs <= 2_000 &&
      expiredNaturally &&
      expiredAfterMs !== null &&
      expiredAfterMs <= 5_000;

    return {
      ok,
      key,
      setReply,
      immediateMatch,
      initialTtlMs,
      expiredNaturally,
      expiredAfterMs,
    };
  } finally {
    await client.quit();
  }
}

export async function seedRedisControlGuard(params: {
  redisUrl: string;
  markerKey: string;
  markerValue: string;
}): Promise<void> {
  const client = createClient({ url: params.redisUrl });
  await client.connect();
  try {
    await client.set(params.markerKey, params.markerValue);
  } finally {
    await client.quit();
  }
}

export async function checkRedisControlGuard(params: {
  redisUrl: string;
  markerKey: string;
  expectedValue: string;
}): Promise<boolean> {
  const client = createClient({ url: params.redisUrl });
  await client.connect();
  try {
    const val = await client.get(params.markerKey);
    return val === params.expectedValue;
  } finally {
    await client.quit();
  }
}
