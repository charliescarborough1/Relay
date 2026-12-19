import { useEffect, useState, type FormEvent } from "react";
import { Dialog } from "../ui/Dialog.tsx";
import { Icon } from "../ui/icons.tsx";
import {
  getProviderGuidance,
  type ProviderAvailability,
  type Role,
} from "./state.ts";

export interface RoleFormValues {
  name: string;
  provider: string;
  model: string;
  instructions: string;
  execution: Role["execution"];
  seconds: number;
  turns: number;
}

const KNOWN_PROVIDERS = ["claude", "codex", "agy", "ollama", "manual", "fake"];

export function RoleFormDialog({
  open,
  role,
  isLead,
  providers,
  busy,
  onClose,
  onSubmit,
}: {
  open: boolean;
  role: Role | null;
  isLead: boolean;
  providers: ProviderAvailability[];
  busy: boolean;
  onClose: () => void;
  onSubmit: (values: RoleFormValues) => Promise<void> | void;
}) {
  const [name, setName] = useState("");
  const [provider, setProvider] = useState("codex");
  const [model, setModel] = useState("codex-default");
  const [instructions, setInstructions] = useState("");
  const [execution, setExecution] = useState<Role["execution"]>("managed");
  const [seconds, setSeconds] = useState(300);
  const [turns, setTurns] = useState(10);

  useEffect(() => {
    if (!open) return;
    if (role) {
      setName(role.name);
      setProvider(role.provider);
      setModel(role.model);
      setInstructions(role.instructions);
      setExecution(role.execution);
      setSeconds(role.limits.seconds);
      setTurns(role.limits.turns);
    } else {
      setName("");
      setProvider(providers.find((p) => p.available)?.provider ?? "codex");
      setModel("default");
      setInstructions("");
      setExecution("managed");
      setSeconds(300);
      setTurns(10);
    }
  }, [open, role, providers]);

  const providerChoices = Array.from(
    new Set([
      ...providers.map((p) => p.provider),
      ...KNOWN_PROVIDERS,
      provider,
    ]),
  );

  const guidance = getProviderGuidance(providers, provider);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    const trimmedModel = model.trim() || "default";
    if (!trimmedName) return;
    await onSubmit({
      name: trimmedName,
      provider,
      model: trimmedModel,
      instructions: instructions.trim(),
      execution,
      seconds: Math.max(1, Number(seconds) || 60),
      turns: Math.max(1, Number(turns) || 1),
    });
  }

  return (
    <Dialog
      open={open}
      title={role ? "Edit role" : "Add role"}
      onClose={onClose}
    >
      <form onSubmit={handleSubmit}>
        <label>
          Role
          <input
            required
            maxLength={60}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Engineer"
          />
        </label>

        <label>
          Provider
          <select
            aria-label="Provider"
            value={provider}
            onChange={(e) => {
              const next = e.target.value;
              setProvider(next);
              if (next === "manual") setExecution("manual");
              else if (next === "agy") setExecution("interactive");
              else if (next === "ollama" && execution === "managed")
                setExecution("interactive");
            }}
          >
            {providerChoices.map((id) => {
              const info = getProviderGuidance(providers, id);
              return (
                <option key={id} value={id}>
                  {id}
                  {info.available ? "" : " (unavailable)"}
                </option>
              );
            })}
          </select>
        </label>

        {!guidance.available && (
          <div className="relay-notice warn" style={{ marginTop: 12 }}>
            <Icon name="question" />
            <div>
              <strong>Provider setup required</strong>
              <p>{guidance.guidance}</p>
            </div>
          </div>
        )}

        <label>
          Model
          <input
            required
            maxLength={80}
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder={
              provider === "ollama"
                ? "qwen2.5-coder:7b"
                : provider === "agy"
                  ? "default"
                  : "codex-default"
            }
          />
        </label>
        {provider === "ollama" && execution === "interactive" && (
          <p className="muted" style={{ marginTop: 6 }}>
            Interactive Ollama runs <code>ollama run &lt;model&gt;</code> against
            the operator-configured <code>OLLAMA_HOST</code>. Enter an installed
            model name (for example, <code>qwen2.5-coder:7b</code>).
          </p>
        )}

        <label>
          Execution
          <select
            value={execution}
            onChange={(e) => setExecution(e.target.value as Role["execution"])}
          >
            <option value="managed">Managed</option>
            <option value="interactive">Interactive</option>
            <option value="local">Local</option>
            <option value="manual">Manual</option>
          </select>
        </label>

        <label>
          Instructions
          <textarea
            rows={4}
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder="Describe responsibilities, coding standards, or review criteria…"
          />
        </label>

        <div className="relay-flex" style={{ marginTop: 12 }}>
          <label className="relay-grow" style={{ marginTop: 0 }}>
            Time limit (sec)
            <input
              type="number"
              min={1}
              max={86400}
              value={seconds}
              onChange={(e) => setSeconds(Number(e.target.value))}
            />
          </label>
          <label className="relay-grow" style={{ marginTop: 0 }}>
            Turn limit
            <input
              type="number"
              min={1}
              max={500}
              value={turns}
              onChange={(e) => setTurns(Number(e.target.value))}
            />
          </label>
        </div>

        <p className="muted">
          {isLead ? "This role coordinates delegated work. " : ""}
          Updating a role creates a new revision and does not alter running
          attempts.
        </p>

        <div className="relay-actions">
          <button
            type="button"
            className="relay-outline relay-push"
            onClick={onClose}
          >
            Cancel
          </button>
          <button type="submit" className="relay-primary" disabled={busy}>
            Save role
          </button>
        </div>
      </form>
    </Dialog>
  );
}
