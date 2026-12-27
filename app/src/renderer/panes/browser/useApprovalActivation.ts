import { useEffect, useRef, useState, type HTMLAttributes } from 'react';

export const APPROVAL_DELAY_MS = 500;
const rearm = new Set<() => void>();

/** A fresh request and every answer give the surrounding approval buttons time to settle. */
export function useApprovalActivation() {
  const [disabled, setDisabled] = useState(true);
  const ready = useRef(false);
  const pending = useRef(false);
  const live = useRef(false);
  const pointer = useRef(false);
  const keyboard = useRef(false);
  useEffect(() => {
    live.current = true;
    let timer: ReturnType<typeof setTimeout>;
    const reset = () => {
      ready.current = false;
      pointer.current = false;
      keyboard.current = false;
      setDisabled(true);
      clearTimeout(timer);
      timer = setTimeout(() => { ready.current = true; setDisabled(pending.current); }, APPROVAL_DELAY_MS);
    };
    reset();
    rearm.add(reset);
    return () => { live.current = false; clearTimeout(timer); rearm.delete(reset); };
  }, []);
  const available = () => live.current && ready.current && !pending.current;
  const events: HTMLAttributes<HTMLDivElement> = {
    onPointerDownCapture: () => { pointer.current = available(); },
    onPointerCancelCapture: () => { pointer.current = false; },
    onKeyDownCapture: (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      keyboard.current = available() && !event.repeat;
      if (!keyboard.current) { event.preventDefault(); event.stopPropagation(); }
    },
    onKeyUpCapture: (event) => {
      if ((event.key === 'Enter' || event.key === ' ') && !keyboard.current) { event.preventDefault(); event.stopPropagation(); }
    },
    onClickCapture: (event) => {
      if (!available() || event.detail > 1 || (event.detail > 0 && !pointer.current)) { event.preventDefault(); event.stopPropagation(); }
      pointer.current = false;
    },
  };
  const run = async (send: () => Promise<boolean>) => {
    if (!available()) return;
    pending.current = true;
    setDisabled(true);
    for (const reset of rearm) reset();
    let accepted = false;
    try { accepted = await send(); }
    finally {
      if (live.current && !accepted) { pending.current = false; setDisabled(!ready.current); }
    }
  };
  return { disabled, events, run, isCurrent: () => live.current };
}
