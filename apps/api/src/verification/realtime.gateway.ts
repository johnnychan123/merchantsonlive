import type http from "node:http";
import { Server as SocketIOServer } from "socket.io";
import { io as createSocketClient } from "socket.io-client";

export interface VerifyProbeMessage {
  runId: string;
  messageId: string;
}

export interface VerifyRealtimeHandle {
  io: SocketIOServer;
  dropActiveTransports: () => number;
  emitProbeMessage: (overrideRunId?: string) => VerifyProbeMessage;
  close: () => Promise<void>;
}

export function attachVerifyRealtimeServer(
  httpServer: http.Server,
  config: { runId: string; token: string },
): VerifyRealtimeHandle {
  const io = new SocketIOServer(httpServer, {
    cors: { origin: false },
    transports: ["websocket", "polling"],
  });

  const roomName = `verify:${config.runId}`;
  const nsp = io.of("/verify");

  nsp.use((socket, next) => {
    const auth = socket.handshake.auth as
      | { runId?: unknown; token?: unknown }
      | undefined;
    if (
      !auth ||
      typeof auth.runId !== "string" ||
      typeof auth.token !== "string" ||
      auth.runId !== config.runId ||
      auth.token !== config.token
    ) {
      return next(new Error("UNAUTHORIZED_VERIFY_RUN"));
    }
    return next();
  });

  nsp.on("connection", (socket) => {
    void socket.join(roomName);
  });

  return {
    io,
    dropActiveTransports(): number {
      let dropped = 0;
      for (const socket of nsp.sockets.values()) {
        // Close underlying Engine.IO transport abruptly so Socket.IO client sees
        // "transport close" (NOT "io server disconnect") and auto-reconnects.
        socket.conn.close();
        dropped += 1;
      }
      return dropped;
    },
    emitProbeMessage(overrideRunId?: string): VerifyProbeMessage {
      const payload: VerifyProbeMessage = {
        runId: overrideRunId ?? config.runId,
        messageId: crypto.randomUUID(),
      };
      nsp.to(roomName).emit("probe:message", payload);
      return payload;
    },
    async close(): Promise<void> {
      io.disconnectSockets(true);
      httpServer.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((resolve) => {
          io.close(() => resolve());
        }),
        Bun.sleep(500),
      ]);
    },
  };
}

export interface RealtimeVerificationResult {
  ok: boolean;
  initialConnected: boolean;
  disconnectReason: string | null;
  reconnectedWithinMs: number;
  preDropMessageId: string | null;
  postReconnectMessageId: string | null;
  receivedMessageId: string | null;
  staleMessagesAccepted: number;
}

export async function runRealtimeVerification(params: {
  serverUrl: string;
  runId: string;
  token: string;
  triggerDrop: () => Promise<number> | number;
  triggerEmit: (overrideRunId?: string) => Promise<VerifyProbeMessage> | VerifyProbeMessage;
  reconnectTimeoutMs?: number;
}): Promise<RealtimeVerificationResult> {
  const reconnectLimit = params.reconnectTimeoutMs ?? 15_000;
  let phase: "initial" | "dropping" | "reconnected" = "initial";
  let staleMessagesAccepted = 0;
  let disconnectReason: string | null = null;
  let dropAt = 0;
  let reconnectedWithinMs = -1;
  let preDropMessageId: string | null = null;
  let postReconnectMessageId: string | null = null;
  let receivedMessageId: string | null = null;

  const client = createSocketClient(`${params.serverUrl}/verify`, {
    auth: { runId: params.runId, token: params.token },
    transports: ["websocket"],
    reconnection: true,
    reconnectionDelay: 150,
    reconnectionDelayMax: 500,
  });

  try {
    // 1. Wait for initial connection
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("INITIAL_CONNECT_TIMEOUT")), 10_000);
      client.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      client.once("connect_error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const initialConnected = client.connected;

    // Emit a pre-drop message to ensure we don't confuse it with post-reconnect message
    const preDropReceived = new Promise<void>((resolve) => {
      client.once("probe:message", () => resolve());
    });
    const preMsg = await params.triggerEmit();
    preDropMessageId = preMsg.messageId;
    await Promise.race([preDropReceived, Bun.sleep(2_000)]);

    // 2. Track unexpected disconnect & automatic reconnect on the SAME client instance
    const disconnectPromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("DROP_NOT_OBSERVED")), 5_000);
      client.once("disconnect", (reason) => {
        clearTimeout(timer);
        resolve(reason);
      });
    });

    const reconnectPromise = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("RECONNECT_TIMEOUT")),
        reconnectLimit,
      );
      client.once("connect", () => {
        clearTimeout(timer);
        resolve(Date.now() - dropAt);
      });
    });

    phase = "dropping";
    dropAt = Date.now();
    await params.triggerDrop();

    disconnectReason = await disconnectPromise;
    reconnectedWithinMs = await reconnectPromise;
    phase = "reconnected";

    // 3. After reconnect, listen ONLY for new current-run messages (reject wrong runId or old messageId)
    const messagePromise = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("POST_RECONNECT_MSG_TIMEOUT")), 10_000);
      const handler = (msg: VerifyProbeMessage) => {
        if (
          phase !== "reconnected" ||
          msg.runId !== params.runId ||
          msg.messageId === preDropMessageId
        ) {
          return;
        }
        if (postReconnectMessageId && msg.messageId !== postReconnectMessageId) {
          staleMessagesAccepted += 1;
          return;
        }
        clearTimeout(timer);
        client.off("probe:message", handler);
        resolve(msg.messageId);
      };
      client.on("probe:message", handler);
    });

    // Send a cross-run message first -> client MUST ignore it
    await params.triggerEmit(crypto.randomUUID());
    // Send valid post-reconnect message for this run
    const postMsg = await params.triggerEmit();
    postReconnectMessageId = postMsg.messageId;

    receivedMessageId = await messagePromise;

    const ok =
      initialConnected &&
      disconnectReason === "transport close" &&
      reconnectedWithinMs >= 0 &&
      reconnectedWithinMs <= reconnectLimit &&
      receivedMessageId === postReconnectMessageId &&
      receivedMessageId !== preDropMessageId &&
      staleMessagesAccepted === 0;

    return {
      ok,
      initialConnected,
      disconnectReason,
      reconnectedWithinMs,
      preDropMessageId,
      postReconnectMessageId,
      receivedMessageId,
      staleMessagesAccepted,
    };
  } finally {
    client.disconnect();
    client.close();
  }
}
