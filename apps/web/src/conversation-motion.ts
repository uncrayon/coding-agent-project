import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

export function usePresentedAnswer(text: string, revealOnMount = false): string {
  const [shown, setShown] = useState(() => revealOnMount ? "" : text);
  const current = useRef(shown);
  const latest = useRef(text);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [motion] = useState(() => matchMedia("(prefers-reduced-motion: reduce)"));
  const update = (value: string) => { current.current = value; setShown(value); };
  const reveal = () => {
    const target = latest.current;
    const remaining = target.length - current.current.length;
    const end = current.current.length + Math.max(16, Math.ceil(remaining / 3));
    update(target.slice(0, end));
    timer.current = end < target.length ? setTimeout(reveal, 80) : null;
  };
  useEffect(() => {
    latest.current = text;
    if (motion.matches || !text.startsWith(current.current)) {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      update(text);
    } else if (text !== current.current && timer.current === null) timer.current = setTimeout(reveal, 80);
  }, [text]);
  useEffect(() => {
    const changed = () => {
      if (!motion.matches) return;
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      update(latest.current);
    };
    const media = motion;
    media.addEventListener("change", changed);
    return () => { if (timer.current !== null) clearTimeout(timer.current); media.removeEventListener("change", changed); };
  }, []);
  return shown;
}

export function useConversationFollow(ulid: string, lastSeq: number) {
  const scroll = useRef<HTMLDivElement>(null);
  const timeline = useRef<HTMLElement>(null);
  const [following, setFollowing] = useState(true);
  const follow = useRef(true);
  const hydrated = useRef(false);
  const frame = useRef<number | null>(null);
  const started = useRef(0);
  const [reduced] = useState(() => matchMedia("(prefers-reduced-motion: reduce)"));
  const followChanged = (value: boolean) => { follow.current = value; setFollowing(value); };
  const cancel = () => { if (frame.current !== null) cancelAnimationFrame(frame.current); frame.current = null; };
  const advance = (time: number) => {
    const el = scroll.current;
    if (!el || !follow.current) { frame.current = null; return; }
    const target = Math.max(0, el.scrollHeight - el.clientHeight);
    const distance = target - el.scrollTop;
    if (reduced.matches || time - started.current >= 360 || Math.abs(distance) <= 1) {
      el.scrollTop = target;
      frame.current = null;
    } else {
      el.scrollTop += distance * .24;
      frame.current = requestAnimationFrame(advance);
    }
  };
  const schedule = () => {
    const el = scroll.current;
    if (!el || !hydrated.current || !follow.current || frame.current !== null || Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1) return;
    started.current = performance.now();
    frame.current = requestAnimationFrame(advance);
  };
  const jump = () => { followChanged(true); schedule(); };

  useLayoutEffect(() => {
    hydrated.current = false;
    followChanged(true);
    const el = scroll.current;
    const content = timeline.current;
    if (!el || !content) return;
    const observer = new ResizeObserver(schedule);
    observer.observe(content);
    observer.observe(el);
    const scrolled = () => { if (frame.current === null) followChanged(el.scrollHeight - el.clientHeight - el.scrollTop <= 20); };
    const interrupted = () => { cancel(); followChanged(false); };
    const wheeled = (event: WheelEvent) => {
      interrupted();
      if (event.deltaY > 0 && el.scrollHeight - el.clientHeight - el.scrollTop <= 20) followChanged(true);
    };
    const keyed = (event: KeyboardEvent) => { if (["ArrowUp", "PageUp", "Home"].includes(event.key)) interrupted(); else if (event.key === "End") jump(); };
    el.addEventListener("scroll", scrolled, { passive: true });
    el.addEventListener("wheel", wheeled, { passive: true });
    el.addEventListener("pointerdown", interrupted, { passive: true });
    el.addEventListener("touchstart", interrupted, { passive: true });
    el.addEventListener("keydown", keyed);
    return () => {
      cancel(); observer.disconnect();
      el.removeEventListener("scroll", scrolled); el.removeEventListener("wheel", wheeled);
      el.removeEventListener("pointerdown", interrupted); el.removeEventListener("touchstart", interrupted); el.removeEventListener("keydown", keyed);
    };
  }, [ulid]);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || lastSeq === 0) return;
    if (!hydrated.current) { el.scrollTop = el.scrollHeight; hydrated.current = true; }
    else schedule();
  }, [lastSeq, ulid]);
  return { scroll, timeline, following, jump };
}
