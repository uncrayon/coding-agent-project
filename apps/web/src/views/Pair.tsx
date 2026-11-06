import { useState } from "preact/hooks";
import { api, type Failure } from "../api.ts";

const MESSAGES: Partial<Record<Failure["error"], string>> = {
  unauthorized: "That code is wrong or has expired.",
  rate_limited: "Too many attempts. Wait a few minutes and try again.",
  network: "Can't reach the control plane.",
};

const DIGITS = 16;

/** Grouped 4-6-6 as the code is read out: the 4-digit id, then the secret in two halves. */
const format = (d: string) => [d.slice(0, 4), d.slice(4, 10), d.slice(10)].filter(Boolean).join(" ");

function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/Android/.test(ua)) return "Android phone";
  return "Browser";
}

/** `link`: a code from the address (`#pair=<code>`, or with M4's `.<ticket>`), filled in for the person to confirm. */
export function Pair({ onPaired, link = null }: { onPaired: () => void; link?: { code: string; ticket: string | null } | null }) {
  const [digits, setDigits] = useState(() => (link ? link.code.replace(/\D/g, "").slice(0, DIGITS) : ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: Event) => {
    e.preventDefault();
    if (busy || digits.length !== DIGITS) return;
    setBusy(true);
    setError(null);
    const r = await api.claim(digits, deviceName(), link && link.code.replace(/\D/g, "") === digits ? link.ticket : null);
    setBusy(false);
    if (r.ok) return onPaired();
    setError(MESSAGES[r.failure.error] ?? `Pairing failed (${r.status || "network"}).`);
  };

  return (
    <main class="pair" data-testid="pair">
      <form class="pair-form" onSubmit={submit}>
        <h1>Pair this device</h1>
        <p class="muted">Enter the 16-digit code that the control plane printed.</p>
        <input
          data-testid="pair-code"
          class="code-input"
          inputMode="numeric"
          autocomplete="one-time-code"
          aria-label="Pairing code"
          placeholder="0000 000000 000000"
          value={format(digits)}
          onInput={(e) => setDigits(e.currentTarget.value.replace(/\D/g, "").slice(0, DIGITS))}
        />
        {error && (
          <p class="form-error" role="alert" data-testid="pair-error">
            {error}
          </p>
        )}
        <button data-testid="pair-submit" class="btn primary wide" type="submit" disabled={busy || digits.length !== DIGITS}>
          {busy ? "Pairing" : "Pair"}
        </button>
      </form>
    </main>
  );
}
