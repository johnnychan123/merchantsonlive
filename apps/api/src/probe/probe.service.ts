import { Injectable, type BeforeApplicationShutdown } from "@nestjs/common";
import {
  probeResultSchema,
  type CheckId,
  type ProbeResult,
} from "@mol/contracts";

@Injectable()
export class ProbeService implements BeforeApplicationShutdown {
  private accepting = true;

  isAccepting(): boolean {
    return this.accepting;
  }

  setAccepting(accepting: boolean): void {
    this.accepting = accepting;
  }

  beforeApplicationShutdown(): void {
    this.accepting = false;
  }

  evaluate(checkId: CheckId): ProbeResult {
    const result: ProbeResult = {
      checkId,
      status: this.accepting ? "available" : "unavailable",
    };
    return probeResultSchema.parse(result);
  }
}
