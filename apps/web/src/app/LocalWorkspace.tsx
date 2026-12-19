import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { httpTransport, type ClientError } from "@relay/client";
import type { Transport } from "@relay/contracts";
import "./pair.css";

export function LocalWorkspace({
  children,
}: {
  children: (client: Transport) => ReactNode;
}) {
  const [phase, setPhase] = useState<"checking" | "pair" | "ready" | "offline">(
    "checking",
  );
  const [version, setVersion] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [client] = useState(() =>
    httpTransport({
      onStop(reason) {
        if (reason === "cursor_expired") setVersion((v) => v + 1);
        else setPhase(reason === "signed_out" ? "pair" : "offline");
      },
    }),
  );
  useEffect(() => {
    if (phase !== "checking") return;
    let active = true;
    client.resume().then(
      () => {
        if (active) setPhase("ready");
      },
      (err) => {
        if (active)
          setPhase((err as ClientError).status === 401 ? "pair" : "offline");
      },
    );
    return () => {
      active = false;
    };
  }, [phase, client]);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const code = String(new FormData(form).get("code") ?? "").trim();
    if (!code || busy) return;
    setBusy(true);
    setError("");
    try {
      await client.pair(code);
      setPhase("ready");
    } catch (err) {
      form.reset();
      if ((err as ClientError).status === 403)
        setError(
          "That code is invalid or expired. Press Enter in the Relay terminal for a new code.",
        );
      else setPhase("offline");
    } finally {
      setBusy(false);
    }
  }
  if (phase === "ready") return <div key={version}>{children(client)}</div>;
  return (
    <main className="relay-pair">
      <section>
        <strong>Relay</strong>
        {phase === "checking" ? (
          <p role="status">Connecting to this Mac…</p>
        ) : phase === "offline" ? (
          <>
            <h1>Local service unavailable</h1>
            <p>Open the address printed by the Relay service on this Mac.</p>
            <button onClick={() => setPhase("checking")}>Try again</button>
          </>
        ) : (
          <>
            <h1>Pair this browser</h1>
            <p>
              Enter the single-use code shown in the Relay terminal on this Mac.
              It expires in five minutes.
            </p>
            <form onSubmit={submit}>
              <label>
                Pairing code
                <input
                  name="code"
                  autoComplete="one-time-code"
                  autoCapitalize="characters"
                  autoFocus
                  required
                  maxLength={64}
                  spellCheck={false}
                  placeholder="XXXX-XXXX"
                />
              </label>
              {error && <p role="alert">{error}</p>}
              <button disabled={busy}>
                {busy ? "Pairing…" : "Pair browser"}
              </button>
            </form>
          </>
        )}
        <a href="/?demo=1">Explore the demo</a>
      </section>
    </main>
  );
}
