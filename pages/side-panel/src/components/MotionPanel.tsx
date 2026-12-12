import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

export default function MotionPanel({
  open,
  menu = false,
  children,
}: {
  open: boolean;
  menu?: boolean;
  children: ReactNode;
}) {
  const [present, setPresent] = useState(open);
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const panel = ref.current;
    if (!panel) return;
    panel.inert = !open;
    if (open) {
      setPresent(true);
      return;
    }
    const transitions = panel.getAnimations();
    if (!transitions.length) {
      setPresent(false);
      return;
    }
    let active = true;
    Promise.allSettled(transitions.map(transition => transition.finished)).then(() => {
      if (active) setPresent(false);
    });
    return () => {
      active = false;
    };
  }, [open]);

  if (!open && !present) return null;
  return (
    <div ref={ref} className={menu ? 'nb-menu' : 'nb-collapse'} role={menu && open ? 'menu' : undefined}>
      {menu ? children : <div>{children}</div>}
    </div>
  );
}
