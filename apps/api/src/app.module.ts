import "reflect-metadata";
import { Module, type INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { ProbeController } from "./probe/probe.controller";
import { ProbeService } from "./probe/probe.service";

@Module({
  controllers: [ProbeController],
  providers: [ProbeService],
})
export class AppModule {}

export async function createApiApp(options?: {
  silent?: boolean;
}): Promise<INestApplication> {
  const app = await NestFactory.create(AppModule, {
    logger: options?.silent ? false : undefined,
  });
  app.enableShutdownHooks();
  return app;
}
