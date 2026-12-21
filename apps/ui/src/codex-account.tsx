import { Button, Card } from '@flow/design-system'
import { CheckCircle2, CircleAlert, ExternalLink, MessageSquare } from './icons'
import type { AccountControl } from './account'
import './chat.css'

export function CodexAccount({ account, failed, working, run }: AccountControl) {
  const connected = account?.available
  const pending = account?.pending
  const replay = account?.mode === 'replay'
  return (
    <Card className="config codex-account">
      <header>
        <h2>Codex</h2>
        {account?.version && <code>v{account.version}</code>}
      </header>
      {!window.flow ? <p>Подключение доступно в настольном приложении «Поток».</p> : (
        <>
          <div className="account-status" role="status" data-connected={!!connected}>
            {connected ? <CheckCircle2 size={19} aria-hidden /> : <CircleAlert size={19} aria-hidden />}
            {replay ? 'Тестовый режим · воспроизведение записи' :
              !account ? 'Проверяем подключение…' : !account.online ? 'Сервер Codex недоступен' :
              pending ? 'Завершите вход в браузере' : !connected ? 'Вход не выполнен' :
              account.method === 'apiKey' ? 'Выполнен вход по ключу API' : 'Выполнен вход через ChatGPT'}
          </div>
          {!replay && !connected && <p>
            {account?.online === false ? 'Проверьте установку Codex и повторите подключение.' :
              '«Поток» использует отдельный профиль. При входе через ChatGPT содержимое ваших сообщений обрабатывается OpenAI.'}
          </p>}
          {connected && <div className="codex-profile">
            <span>{replay ? 'Пример диалога' : account.mode === 'smoke' ? 'Разовый сеанс' : 'Отдельный профиль «Потока»'}</span>
            <p>{replay ? 'Чат использует тестовые записи. Сообщения остаются на этом компьютере.' :
              account.mode === 'smoke' ? 'После закрытия проверочного сеанса потребуется войти снова.' :
              'Ваши личные настройки Codex не меняются. Доступны текстовые запросы без файлов и снимков.'}</p>
            {account.memoryAccess === 'ready' && <a href="#/memory">Настройки памяти</a>}
          </div>}
          <div className="account-actions">
            {connected && <a href="#/overview"><MessageSquare size={16} aria-hidden />Открыть чат</a>}
            {connected || pending ? (
              <Button disabled={working} onClick={() => void run('logout')}>{pending ? 'Отменить вход' : 'Выйти'}</Button>
            ) : account?.online ? (
              <>
                <Button variant="primary" disabled={working} onClick={() => void run('chatgpt')}>
                  {replay ? 'Подключить запись' : 'Войти через ChatGPT'}<ExternalLink size={16} aria-hidden />
                </Button>
                {account.mode === 'live' && <Button disabled={working} onClick={() => void run('apiKey')}>Использовать сохранённый ключ API</Button>}
              </>
            ) : null}
            {(!account?.online || pending) && <Button disabled={working} onClick={() => void run('refresh')}>Проверить снова</Button>}
          </div>
          {!connected && !pending && account?.mode === 'live' && account.online && <details>
            <summary>Как сохранить ключ API</summary>
            <p>Закройте приложение и запустите <code>pnpm --filter @flow/desktop run set-api-key</code> в терминале проекта с тем же FLOW_HOME. Ввод ключа скрыт. После сохранения откройте «Поток» снова.</p>
          </details>}
          {account?.loginError && !connected && <p role="alert">{account.loginError === 'credentials'
            ? 'Вход подтверждён, но система не сохранила его. Проверьте доступ к хранилищу ключей и повторите вход.'
            : 'Вход не завершён. Начните его заново и дождитесь подтверждения в браузере.'}</p>}
          {failed && <p role="alert">Не удалось изменить подключение. Проверьте доступность сервера и хранилища ключей.</p>}
        </>
      )}
    </Card>
  )
}
