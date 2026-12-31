import "reflect-metadata";
import type http from "node:http";
import type { IncomingMessage } from "node:http";
import { NestFactory } from "@nestjs/core";
import { attachVerifyRealtimeServer } from "./realtime.gateway";
import {
  VerificationAppModule,
  VerificationContext,
} from "./verification.module";

interface RawIncomingMessage extends IncomingMessage {
  rawBody?: Buffer;
}

async function bootstrap() {
  const app = await NestFactory.create(VerificationAppModule, {
    rawBody: true,
  });

  // Capture exact raw bytes for LiveKit application/webhook+json before signature verification
  app.use(
    (req: RawIncomingMessage, _res: unknown, next: () => void) => {
      const ct = String(req.headers["content-type"] ?? "");
      if (ct.includes("application/webhook+json") && !req.rawBody) {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        req.on("end", () => {
          req.rawBody = Buffer.concat(chunks);
          next();
        });
        return;
      }
      next();
    },
  );

  app.enableShutdownHooks();

  const ctx = app.get(VerificationContext);
  const httpServer = app.getHttpServer() as http.Server;
  ctx.realtime = attachVerifyRealtimeServer(httpServer, {
    runId: ctx.config.runId,
    token: ctx.config.verifyToken,
  });

  const port = Number(process.env.API_PORT || "3000");
  await app.listen(port, "0.0.0.0");
  console.log(`Verification API listening on 0.0.0.0:${port}`);

  const shutdown = async () => {
    try {
      await ctx.realtime?.close();
    } catch {
      // ignore
    }
    try {
      httpServer.closeAllConnections?.();
      await app.close();
    } catch {
      // ignore
    }
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

void bootstrap();
