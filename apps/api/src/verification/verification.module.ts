import "reflect-metadata";
import {
  Controller,
  Get,
  Headers,
  HttpCode,
  Injectable,
  Module,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from "@nestjs/common";
import { AppModule } from "../app.module";
import { LiveKitVerificationService } from "./livekit";
import {
  checkPostgresControlGuard,
  runPostgresVerification,
  seedPostgresControlGuard,
} from "./postgres";
import type { VerifyRealtimeHandle } from "./realtime.gateway";
import {
  checkRedisControlGuard,
  runRedisVerification,
  seedRedisControlGuard,
} from "./redis";

export interface VerificationRuntimeConfig {
  runId: string;
  verifyToken: string;
  databaseUrl: string;
  redisUrl: string;
  livekitUrl: string;
  livekitApiKey: string;
  livekitApiSecret: string;
  faultMode: string | null;
}

@Injectable()
export class VerificationContext {
  public readonly config: VerificationRuntimeConfig;
  public readonly livekit: LiveKitVerificationService;
  public realtime: VerifyRealtimeHandle | null = null;

  constructor() {
    const runId = process.env.VERIFY_RUN_ID || crypto.randomUUID();
    const verifyToken = process.env.VERIFY_TOKEN || "";
    const databaseUrl = process.env.DATABASE_URL || "";
    const redisUrl = process.env.REDIS_URL || "";
    const livekitUrl = process.env.LIVEKIT_URL || "ws://livekit:7880";
    const livekitApiKey = process.env.LIVEKIT_API_KEY || "";
    const livekitApiSecret = process.env.LIVEKIT_API_SECRET || "";
    const faultMode = process.env.VERIFY_FAULT || null;

    this.config = {
      runId,
      verifyToken,
      databaseUrl,
      redisUrl,
      livekitUrl,
      livekitApiKey,
      livekitApiSecret,
      faultMode,
    };

    this.livekit = new LiveKitVerificationService({
      runId,
      apiKey: livekitApiKey,
      apiSecret: livekitApiSecret,
      livekitUrl,
      faultMode,
    });
  }

  assertAuthorized(tokenHeader: string | undefined): void {
    if (!this.config.verifyToken || tokenHeader !== this.config.verifyToken) {
      throw new UnauthorizedException({ code: "UNAUTHORIZED_VERIFY_TOKEN" });
    }
  }
}

interface MinimalRequest {
  body?: unknown;
  rawBody?: Buffer;
}

interface MinimalResponse {
  setHeader: (name: string, value: string) => void;
  status: (code: number) => { end: () => void };
}

@Controller("verify")
export class VerificationController {
  constructor(private readonly ctx: VerificationContext) {}

  @Post("control/seed")
  @HttpCode(200)
  async seedControl(@Headers("x-verify-token") token?: string) {
    this.ctx.assertAuthorized(token);
    const key = `guard:${this.ctx.config.runId}`;
    const value = `guard-intact-${this.ctx.config.runId}`;
    await seedPostgresControlGuard({
      databaseUrl: this.ctx.config.databaseUrl,
      markerKey: key,
      markerValue: value,
    });
    await seedRedisControlGuard({
      redisUrl: this.ctx.config.redisUrl,
      markerKey: key,
      markerValue: value,
    });
    return { ok: true, key };
  }

  @Get("control/check")
  async checkControl(@Headers("x-verify-token") token?: string) {
    this.ctx.assertAuthorized(token);
    const key = `guard:${this.ctx.config.runId}`;
    const value = `guard-intact-${this.ctx.config.runId}`;
    const pgOk = await checkPostgresControlGuard({
      databaseUrl: this.ctx.config.databaseUrl,
      markerKey: key,
      expectedValue: value,
    });
    const redisOk = await checkRedisControlGuard({
      redisUrl: this.ctx.config.redisUrl,
      markerKey: key,
      expectedValue: value,
    });
    return { ok: pgOk && redisOk, pgOk, redisOk };
  }

  @Post("postgres")
  @HttpCode(200)
  async runPostgres(@Headers("x-verify-token") token?: string) {
    this.ctx.assertAuthorized(token);
    return runPostgresVerification({
      databaseUrl: this.ctx.config.databaseUrl,
      runId: this.ctx.config.runId,
    });
  }

  @Post("redis")
  @HttpCode(200)
  async runRedis(@Headers("x-verify-token") token?: string) {
    this.ctx.assertAuthorized(token);
    return runRedisVerification({
      redisUrl: this.ctx.config.redisUrl,
      runId: this.ctx.config.runId,
    });
  }

  @Post("realtime/drop")
  @HttpCode(200)
  dropRealtime(@Headers("x-verify-token") token?: string) {
    this.ctx.assertAuthorized(token);
    const dropped = this.ctx.realtime?.dropActiveTransports() ?? 0;
    return { dropped };
  }

  @Post("realtime/emit")
  @HttpCode(200)
  emitRealtime(
    @Headers("x-verify-token") token?: string,
    @Req() req?: MinimalRequest,
  ) {
    this.ctx.assertAuthorized(token);
    const body = (req?.body ?? {}) as { overrideRunId?: string };
    if (!this.ctx.realtime) {
      return { ok: false };
    }
    return this.ctx.realtime.emitProbeMessage(body.overrideRunId);
  }

  @Post("livekit/token")
  @HttpCode(200)
  async issueLiveKitToken(@Headers("x-verify-token") token?: string) {
    this.ctx.assertAuthorized(token);
    return this.ctx.livekit.issueScopedToken();
  }

  @Post("livekit/events")
  async receiveLiveKitEvent(
    @Req() req: MinimalRequest,
    @Res() res: MinimalResponse,
    @Headers("authorization") authHeader?: string,
  ) {
    let raw = "";
    if (req.rawBody && Buffer.isBuffer(req.rawBody)) {
      raw = req.rawBody.toString("utf8");
    } else if (typeof req.body === "string") {
      raw = req.body;
    } else if (Buffer.isBuffer(req.body)) {
      raw = req.body.toString("utf8");
    } else if (req.body && typeof req.body === "object") {
      raw = JSON.stringify(req.body);
    }

    const result = await this.ctx.livekit.handleWebhook(raw, authHeader);
    res.setHeader("Cache-Control", "no-store");
    res.status(result.status).end();
  }

  @Get("livekit/state")
  getLiveKitState(@Headers("x-verify-token") token?: string) {
    this.ctx.assertAuthorized(token);
    return this.ctx.livekit.getState();
  }
}

@Module({
  imports: [AppModule],
  controllers: [VerificationController],
  providers: [VerificationContext],
  exports: [VerificationContext],
})
export class VerificationAppModule {}
