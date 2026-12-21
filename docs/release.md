# Сборка и выпуск «Потока»

## Локальная проверка

Для сборки нужны Node.js из `.nvmrc`, pnpm из `packageManager` и инструменты компиляции нативных модулей для текущей ОС. На macOS установите Xcode Command Line Tools. Запустите из корня репозитория

```bash
pnpm install --frozen-lockfile
pnpm turbo run build lint typecheck test
pnpm --filter @flow/desktop run test:packaging
pnpm --filter @flow/desktop run fetch:codex
pnpm --filter @flow/desktop run contract:codex
pnpm --filter @flow/desktop run package --mac-all
pnpm --filter @flow/desktop run verify:release
pnpm --filter @flow/desktop run e2e
(cd apps/desktop/release && shasum -a 256 -c SHA256SUMS-mac.txt)
```

Без `--mac-all` команда собирает текущую архитектуру. На macOS артефакты в `apps/desktop/release/` включают DMG и ZIP для Apple Silicon и Intel, в Windows создаётся NSIS, в Linux — AppImage. Собирайте каждую платформу на её ОС. Скрипт проверяет состав ASAR, настройки Electron, наличие исполняемых файлов и контрольные суммы. На macOS дополнительно сверяет архитектуру и локальную подпись. `smoke:release` запускает приложение в новом временном профиле на macOS без входа и отправки пользовательских запросов в Codex. При настроенном источнике сборка может скачать компонент n8n.

Локальная подпись macOS (ad hoc) служит для проверки состава и прав. При включённой проверке библиотек macOS не запускает такой пакет без общего Team ID. Скрипт сверяет Hardened Runtime и точный набор прав приложения и каждого Electron Helper через `codesign`. Разрешён только JIT. В режиме `--signed` проверяются также подпись Developer ID у каждого DMG и подпись с нотаризацией у приложения. Задайте `MAC_TEAM_ID`, чтобы дополнительно сверять команду разработчика у приложения, помощников и DMG. Без этой переменной проверяется принадлежность сертификата к Developer ID Application. Команду `pnpm --filter @flow/desktop run smoke:release` запускайте после подписи Developer ID.

Сборка `e2e` отдельная, с тестовыми записями и разрешённым подключением Playwright. На macOS после проверки пакета тесты запускают его `app.asar` в закреплённом Electron с временным профилем. Это не проверяет запуск подписанного релизного исполняемого файла. Сборку для тестов нельзя распространять.

## Обновления

Базовый HTTPS-адрес каталога задаёт `FLOW_UPDATES_BASE_URL` во время сборки. Без него приложение не обращается за обновлениями. В настройках выбирается подкаталог `pilot/` или `stable/`. Приложение проверяет наличие версии по кнопке. Автоматическая загрузка и установка выключены. Локальная проверка HTTPS и ограничений перенаправления на macOS запускается командой `pnpm --filter @flow/desktop run test:updates`.

## GitHub Actions

- [CI](../.github/workflows/ci.yml) проверяет проект, контракты и запуск тестовой сборки на Linux. При ручном запуске — ещё на macOS и Windows.
- [Release](../.github/workflows/release.yml) при ручном запуске создаёт артефакты без публикации. Подготовка ресурсов отделена от подписи, перед упаковкой сверяется их дайджест. При отправке тега `vX.Y.Z`, совпадающего с версией приложения, собирается macOS: подпись, нотаризация, черновик GitHub Release. Выкладка в пилотный канал выполняется, только если задана переменная `UPDATES_S3_BUCKET`.
- [Pilot](../.github/workflows/pilot.yml) при ручном запуске из `main` собирает DMG без подписи Apple для Apple Silicon, запускает приложение в новом профиле и создаёт черновик предварительного релиза. [Описание релиза](pilot-release.md) объясняет, как разрешить первый запуск. Локально: `FLOW_N8N_ARCHIVES=<папка> pnpm --filter @flow/desktop run package --pilot`. Проверку `smoke:release --pilot` не запускайте на своём Mac: она создаёт записи в «Связке ключей».
- [Promote](../.github/workflows/promote.yml) проверяет черновик, сверяет контрольные суммы, копирует файлы в стабильный канал и публикует релиз после одобрения ответственного.
- [Components](../.github/workflows/components.yml) предназначен для отдельных тяжёлых компонентов.

Разрешения на выпуск и одобрение окружений настраиваются в репозитории. Для релиза macOS в окружении `release` нужны секреты `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` и переменная `MAC_TEAM_ID`. Учётные данные подписи Windows и адреса обновлений в пилоте не нужны. Их точные имена заданы в [release.yml](../.github/workflows/release.yml). Для `internal-updates` и `stable` требуются защищённый self-hosted runner с меткой `flow-updates`, AWS CLI, gh, переменные `UPDATES_S3_ENDPOINT`, `UPDATES_S3_BUCKET` и секреты `UPDATES_S3_ACCESS_KEY_ID`, `UPDATES_S3_SECRET_ACCESS_KEY`. Ограничьте доступ к запуску доверенными ветками и тегами. Не храните значения в Git.

Для локального этапа 1 публикация отложена по решению пользователя. Зелёный статус GitHub Actions и подписанный пилотный релиз остаются отдельными критериями S0-12.

## Компонент n8n

Собирайте на целевой платформе с версией Node из `versions.json`. Для подготовки локального окружения выполните `pnpm --filter @flow/engine run fetch:n8n`. Скрипт использует отдельный зафиксированный граф npm, выключает скрипты установки зависимостей и явно собирает sqlite3. После `pnpm turbo run build --filter=@flow/n8n-nodes-flow` выполните `pnpm --filter @flow/engine run pack:n8n`. Архив содержит Node, n8n и только подготовленные расширения. Секреты и пользовательские данные в него не входят.

Проверка `pnpm --filter @flow/engine run test:n8n` требует Docker. Вариант с `--local` проверяет локальную установку. Команда `pnpm --filter @flow/desktop run e2e` собирает зависимости и подготавливает n8n перед запуском Playwright. Кэш установленного компонента используется повторно. Ошибка подготовки останавливает тесты. Сценарии управления тестовым окном выполняются на macOS и Windows.

**Внутри приложения (пилот, macOS).** Передайте сборке папку с архивами: n8n ляжет в `Contents/Resources/n8n` и будет подписан вместе с приложением. Нужен архив каждой собираемой архитектуры, архив Intel собирается только на Intel.

```bash
pnpm turbo run build --filter=@flow/desktop... --filter=@flow/n8n-nodes-flow
pnpm --filter @flow/engine run pack:n8n --out "$PWD/.flow-dev/n8n"
FLOW_N8N_ARCHIVES="$PWD/.flow-dev/n8n" pnpm --filter @flow/desktop run package
```

**С сервера компонентов.** До подписи нужны HTTPS-каталог `FLOW_COMPONENTS_BASE_URL` и JSON-объект `FLOW_N8N_DIGESTS`, где ключи соответствуют платформам (`darwin-arm64`, `darwin-x64`, `win32-x64`, `linux-x64`), а значения — проверенные независимо SHA-256 архивов. Обе настройки участвуют в проверке подготовленной сборки. Локальный кеш содержит архив, который проверяется перед распаковкой и при чтении. Временная распаковка очищается при выходе. Для сборок без обоих источников раздел «Процессы» сообщает о недоступном компоненте.
