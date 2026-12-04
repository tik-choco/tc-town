import type { ComponentChildren } from "preact";

export function ImportStatus({ message, card, children }: {
  message: { text: string; error?: boolean } | null;
  card?: boolean;
  children?: ComponentChildren;
}) {
  return (
    <div class={message ? "cat-status-row" + (card ? " cat-card-status" : "") : "cat-empty-live-region"}>
      <p class={"cat-status" + (message?.error ? " cat-status-error" : "")}>
        <span role="status">{message && !message.error && message.text}</span>
        {message?.error && <span role="alert">{message.text}</span>}
      </p>
      {children}
    </div>
  );
}
