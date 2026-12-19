import { useRef, useState, type DragEvent, type FormEvent } from "react";
import { Icon } from "../ui/icons.tsx";
import {
  RELAY_BUCKET_MIME,
  addBucketItem,
  extractDroppedText,
  loadBucketItems,
  removeBucketItem,
  saveBucketItems,
  type BucketItem,
} from "./bucket.ts";

export interface FloatingToolbarProps {
  onInsertSnippet?: (text: string) => void;
  usageOpen?: boolean;
  onToggleUsage?: () => void;
}

type ToolId = "bucket";

const SOURCE_LABELS: Record<BucketItem["source"], string> = {
  drag: "Dragged",
  clipboard: "Clipboard",
  selection: "Selected",
  manual: "Pasted",
};

export function FloatingToolbar({
  onInsertSnippet,
  usageOpen = false,
  onToggleUsage,
}: FloatingToolbarProps) {
  const [toolbarOpen, setToolbarOpen] = useState(false);
  const [activeTool, setActiveTool] = useState<ToolId | null>(null);
  const [items, setItems] = useState<BucketItem[]>(() => loadBucketItems());
  const [manualText, setManualText] = useState("");
  const [dropActive, setDropActive] = useState(false);
  const [fabDropActive, setFabDropActive] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  function showNotice(msg: string) {
    setNotice(msg);
    window.setTimeout(() => {
      setNotice((prev) => (prev === msg ? null : prev));
    }, 2400);
  }

  function pushSnippet(text: string, source: BucketItem["source"]) {
    const trimmed = text.trim();
    if (!trimmed) return false;
    setItems((prev) => {
      const next = addBucketItem(prev, trimmed, source);
      saveBucketItems(next);
      return next;
    });
    return true;
  }

  function handleRemove(id: string) {
    setItems((prev) => {
      const next = removeBucketItem(prev, id);
      saveBucketItems(next);
      return next;
    });
  }

  function handleClearAll() {
    setItems([]);
    saveBucketItems([]);
  }

  function handleDropIntoBucket(e: DragEvent) {
    e.preventDefault();
    setDropActive(false);
    setFabDropActive(false);
    // Ignore drags that originated from inside the bucket itself
    if (e.dataTransfer.types.includes(RELAY_BUCKET_MIME)) return;
    const dropped = extractDroppedText(e.dataTransfer);
    if (pushSnippet(dropped, "drag")) {
      setToolbarOpen(true);
      setActiveTool("bucket");
      showNotice("Added to bucket");
    }
  }

  function handleDragOverBucket(e: DragEvent, isFab = false) {
    if (e.dataTransfer.types.includes(RELAY_BUCKET_MIME)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (isFab) setFabDropActive(true);
    else setDropActive(true);
  }

  function handleSaveSelection() {
    const selected =
      typeof window !== "undefined"
        ? (window.getSelection()?.toString() ?? "")
        : "";
    if (pushSnippet(selected, "selection")) {
      setToolbarOpen(true);
      setActiveTool("bucket");
      showNotice("Saved highlighted text");
    } else {
      setToolbarOpen(true);
      setActiveTool("bucket");
      showNotice("Highlight text first, or drag it into the bucket");
    }
  }

  async function handlePasteClipboard() {
    setToolbarOpen(true);
    setActiveTool("bucket");
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.readText === "function"
    ) {
      try {
        const clip = await navigator.clipboard.readText();
        if (pushSnippet(clip, "clipboard")) {
          showNotice("Added from clipboard");
          return;
        }
        showNotice("Clipboard is empty");
        return;
      } catch {
        // Permission denied or insecure context — fall back to quick-paste input
      }
    }
    showNotice("Press ⌘V / Ctrl+V in the box below to paste");
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }

  function handleManualSubmit(e: FormEvent) {
    e.preventDefault();
    if (pushSnippet(manualText, "manual")) {
      setManualText("");
      showNotice("Added to bucket");
    }
  }

  async function handleCopyItem(item: BucketItem) {
    try {
      await navigator.clipboard?.writeText(item.text);
      setCopiedId(item.id);
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === item.id ? null : prev));
      }, 1400);
    } catch {
      // Ignore clipboard write errors
    }
  }

  const bucketOpen = toolbarOpen && activeTool === "bucket";

  return (
    <div className="relay-toolbox" data-testid="floating-toolbox">
      {bucketOpen && (
        <section
          className="relay-bucket-panel"
          aria-label="Text bucket"
          data-testid="bucket-panel"
        >
          <header className="relay-bucket-head">
            <span className="relay-bucket-title">
              <Icon name="bucket" />
              <strong>Bucket</strong>
              <span className="relay-counter">{items.length}</span>
            </span>
            <div className="relay-bucket-head-actions">
              {items.length > 0 && (
                <button
                  type="button"
                  className="relay-bucket-clear"
                  onClick={handleClearAll}
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                className="relay-icon"
                aria-label="Close bucket"
                onClick={() => setActiveTool(null)}
              >
                <Icon name="close" />
              </button>
            </div>
          </header>

          <div
            className={
              dropActive ? "relay-bucket-dropzone over" : "relay-bucket-dropzone"
            }
            data-testid="bucket-dropzone"
            onDragOver={(e) => handleDragOverBucket(e, false)}
            onDragLeave={() => setDropActive(false)}
            onDrop={handleDropIntoBucket}
          >
            <Icon name="bucket" />
            <span>
              {dropActive
                ? "Release to save into bucket"
                : "Drag highlighted text here to save"}
            </span>
          </div>

          <form className="relay-bucket-input-row" onSubmit={handleManualSubmit}>
            <input
              ref={inputRef}
              type="text"
              className="relay-field"
              aria-label="Paste or type text for bucket"
              placeholder="Or paste (⌘V) / type snippet…"
              value={manualText}
              onChange={(e) => setManualText(e.target.value)}
            />
            <button
              type="submit"
              className="relay-outline"
              disabled={!manualText.trim()}
            >
              Add
            </button>
          </form>

          {notice && (
            <div className="relay-bucket-notice" role="status">
              {notice}
            </div>
          )}

          <div className="relay-bucket-list" role="list">
            {items.length === 0 ? (
              <p className="relay-bucket-empty">
                No saved snippets yet. Highlight text from an agent or paste
                from your clipboard, then drag any saved item into a prompt box.
              </p>
            ) : (
              items.map((item) => (
                <div
                  key={item.id}
                  role="listitem"
                  className="relay-bucket-item"
                  draggable
                  title={item.text}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = "copy";
                    e.dataTransfer.setData("text/plain", item.text);
                    e.dataTransfer.setData(RELAY_BUCKET_MIME, item.text);
                  }}
                >
                  <span
                    className="relay-drag-handle"
                    aria-hidden="true"
                    title="Drag into a prompt box"
                  >
                    <Icon name="grip" />
                  </span>
                  <div className="relay-bucket-item-body">
                    <span className="relay-bucket-item-text">{item.text}</span>
                    <small className="relay-bucket-item-meta">
                      {SOURCE_LABELS[item.source]}
                    </small>
                  </div>
                  <div className="relay-bucket-item-actions">
                    {onInsertSnippet && (
                      <button
                        type="button"
                        className="relay-icon"
                        title="Insert into prompt"
                        aria-label="Insert snippet into prompt"
                        onClick={() => onInsertSnippet(item.text)}
                      >
                        <Icon name="send" />
                      </button>
                    )}
                    <button
                      type="button"
                      className="relay-icon"
                      title={copiedId === item.id ? "Copied" : "Copy snippet"}
                      aria-label="Copy snippet"
                      onClick={() => void handleCopyItem(item)}
                    >
                      <Icon name={copiedId === item.id ? "done" : "copy"} />
                    </button>
                    <button
                      type="button"
                      className="relay-icon"
                      title="Remove snippet"
                      aria-label="Remove snippet"
                      onClick={() => handleRemove(item.id)}
                    >
                      <Icon name="close" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          {items.length > 0 && (
            <div className="relay-bucket-foot">
              Drag any snippet into a prompt box
            </div>
          )}
        </section>
      )}

      <div className="relay-toolbox-dock">
        {toolbarOpen && (
          <div
            className="relay-toolbox-bar"
            role="toolbar"
            aria-label="Quick tools"
            data-testid="floating-toolbar"
          >
            <button
              type="button"
              className={
                activeTool === "bucket"
                  ? "relay-toolbox-tool on"
                  : "relay-toolbox-tool"
              }
              aria-pressed={activeTool === "bucket"}
              title="Open text bucket"
              onClick={() =>
                setActiveTool((prev) => (prev === "bucket" ? null : "bucket"))
              }
            >
              <Icon name="bucket" />
              <span>Bucket</span>
              {items.length > 0 && (
                <span className="relay-toolbox-badge">{items.length}</span>
              )}
            </button>

            <button
              type="button"
              className="relay-toolbox-tool"
              title="Save currently highlighted text into bucket"
              onMouseDown={(e) => {
                // Keep current browser text selection intact on click
                e.preventDefault();
              }}
              onClick={handleSaveSelection}
            >
              <Icon name="plus" />
              <span>Save highlight</span>
            </button>

            <button
              type="button"
              className="relay-toolbox-tool"
              title="Add clipboard text into bucket"
              onClick={() => void handlePasteClipboard()}
            >
              <Icon name="clipboard" />
              <span>Clipboard</span>
            </button>

            {onToggleUsage && (
              <button
                type="button"
                className={
                  usageOpen ? "relay-toolbox-tool on" : "relay-toolbox-tool"
                }
                aria-pressed={usageOpen}
                title="Toggle usage meter & context counter (Alt+U)"
                onClick={onToggleUsage}
              >
                <Icon name="gauge" />
                <span>Usage</span>
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          className={[
            "relay-toolbox-fab",
            toolbarOpen ? "open" : "",
            fabDropActive ? "drop-over" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          aria-expanded={toolbarOpen}
          aria-label={toolbarOpen ? "Close toolbar" : "Open toolbar"}
          title={
            fabDropActive
              ? "Drop text to save in bucket"
              : toolbarOpen
                ? "Close toolbar"
                : "Open toolbar (or drop highlighted text here)"
          }
          onDragOver={(e) => handleDragOverBucket(e, true)}
          onDragLeave={() => setFabDropActive(false)}
          onDrop={handleDropIntoBucket}
          onClick={() => {
            setToolbarOpen((prev) => {
              const next = !prev;
              if (!next) setActiveTool(null);
              return next;
            });
          }}
        >
          <Icon name={toolbarOpen ? "close" : "tools"} />
          <span>{fabDropActive ? "Drop in bucket" : "Tools"}</span>
          {!toolbarOpen && items.length > 0 && (
            <span className="relay-toolbox-badge">{items.length}</span>
          )}
        </button>
      </div>
    </div>
  );
}
