import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

export function escapeAttrValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export interface VirtualFocusPlan {
  readonly ready: boolean;
  readonly selector: string | null;
}

export function useVirtualFocusTarget<T extends { readonly seq: number }>({
  scrollerRef,
  prepare,
  maxAttempts = 5,
}: {
  readonly scrollerRef: RefObject<HTMLElement | null>;
  readonly prepare: (target: T) => VirtualFocusPlan;
  readonly maxAttempts?: number;
}) {
  const seqRef = useRef(0);
  const [pending, setPending] = useState<T | null>(null);

  const requestFocus = useCallback((target: Omit<T, "seq"> & { readonly seq?: number }) => {
    const seq = target.seq ?? ++seqRef.current;
    seqRef.current = Math.max(seqRef.current, seq);
    setPending({ ...target, seq } as T);
  }, []);

  const clearFocus = useCallback(() => setPending(null), []);

  useEffect(() => {
    if (!pending) return;
    const plan = prepare(pending);
    if (!plan.ready) return;
    if (plan.selector === null) {
      setPending((prev) => (prev?.seq === pending.seq ? null : prev));
      return;
    }

    let cancelled = false;
    let attempts = 0;
    let rafId: number | undefined;
    const selector = plan.selector;
    const tryFocusDom = () => {
      if (cancelled) return;
      const root = scrollerRef.current;
      if (!root) return;
      const targetEl = root.querySelector<HTMLElement>(selector);
      if (targetEl) {
        targetEl.focus({ preventScroll: true });
        setPending((prev) => (prev?.seq === pending.seq ? null : prev));
        return;
      }
      if (++attempts < maxAttempts) {
        rafId = requestAnimationFrame(tryFocusDom);
      } else {
        setPending((prev) => (prev?.seq === pending.seq ? null : prev));
      }
    };
    rafId = requestAnimationFrame(tryFocusDom);
    return () => {
      cancelled = true;
      if (rafId !== undefined) cancelAnimationFrame(rafId);
    };
  }, [maxAttempts, pending, prepare, scrollerRef]);

  return { requestFocus, clearFocus } as const;
}
