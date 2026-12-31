import { Controller, Get, Req, Res } from "@nestjs/common";
import {
  checkIdSchema,
  INVALID_CHECK_ID_CODE,
  type ProbeError,
} from "@mol/contracts";
import { ProbeService } from "./probe.service";

interface MinimalRequest {
  url?: string;
}

interface MinimalResponse {
  setHeader(name: string, value: string): void;
  status(code: number): MinimalResponse;
  json(body: unknown): void;
}

@Controller("api/dev")
export class ProbeController {
  constructor(private readonly probeService: ProbeService) {}

  @Get("probe")
  check(@Req() req: MinimalRequest, @Res() res: MinimalResponse): void {
    res.setHeader("Cache-Control", "no-store");

    const parsedUrl = new URL(req.url ?? "/api/dev/probe", "http://localhost");
    const values = parsedUrl.searchParams.getAll("checkId");

    if (values.length !== 1) {
      const err: ProbeError = { code: INVALID_CHECK_ID_CODE };
      res.status(400).json(err);
      return;
    }

    const parsed = checkIdSchema.safeParse(values[0]);
    if (!parsed.success) {
      const err: ProbeError = { code: INVALID_CHECK_ID_CODE };
      res.status(400).json(err);
      return;
    }

    const result = this.probeService.evaluate(parsed.data);
    res.status(200).json(result);
  }
}
