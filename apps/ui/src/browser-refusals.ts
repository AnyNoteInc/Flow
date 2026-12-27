import type { BrowserRefusal } from '@flow/shared'

/** Why the built-in browser did not open an address, as the person reads it. */
export const refusals: Record<BrowserRefusal, string> = {
  address: 'Введите адрес сайта, например example.com.',
  scheme: 'Открываются сайты по https: и адреса этого компьютера, например http://127.0.0.1:8080.',
  credentials: 'Уберите имя и пароль из адреса: войдите на самой странице.',
  full: 'Открыто восемь вкладок. Закройте одну, чтобы открыть новую.',
  local: 'Ссылка ведёт на этот компьютер. Если доверяете ей, введите адрес в строке браузера сами.',
}
