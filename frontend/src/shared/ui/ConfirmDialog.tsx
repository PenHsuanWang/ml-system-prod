/**
 * Minimal accessible Confirmation Dialog presentation component (FE04-T04).
 *
 * Manages Escape-key dismissal, modal Tab/Shift+Tab focus containment, initial focus placement,
 * and focus restoration on close without adding an external modal library. Keeps busy-state and
 * callback updates decoupled from the open/close focus lifecycle so focus never resets mid-open.
 * Never auto-confirms or reinterprets backend operations.
 */

import { useEffect, useId, useRef } from "react";

import { Button } from "./Button";

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"]):not([disabled])',
].join(", ");

export interface FocusableElementLike {
  readonly isConnected?: boolean;
  readonly disabled?: boolean;
  focus(): void;
}

export interface DialogContainerLike extends FocusableElementLike {
  querySelectorAll(selector: string): Iterable<FocusableElementLike> | ArrayLike<FocusableElementLike>;
}

export interface KeyDownEventLike {
  readonly key: string;
  readonly shiftKey: boolean;
  preventDefault(): void;
}

export interface DialogDocumentLike {
  readonly activeElement: unknown;
  addEventListener(type: "keydown", listener: (event: KeyDownEventLike) => void): void;
  removeEventListener(type: "keydown", listener: (event: KeyDownEventLike) => void): void;
}

/**
 * Determine the next focus target inside a modal dialog for a Tab/Shift+Tab press.
 * Returns `null` when native browser Tab ordering can safely advance inside the modal,
 * or the explicit element to focus (calling `preventDefault()`) when wrapping or pulling
 * focus back inside the modal.
 */
export function computeDialogTabTarget<T extends FocusableElementLike>(
  focusables: readonly T[],
  activeElement: unknown,
  shiftKey: boolean,
): T | null {
  if (focusables.length === 0) {
    return null;
  }
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const currentIndex = focusables.indexOf(activeElement as T);

  if (currentIndex === -1) {
    return shiftKey ? last : first;
  }
  if (shiftKey && currentIndex === 0) {
    return last;
  }
  if (!shiftKey && currentIndex === focusables.length - 1) {
    return first;
  }
  return null;
}

export interface AttachConfirmDialogOptions {
  readonly doc: DialogDocumentLike;
  readonly dialogEl: DialogContainerLike | null;
  readonly initialFocusEl: FocusableElementLike | null;
  readonly isBusy: () => boolean;
  readonly getOnCancel: () => () => void;
}

/**
 * Attach modal focus capture, initial focus placement, Tab/Shift+Tab containment, Escape
 * handling, and focus restoration on close. Reads `isBusy` and `getOnCancel` dynamically so
 * callers only run this on modal open/close transitions.
 */
export function attachConfirmDialogFocusTrap(options: AttachConfirmDialogOptions): () => void {
  const { doc, dialogEl, initialFocusEl, isBusy, getOnCancel } = options;

  const previousFocus =
    doc.activeElement &&
    typeof (doc.activeElement as FocusableElementLike).focus === "function"
      ? (doc.activeElement as FocusableElementLike)
      : null;

  if (initialFocusEl && !initialFocusEl.disabled) {
    initialFocusEl.focus();
  } else {
    dialogEl?.focus();
  }

  const onKeyDown = (event: KeyDownEventLike) => {
    if (event.key === "Escape") {
      event.preventDefault();
      if (!isBusy()) {
        getOnCancel()();
      }
      return;
    }

    if (event.key === "Tab") {
      const focusables = dialogEl
        ? Array.from(dialogEl.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
            (el) => !el.disabled,
          )
        : [];
      if (focusables.length === 0) {
        event.preventDefault();
        dialogEl?.focus();
        return;
      }
      const wrappedTarget = computeDialogTabTarget(focusables, doc.activeElement, event.shiftKey);
      if (wrappedTarget !== null) {
        event.preventDefault();
        wrappedTarget.focus();
      }
    }
  };

  doc.addEventListener("keydown", onKeyDown);
  return () => {
    doc.removeEventListener("keydown", onKeyDown);
    if (previousFocus && previousFocus.isConnected !== false) {
      previousFocus.focus();
    }
  };
}

export interface ConfirmDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly destructive?: boolean;
  readonly busy?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

export function ConfirmDialog(props: ConfirmDialogProps) {
  const {
    open,
    title,
    description,
    confirmLabel = "Confirm",
    cancelLabel = "Cancel",
    destructive = false,
    busy = false,
    onConfirm,
    onCancel,
  } = props;
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const busyRef = useRef(busy);
  const onCancelRef = useRef(onCancel);

  useEffect(() => {
    busyRef.current = busy;
    onCancelRef.current = onCancel;
  }, [busy, onCancel]);

  useEffect(() => {
    if (!open || typeof document === "undefined") {
      return;
    }
    return attachConfirmDialogFocusTrap({
      doc: document as unknown as DialogDocumentLike,
      dialogEl: dialogRef.current,
      initialFocusEl: cancelBtnRef.current,
      isBusy: () => busyRef.current,
      getOnCancel: () => onCancelRef.current,
    });
  }, [open]);

  if (!open) {
    return null;
  }

  return (
    <div className="ml-dialog-backdrop" data-testid="confirm-dialog-backdrop">
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="ml-dialog"
        data-testid="confirm-dialog"
      >
        <h2 id={titleId} className="ml-card-title">
          {title}
        </h2>
        <p id={descId} style={{ margin: "0 0 16px 0", color: "var(--ml-ink-secondary)" }}>
          {description}
        </p>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
          <Button
            ref={cancelBtnRef}
            onClick={() => {
              if (!busy) onCancel();
            }}
            disabled={busy}
            data-testid="confirm-dialog-cancel"
          >
            {cancelLabel}
          </Button>
          <Button
            variant={destructive ? "danger" : "primary"}
            onClick={() => {
              if (!busy) onConfirm();
            }}
            disabled={busy}
            data-testid="confirm-dialog-confirm"
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
