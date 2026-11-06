import { useLayoutEffect, useRef, useState } from "preact/hooks";

/**
 * A `<pre>` cut at a few lines, as cards show tool input and output. When the text is longer than
 * the cut, a fade marks it and Show all opens the whole text (docs/M5-PLAN.md §1.10 b).
 */
export function Clip({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const [cut, setCut] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !open) setCut(el.scrollHeight > el.clientHeight + 1);
  }, [text, open]);
  return (
    <div class={`clip ${cut && !open ? "cut" : ""}`}>
      <pre ref={ref} class={open ? "open" : ""}>
        {text}
      </pre>
      {(cut || open) && (
        <button type="button" class="btn ghost small-btn expand" data-testid="expand" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}
