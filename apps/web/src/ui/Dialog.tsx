import { useEffect, useId, useRef, type ReactNode } from "react";
import { Icon } from "./icons.tsx";

export function Dialog({
  open,
  title,
  drawer = false,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  drawer?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (open && !wasOpenRef.current) {
      returnFocusRef.current =
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null;
      wasOpenRef.current = true;
      if (el) {
        if (!el.open && typeof el.showModal === "function") {
          el.showModal();
        }
        el.scrollTop = 0;
        const firstFocusable = el.querySelector<HTMLElement>(
          'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled])',
        );
        if (firstFocusable && !el.contains(document.activeElement)) {
          firstFocusable.focus();
        }
      }
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
      if (el?.open && typeof el.close === "function") {
        el.close();
      }
      const prev = returnFocusRef.current;
      returnFocusRef.current = null;
      if (prev && prev.isConnected) {
        queueMicrotask(() => prev.focus());
      }
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={ref}
      className={drawer ? "relay-dialog drawer" : "relay-dialog"}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <div className="relay-flex">
        <h2 className="relay-grow" id={titleId}>
          {title}
        </h2>
        <button
          type="button"
          className="relay-icon"
          aria-label="Close"
          onClick={onClose}
        >
          <Icon name="close" />
        </button>
      </div>
      {children}
    </dialog>
  );
}
