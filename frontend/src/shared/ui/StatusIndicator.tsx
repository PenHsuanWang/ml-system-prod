/**
 * Accessible Status Indicator conveying meaning via symbol + explicit label (never color alone).
 * Does not reinterpret backend domain states; callers pass the authoritative label directly.
 */

export type StatusTone = "ok" | "info" | "warn" | "danger" | "neutral";

const TONE_SYMBOLS: Readonly<Record<StatusTone, string>> = {
  ok: "●",
  info: "◆",
  warn: "▲",
  danger: "✕",
  neutral: "○",
};

export interface StatusIndicatorProps {
  readonly label: string;
  readonly tone?: StatusTone;
  readonly testId?: string;
}

export function StatusIndicator(props: StatusIndicatorProps) {
  const { label, tone = "neutral", testId } = props;
  const cls = tone === "neutral" ? "ml-status" : `ml-status ml-status-${tone}`;
  return (
    <span className={cls} data-testid={testId}>
      <span className="ml-status-symbol" aria-hidden="true">
        {TONE_SYMBOLS[tone]}
      </span>
      <span>{label}</span>
    </span>
  );
}
