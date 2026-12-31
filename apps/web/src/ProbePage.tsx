import { useEffect, useRef, useState } from "react";
import type { ProbeAttempt } from "@mol/contracts";
import {
  createInitialProbeAttempt,
  createProbeManager,
  getProbeReasonLabel,
  getProbeStateLabel,
  type ProbeManager,
} from "./probe";

export function ProbePage() {
  const [attempt, setAttempt] = useState<ProbeAttempt>(createInitialProbeAttempt);
  const managerRef = useRef<ProbeManager | null>(null);

  useEffect(() => {
    const manager = createProbeManager({
      onStateChange: (next) => setAttempt(next),
    });
    managerRef.current = manager;
    return () => {
      manager.dispose();
      managerRef.current = null;
    };
  }, []);

  const handleCheck = () => {
    void managerRef.current?.start();
  };

  const stateLabel = getProbeStateLabel(attempt.state);
  const reasonLabel = getProbeReasonLabel(attempt.reason);
  const isRetryableFailure =
    attempt.state === "unavailable" ||
    attempt.state === "offline" ||
    attempt.state === "invalid" ||
    attempt.state === "timeout";
  const buttonLabel = isRetryableFailure ? "重試" : "檢查";

  return (
    <main
      style={{
        fontFamily: "system-ui, -apple-system, 'Noto Sans TC', sans-serif",
        maxWidth: "36rem",
        margin: "2.5rem auto",
        padding: "1.5rem",
        lineHeight: 1.6,
        color: "#111827",
      }}
    >
      <h1 style={{ fontSize: "1.5rem", marginBottom: "0.5rem" }}>
        前後端互通檢查
      </h1>
      <p style={{ color: "#4b5563", marginBottom: "1.5rem", fontSize: "0.95rem" }}>
        此頁面僅確認本次前端與後端的即時連線回覆，限個人隔離開發環境使用，
        不代表六組相容性驗證結果或業務開發進度。
      </p>

      <div style={{ marginBottom: "1.25rem" }}>
        <button
          type="button"
          onClick={handleCheck}
          style={{
            padding: "0.625rem 1.25rem",
            fontSize: "1rem",
            fontWeight: 600,
            borderRadius: "0.5rem",
            border: "1px solid #1d4ed8",
            backgroundColor: "#2563eb",
            color: "#ffffff",
            cursor: "pointer",
          }}
        >
          {buttonLabel}
        </button>
      </div>

      <section
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="probe-status"
        data-state={attempt.state}
        style={{
          padding: "1rem 1.25rem",
          borderRadius: "0.5rem",
          border: "1px solid #d1d5db",
          backgroundColor: "#f9fafb",
        }}
      >
        <p style={{ margin: "0 0 0.5rem 0", fontWeight: 700, fontSize: "1.1rem" }}>
          狀態：{stateLabel}
        </p>
        <p style={{ margin: "0 0 0.5rem 0", fontSize: "0.95rem" }}>
          本次檢查識別：
          <code data-testid="probe-check-id">
            {attempt.checkId ?? "尚未產生"}
          </code>
        </p>
        {reasonLabel ? (
          <p
            data-testid="probe-reason"
            style={{ margin: 0, color: "#991b1b", fontSize: "0.95rem" }}
          >
            說明：{reasonLabel}
          </p>
        ) : null}
      </section>
    </main>
  );
}
