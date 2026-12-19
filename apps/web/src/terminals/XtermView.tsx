import { useEffect, useRef } from "react";

export interface TerminalDimensions {
  cols: number;
  rows: number;
}

export interface TerminalEngine {
  open(container: HTMLElement): void;
  write(data: string): void;
  clear(): void;
  onData(listener: (data: string) => void): () => void;
  fit(): TerminalDimensions;
  focus(): void;
  dispose(): void;
}

export type TerminalEngineFactory = (options: {
  readOnly: boolean;
}) => Promise<TerminalEngine> | TerminalEngine;

export function createDomTerminalEngine(options: {
  readOnly: boolean;
}): TerminalEngine {
  let host: HTMLElement | null = null;
  let pre: HTMLPreElement | null = null;
  const listeners = new Set<(data: string) => void>();

  return {
    open(container) {
      host = container;
      pre = document.createElement("pre");
      pre.style.margin = "0";
      pre.style.whiteSpace = "pre-wrap";
      pre.style.wordBreak = "break-word";
      pre.style.fontFamily = "inherit";
      pre.dataset.readOnly = String(options.readOnly);
      container.innerHTML = "";
      container.appendChild(pre);
    },
    write(data) {
      if (!pre) return;
      pre.textContent = (pre.textContent ?? "") + data;
      if (host) host.scrollTop = host.scrollHeight;
    },
    clear() {
      if (pre) pre.textContent = "";
    },
    onData(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    fit() {
      if (!host) return { cols: 80, rows: 24 };
      const cols = Math.max(20, Math.floor(host.clientWidth / 8) || 80);
      const rows = Math.max(6, Math.floor(host.clientHeight / 20) || 24);
      return { cols, rows };
    },
    focus() {
      host?.focus();
    },
    dispose() {
      listeners.clear();
      if (host) host.innerHTML = "";
      host = null;
      pre = null;
    },
  };
}

export async function createXtermEngine(options: {
  readOnly: boolean;
}): Promise<TerminalEngine> {
  try {
    const [{ Terminal }, { FitAddon }] = await Promise.all([
      import("@xterm/xterm"),
      import("@xterm/addon-fit"),
      import("@xterm/xterm/css/xterm.css"),
    ]);
    const term = new Terminal({
      convertEol: true,
      disableStdin: options.readOnly,
      cursorBlink: !options.readOnly,
      fontSize: 13,
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
      theme: {
        background: "#15191f",
        foreground: "#d5dce8",
        cursor: "#749afa",
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);

    return {
      open(container) {
        term.open(container);
        fitAddon.fit();
      },
      write(data) {
        term.write(data);
      },
      clear() {
        term.clear();
      },
      onData(listener) {
        const sub = term.onData(listener);
        return () => sub.dispose();
      },
      fit() {
        fitAddon.fit();
        return { cols: term.cols || 80, rows: term.rows || 24 };
      },
      focus() {
        term.focus();
      },
      dispose() {
        term.dispose();
      },
    };
  } catch {
    return createDomTerminalEngine(options);
  }
}

export function XtermView({
  output,
  readOnly,
  focused,
  engineFactory = createXtermEngine,
  onData,
  onResize,
  onDetach,
  onFocus,
}: {
  output: string;
  readOnly: boolean;
  focused: boolean;
  engineFactory?: TerminalEngineFactory;
  onData?: (data: string) => void;
  onResize?: (dims: TerminalDimensions) => void;
  onDetach?: () => void;
  onFocus?: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const engineRef = useRef<TerminalEngine | null>(null);
  const writtenLenRef = useRef(0);
  const onDataRef = useRef(onData);
  const onResizeRef = useRef(onResize);
  const onDetachRef = useRef(onDetach);

  onDataRef.current = onData;
  onResizeRef.current = onResize;
  onDetachRef.current = onDetach;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    let disposed = false;
    let unsubData: (() => void) | null = null;
    let observer: ResizeObserver | null = null;
    let rafId: number | null = null;
    let lastDims: TerminalDimensions | null = null;
    writtenLenRef.current = 0;

    const fitAndNotify = () => {
      if (disposed || !engineRef.current) return;
      const dims = engineRef.current.fit();
      if (
        !lastDims ||
        dims.cols !== lastDims.cols ||
        dims.rows !== lastDims.rows
      ) {
        lastDims = dims;
        onResizeRef.current?.(dims);
      }
    };

    const scheduleFit = () => {
      if (disposed || rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        fitAndNotify();
      });
    };

    (async () => {
      const engine = await engineFactory({ readOnly });
      if (disposed) {
        engine.dispose();
        return;
      }
      engineRef.current = engine;
      engine.open(el);
      if (output) {
        engine.write(output);
        writtenLenRef.current = output.length;
      }
      fitAndNotify();

      unsubData = engine.onData((chunk) => {
        if (!readOnly) onDataRef.current?.(chunk);
      });

      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(() => {
          scheduleFit();
        });
        observer.observe(el);
      }
    })();

    const onWindowResize = () => {
      scheduleFit();
    };
    window.addEventListener("resize", onWindowResize);

    return () => {
      disposed = true;
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      window.removeEventListener("resize", onWindowResize);
      observer?.disconnect();
      unsubData?.();
      engineRef.current?.dispose();
      engineRef.current = null;
      onDetachRef.current?.();
    };
  }, [engineFactory, readOnly]);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    if (output.length < writtenLenRef.current) {
      engine.clear();
      writtenLenRef.current = 0;
    }
    if (output.length > writtenLenRef.current) {
      engine.write(output.slice(writtenLenRef.current));
      writtenLenRef.current = output.length;
    }
  }, [output]);

  useEffect(() => {
    const el = hostRef.current;
    if (
      focused &&
      el &&
      (document.activeElement === el || el.contains(document.activeElement))
    ) {
      engineRef.current?.focus();
    }
  }, [focused]);

  return (
    <div
      ref={hostRef}
      className="relay-xterm-host"
      tabIndex={0}
      aria-label={readOnly ? "Read-only terminal output" : "Interactive terminal"}
      onFocus={onFocus}
    />
  );
}
