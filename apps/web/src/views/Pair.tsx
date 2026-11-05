import { useState } from "preact/hooks";
import { api, type Failure } from "../api.ts";

const MESSAGES: Partial<Record<Failure["error"], string>> = {
  unauthorized: "That code is wrong or has expired.",
  rate_limited: "Too many attempts. Wait a few minutes and try again.",
  network: "Can't reach the control plane.",
};

const format = (digits: string) => (digits.length > 5 ? `${digits.slice(0, 5)}-${digits.slice(5)}` : digits);

function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/Android/.test(ua)) return "Android phone";
  return "Browser";
}

export function Pair({ onPaired }: { onPaired: () => void }) {
  const [digits, setDigits] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy || digits.length !== 10) return;
    setBusy(true);
    setError(null);
    const r = await api.claim(digits, deviceName());
    setBusy(false);
    if (r.ok) return onPaired();
    setError(MESSAGES[r.failure.error] ?? `Pairing failed (${r.status || "network"}).`);
  };

  return (
    <main class="pair">
      <form class="pair-form" onSubmit={submit}>
        <h1>Pair this device</h1>
        <p class="muted">Enter the 10-digit code that the control plane printed.</p>
        <input
          data-testid="pair-code"
          class="code-input"
          inputMode="numeric"
          autocomplete="one-time-code"
          aria-label="Pairing code"
          placeholder="00000-00000"
          value={format(digits)}
          onInput={(e) => setDigits(e.currentTarget.value.replace(/\D/g, "").slice(0, 10))}
        />
        {error && (
          <p class="form-error" role="alert" data-testid="pair-error">
            {error}
          </p>
        )}
        <button data-testid="pair-submit" class="btn primary wide" type="submit" disabled={busy || digits.length !== 10}>
          {busy ? "Pairing" : "Pair"}
        </button>
      </form>
    </main>
  );
}
