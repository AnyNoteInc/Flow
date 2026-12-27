import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { outsideNotices } from './outside-notices';

it('tells a person in another program and opens the card on a press', () => {
  const made: { text: string; show: () => void; emitter: EventEmitter }[] = [], open = vi.fn();
  let away = true;
  const outside = outsideNotices({ wanted: () => away, open, create: text => {
    const notice = Object.assign(new EventEmitter(), { show: vi.fn() });
    made.push({ text, show: notice.show, emitter: notice });
    return notice as never;
  } });
  outside('Наблюдение «Сборка магазина»', '#/inbox?item=1');
  expect(made.map(({ text }) => text)).toEqual(['Наблюдение «Сборка магазина»']);
  expect(made[0]!.show).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  made[0]!.emitter.emit('click');
  expect(open).toHaveBeenCalledExactlyOnceWith('#/inbox?item=1');
  away = false;
  outside('Наблюдение «Сборка магазина»', '#/inbox?item=2');
  expect(made).toHaveLength(1);
});
