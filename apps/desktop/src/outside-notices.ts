import type { Notification } from 'electron';

interface Options {
  /** The person wants notifications and is in another program now. */
  wanted: () => boolean;
  create: (text: string) => Pick<Notification, 'on' | 'show'>;
  open: (address: string) => void;
}
/** Notifications of macOS. A press opens the place in «Поток» they speak about. */
export function outsideNotices({ wanted, create, open }: Options) {
  // Without a reference the system forgets the press together with the object.
  const shown = new Set<Pick<Notification, 'on' | 'show'>>();
  return (text: string, address: string) => {
    if (!wanted()) return;
    const notice = create(text), forget = () => { shown.delete(notice); };
    shown.add(notice);
    notice.on('click', () => { forget(); open(address); });
    notice.on('close', forget);
    notice.on('failed', forget);
    if (shown.size > 20) shown.delete(shown.values().next().value!);
    notice.show();
  };
}
