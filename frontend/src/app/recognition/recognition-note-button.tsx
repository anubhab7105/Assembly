"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Info } from "lucide-react";

export function RecognitionNoteButton() {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const dismissTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const popoverId = useId();

  function cancelPendingDismiss() {
    if (dismissTimeoutRef.current !== null) {
      window.clearTimeout(dismissTimeoutRef.current);
      dismissTimeoutRef.current = null;
    }
  }

  function scheduleDismiss() {
    cancelPendingDismiss();
    dismissTimeoutRef.current = window.setTimeout(() => {
      setOpen(false);
      dismissTimeoutRef.current = null;
    }, 250);
  }

  useEffect(() => {
    return () => {
      if (dismissTimeoutRef.current !== null) {
        window.clearTimeout(dismissTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return undefined;

    function handlePointerDown(event: PointerEvent) {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        cancelPendingDismiss();
        setOpen(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        cancelPendingDismiss();
        setOpen(false);
      }
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  return (
    <div
      className="recognition-info-wrap"
      ref={wrapRef}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") {
          cancelPendingDismiss();
          setOpen(true);
        }
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") scheduleDismiss();
      }}
    >
      <button
        type="button"
        className="recognition-info-btn"
        aria-label="How recognition badges are calculated"
        aria-expanded={open}
        aria-controls={popoverId}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Info size={16} aria-hidden="true" />
      </button>
      <div
        id={popoverId}
        role="region"
        aria-label="Badge eligibility note"
        className={`recognition-info-popover${open ? " is-open" : ""}`}
        hidden={!open}
        onPointerEnter={(event) => {
          if (event.pointerType === "mouse") cancelPendingDismiss();
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "mouse") scheduleDismiss();
        }}
      >
        Your badge is based on the latest verified total of merged pull requests
        into Assembly&apos;s main branch. You can download one current level at a time.
      </div>
    </div>
  );
}
