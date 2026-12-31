import { AccessToken, WebhookReceiver } from "livekit-server-sdk";

export interface LiveKitJoinedRecord {
  eventId: string;
  room: string;
  identity: string;
  receivedAt: string;
}

export interface LiveKitVerificationState {
  expectedRoom: string;
  expectedIdentity: string;
  joinedEvents: LiveKitJoinedRecord[];
  rejectedCount: number;
  duplicateCount: number;
  ignoredCount: number;
  tamperedRejected: boolean;
}

export class LiveKitVerificationService {
  private readonly runId: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly livekitUrl: string;
  private readonly faultMode: string | null;
  private readonly receiver: WebhookReceiver;

  private readonly seenEventIds = new Set<string>();
  private readonly joinedEvents: LiveKitJoinedRecord[] = [];
  private rejectedCount = 0;
  private duplicateCount = 0;
  private ignoredCount = 0;
  private tamperedRejected = false;

  constructor(config: {
    runId: string;
    apiKey: string;
    apiSecret: string;
    livekitUrl: string;
    faultMode: string | null;
  }) {
    this.runId = config.runId;
    this.apiKey = config.apiKey;
    this.apiSecret = config.apiSecret;
    this.livekitUrl = config.livekitUrl;
    this.faultMode = config.faultMode;
    this.receiver = new WebhookReceiver(this.apiKey, this.apiSecret);
  }

  getExpectedRoom(): string {
    return `probe-${this.runId}`;
  }

  getExpectedIdentity(): string {
    return `viewer-${this.runId}`;
  }

  async issueScopedToken(): Promise<{
    token: string;
    room: string;
    identity: string;
    url: string;
  }> {
    const room = this.getExpectedRoom();
    const identity = this.getExpectedIdentity();
    const at = new AccessToken(this.apiKey, this.apiSecret, {
      identity,
      ttl: "60s",
    });
    at.addGrant({
      roomJoin: true,
      room,
      canSubscribe: true,
      canPublish: false,
      canPublishData: false,
    });
    const token = await at.toJwt();
    return {
      token,
      room,
      identity,
      url: this.livekitUrl,
    };
  }

  async handleWebhook(
    rawBody: string,
    authHeader: string | undefined,
  ): Promise<{ status: 204 | 401; accepted: boolean }> {
    if (!authHeader || !rawBody) {
      this.rejectedCount += 1;
      return { status: 401, accepted: false };
    }

    let event: Awaited<ReturnType<WebhookReceiver["receive"]>>;
    try {
      event = await this.receiver.receive(rawBody, authHeader);
    } catch {
      this.rejectedCount += 1;
      return { status: 401, accepted: false };
    }

    // In-memory tampered-copy self-check (never persisted, never logged)
    if (!this.tamperedRejected) {
      const tamperedBody = `${rawBody} `;
      try {
        await this.receiver.receive(tamperedBody, authHeader);
        this.tamperedRejected = false;
      } catch {
        this.tamperedRejected = true;
      }
    }

    const eventId = event.id;
    const roomName = event.room?.name ?? "";
    const participantId = event.participant?.identity ?? "";

    if (
      event.event !== "participant_joined" ||
      roomName !== this.getExpectedRoom() ||
      participantId !== this.getExpectedIdentity()
    ) {
      this.ignoredCount += 1;
      return { status: 204, accepted: false };
    }

    if (eventId && this.seenEventIds.has(eventId)) {
      this.duplicateCount += 1;
      return { status: 204, accepted: false };
    }

    if (eventId) {
      this.seenEventIds.add(eventId);
    }

    // Controlled fault mode: drop-join-event validates webhook, replies 204,
    // but withholds delivery to the verification evaluator!
    if (this.faultMode === "drop-join-event") {
      return { status: 204, accepted: false };
    }

    this.joinedEvents.push({
      eventId: eventId || `no-id-${Date.now()}`,
      room: roomName,
      identity: participantId,
      receivedAt: new Date().toISOString(),
    });
    return { status: 204, accepted: true };
  }

  getState(): LiveKitVerificationState {
    return {
      expectedRoom: this.getExpectedRoom(),
      expectedIdentity: this.getExpectedIdentity(),
      joinedEvents: [...this.joinedEvents],
      rejectedCount: this.rejectedCount,
      duplicateCount: this.duplicateCount,
      ignoredCount: this.ignoredCount,
      tamperedRejected: this.tamperedRejected,
    };
  }
}
