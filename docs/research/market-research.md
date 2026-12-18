# AI-фабрики для разработки: обзор рынка и конкурентный анализ

Dec 17, 2026 · @Viktor

## Краткий вывод

Готовой фабрики в задуманном виде на рынке нет: ни один из \~25 разобранных продуктов не сочетает локальный десктоп, доску, редактируемые пайплайны, триггеры от Sentry/Jira и работу на внутренних LLM. Рынок расколот на три лагеря, и каждый закрывает свою часть задачи.

- **Десктопные доски для кодинг-агентов** (Auto-Claude, Emdash, Vibe Kanban, Cline Kanban, Agor): интерфейс ближе всего к задуманному, но задачи запускаются вручную.
- **Автономные движки и конструкторы пайплайнов** (OpenHands, Archon, n8n, Paperclip, Composio Agent Orchestrator): триггеры, пайплайны и self-hosting есть, доски для кодинга нет.
- **Платные облачные фабрики** (Factory, Tembo, Devin, Grok Build, JetBrains Air Teams, Warp Oz, Claude Code routines): полный цикл «событие → агент → PR», включая автоисправление ошибок Sentry, но только в облаке вендора и на его моделях.

Для закрытого контура сильнее всего связка из OSS: UI от Emdash или Vibe Kanban, модель пайплайнов как в Archon, событийный слой на n8n или OpenHands. Если репозитории в GitLab Self-Managed, есть готовая платная альтернатива — GitLab Duo Agent Platform с self-hosted моделями.

За 2026 год рынок сильно сдвинулся: компания за Vibe Kanban закрылась, Auto-Claude стал коммерческим Aperant, Cursor теперь Grok Build. Ставить на один продукт рискованно — важнее, чтобы пайплайны жили в файлах репозитория, а агент был заменяемым.

## Целевая система и критерии сравнения

Задуманная фабрика — локальное десктоп-приложение (Electron + Next или аналог), где к репозиториям и MCP-коннекторам (Sentry, Jira, Confluence, Mattermost, инфраструктура) привязаны редактируемые пайплайны из субагентов. Пайплайн запускается вручную, по событию из коннектора или по расписанию и выдаёт готовое решение на ревью.

Каждое решение ниже оценено по девяти критериям:

1. **Формат**: десктоп (Electron/Tauri), веб-сервер, CLI или облако.
2. **Доска задач**: kanban или аналог, где видно движение задач по этапам.
3. **Редактируемые пайплайны**: визуальный конструктор, YAML/Markdown-описание или только промпты.
4. **Субагенты с взаимной проверкой**: цепочки вида «планировщик → исполнитель → ревьюер → QA».
5. **Триггеры**: ручной запуск, события (Sentry, Jira, GitHub, чат), расписание.
6. **MCP и коннекторы**: подключение произвольных MCP-серверов и готовые интеграции.
7. **Свои модели**: можно ли подставить внутреннюю LLM через OpenAI-совместимый endpoint. Для корпоративного контура это критично.
8. **Self-hosted и лицензия**: можно ли развернуть внутри периметра, и на каких условиях.
9. **Изоляция и контроль**: git worktree или контейнеры, ревью человеком до merge.

## Карта позиционирования

*Diagram: Self-hosted доски не умеют триггеры, а фабрики с триггерами живут без доски (карта позиционирования · 4 квадранта, 23 решения)*

Целевая клетка — self-hosted, запуск по событиям и доска в десктопе — пуста: такую фабрику собирают из движка (OpenHands, Archon, n8n) и UI доски (Emdash, Vibe Kanban).

## Open-source: десктопные оркестраторы с доской

Этот класс ближе всего к задуманному интерфейсу, но почти все его представители запускают задачи только вручную. Исключение — Agor: перенос карточки в «зону» доски запускает шаблонный промпт, есть встроенный планировщик.

Все проекты здесь — оболочки над CLI-агентами (Claude Code, Codex, Gemini CLI, OpenCode и др.): каждая задача получает свой git worktree, ветку и терминал. Внутреннюю LLM можно подключить только косвенно, через CLI-агента с поддержкой OpenAI-совместимого endpoint.

| Проект | Формат | Лицензия | Что умеет | Ограничения и риски |
| --- | --- | --- | --- | --- |
| [Auto-Claude (теперь Aperant)](https://github.com/AndyMik90/Auto-Claude) | Electron + Python-бэкенд | AGPL-3.0 | Kanban (Planning → Progress → Review → Done); конвейер «планировщик → кодер → QA-ревьюер → QA-фиксер»; до 12 агентов параллельно | В марте 2026 [переименован в Aperant и уходит в коммерцию](https://rywalker.com/research/auto-claude); публичный репозиторий почти не обновляется с 23.03.2026 |
| [Automaker](https://github.com/AutoMaker-Org/automaker) | Electron или веб (React, Vite, Express) | уточнить | Фичи — карточки на kanban; агенты на Claude Agent SDK планируют, пишут код и тесты; worktree на задачу; агент правок по комментариям в PR | Привязан к Claude Code CLI и Claude Agent SDK |
| [Emdash](https://www.ycombinator.com/companies/emdash) | Electron-десктоп (macOS, Windows, Linux) | MIT | 20+ CLI-агентов; тикеты из Linear, GitHub, Jira, GitLab и др. передаются агенту; diff, PR, CI-чеки и merge в одном окне; работа на удалённых машинах по SSH | Нет конструктора пайплайнов и автотриггеров: тикет агенту отдаёт человек |
| [Vibe Kanban](https://github.com/BloopAI/vibe-kanban) | Локальный веб (`npx vibe-kanban`) | Apache-2.0 | Kanban-задачи; workspace на задачу (ветка, терминал, dev-сервер); 10+ агентов; запуск параллельно или последовательно; ревью diff с комментариями агенту | Компания bloop [закрылась 10.04.2026](https://vibekanban.com/blog/shutdown), проект поддерживает сообщество |
| [Cline Kanban](https://github.com/cline/kanban) | Локальный веб из CLI (`npx kanban`) | Apache-2.0 | Карточка = worktree + терминал; зависимости между карточками; агент через MCP сам создаёт и запускает задачи на доске | Research preview с марта 2026 |
| [Superset](https://github.com/superset-sh/superset) | Десктоп (Electron) | ELv2 по текущей документации | 10+ агентов в worktree; скрипты setup/teardown окружения; встроенные терминал и diff | Терминал-оркестратор: нет доски и пайплайнов |
| [Agor](https://github.com/preset-io/agor) | Self-hosted веб + локальный демон | BSL 1.1, переход на Apache-2.0 в 2029 | Пространственная доска с карточками-ветками и зонами; зона запускает шаблонный промпт; планировщик по расписанию; агенты координируются через встроенный MCP; совместная работа | BSL запрещает продавать Agor как сервис третьим лицам |

## Open-source: автономные фабрики, реагирующие на события

Здесь сильнее всего «движок» фабрики: пайплайны, триггеры и автономная работа. Интерфейс доски при этом слабее или отсутствует. Самые близкие по духу к задаче — Archon (пайплайны как YAML-граф) и OpenHands (триггеры от Jira, Slack, расписания плюс MCP и self-hosting).

| Проект | Лицензия | Суть | Триггеры | Как задаётся пайплайн |
| --- | --- | --- | --- | --- |
| [Archon](https://github.com/coleam00/archon) | MIT | «Конструктор фабрик»: шаги планирования, реализации, проверки, ревью и создания PR описываются как граф (DAG); каждый запуск в своём worktree; есть шаги-циклы и одобрение человеком | CLI, веб-интерфейс, Slack, Telegram, GitHub, Discord | YAML-файлы в `.archon/workflows/`, команды — Markdown в `.archon/commands/`; работает поверх Claude Agent SDK, Codex SDK и провайдера Pi (\~20 LLM-бэкендов) |
| [OpenHands](https://www.openhands.dev/) | MIT (ядро) | Платформа агентной разработки: локально, self-hosted или облако; Enterprise-версия подключает Jira Data Center, Bitbucket DC, Azure DevOps | GitHub, Slack, Jira, Linear, CI, расписание, произвольные webhooks | «Автоматизации» из шаблонов или своих промптов; внутренние системы подключаются через MCP |
| [Composio Agent Orchestrator](https://github.com/ComposioHQ/agent-orchestrator) | MIT | Флот параллельных агентов (до \~30), каждый в своём worktree и со своим PR; общий дашборд | Падение CI, комментарии ревью и merge-конфликты автоматически возвращаются агенту-автору; человека зовут только для решения | Плагинная архитектура из 8 заменяемых слотов |
| [Paperclip](https://github.com/paperclipai/paperclip) | MIT | Агенты как «компания»: оргструктура, тикеты, бюджеты, аудит; любой агент (Claude Code, Codex, Cursor, OpenClaw) | «Heartbeats» — агенты просыпаются по расписанию и проверяют работу | Тикеты и делегирование по оргструктуре; MCP-подключения с режимами «разрешено / спросить / выключено» |
| [GitHub Agentic Workflows](https://github.com/github/gh-aw) | MIT | Агентные сценарии, исполняемые в GitHub Actions; по умолчанию только чтение, запись — через заранее разрешённые «safe outputs» | Любые триггеры GitHub Actions: issue, PR, расписание и т. д. | Markdown с YAML-шапкой, компилируется в `.lock.yml`; движки Copilot, Claude Code, Codex, Gemini |
| [Gas Town](https://github.com/gastownhall/gastown) | open source | Экспериментальный оркестратор Стива Йегге на 20–30 агентов в tmux с ролями (Mayor, Refinery, Witness и др.); состояние работы хранится в git | Задачи раздаёт агент-координатор | Роли и правила зашиты в систему; автор прямо предупреждает, что инструмент для подготовленных |

GitHub Agentic Workflows работает только в GitHub Actions. Если репозитории живут в GitLab, аналог — Custom Flows в GitLab Duo Agent Platform (см. платные продукты).

## Open-source: конструкторы пайплайнов и воркфлоу

n8n и Dify закрывают связку «триггер + визуальный редактор пайплайна + MCP» и разворачиваются внутри периметра. Но сами они код не пишут: репозиторий, worktree и PR им чужды, поэтому кодинг-агента приходится вызывать как шаг (через CLI, HTTP или MCP).

| Платформа | Лицензия | Триггеры | MCP | Роль в фабрике |
| --- | --- | --- | --- | --- |
| [n8n](https://docs.n8n.io/integrations/builtin/cluster-nodes/sub-nodes/n8n-nodes-langchain.toolmcp/) | Sustainable Use License (fair-code), self-host бесплатно | Webhook, расписание, сотни готовых интеграций, включая Jira, Sentry и Mattermost | В обе стороны: MCP Client Tool подключает внешние серверы к AI-агенту, MCP Server Trigger публикует воркфлоу как MCP-сервер | «Нервная система»: ловит события, фильтрует, вызывает агента, пишет итог в чат или тикет |
| [Dify](https://docs.dify.ai/en/guides/workflow/node/trigger) | Dify Open Source License (Apache-2.0 с доп. условиями) | С версии 1.10: расписание, webhook, триггеры-плагины (GitHub, Slack и др.) | Поддерживает MCP; воркфлоу можно открыть как MCP-инструмент | Визуальный редактор LLM-пайплайнов и RAG, например по Confluence |
| Langflow, Flowise | MIT / Apache-2.0 | В основном API и webhook | Поддерживают MCP | Визуальные графы агентов; подходят для прототипов шагов пайплайна |

Практический вывод: такой конструктор хорош как слой маршрутизации событий, а исполнять задачу над кодом должен отдельный агент.

## Платные продукты

Коммерческий рынок в 2026 году сошёлся на одной модели: «автоматизация» = триггер + инструкция + набор коннекторов, исполняется облачным агентом и заканчивается PR на ревью. Почти всё работает только в облаке вендора; исключение для закрытого контура — GitLab Duo Agent Platform с self-hosted моделями.

### Облачные фабрики фоновых агентов

| Продукт | Триггеры | Сценарий и интеграции | Особенности |
| --- | --- | --- | --- |
| [Factory (Droids)](https://docs.factory.ai/web/automations.md) | События, расписание, назначение тикета | Automation = триггер + инструкция для Droid; GitHub, GitLab, Jira, Linear, Slack, Sentry, PagerDuty | CLI, веб, десктоп, Slack, Jira; модели разных вендоров; 6 тарифов от Pro до Enterprise |
| [Tembo](https://docs.tembo.io/features/agents) | GitHub, Linear, Sentry, Slack, расписание | Готовый шаблон «Auto Fix Sentry Errors»; автоматизации можно хранить как JSON в `.tembo/automations/` в репозитории | Любой агент (Claude Code, Codex, Cursor и др.) в изолированной песочнице |
| [Devin](https://docs.devin.ai/release-notes/2026) | Slack, Teams, Jira, Linear, GitHub, алерты, упавший CI | Шаблоны автоматизаций (ревью PR, «метка в Jira → PR»); плейбуки переезжают в Skills; MCP-клиент и MCP-сервер | Pro $20/мес; Teams $80/мес + $40 за разработчика |
| [Grok Build (бывший Cursor)](https://cursor.com/docs/cloud-agent/automations) | Расписание (cron), GitHub, GitLab, Slack, Linear, Sentry, PagerDuty, webhook | Automations с шаблонами в маркетплейсе, включая расследование ошибок Sentry; MCP | SpaceX купила Cursor в августе 2026, 30.11.2026 продукт [переименован в Grok Build](https://testingcatalog.com/cursor-becomes-grok-build-with-a-rewritten-agents-window); оплата по использованию облачных агентов |
| [JetBrains Air Teams](https://www.jetbrains.com/help/air/automations.html) | GitHub (включая Enterprise Server), GitLab (включая Self-Managed), Jira, расписание, webhook | Цепочки автоматизаций; шаг можно назначить человеку; MCP-серверы (Jira, Sentry, Figma) | Агент работает в Docker-контейнере в облаке JetBrains |
| [Warp Oz](https://docs.warp.dev/platform/triggers/) | Расписание, Slack, Linear, Jira, GitHub, GitHub Actions, API | Оркестрация «родитель → дочерние агенты»; на выбор Warp Agent, Claude Code или Codex | Self-hosted агенты — только в командной подписке |
| [Claude Code routines](https://code.claude.com/docs/en/routines) | Расписание, API, события GitHub | Промпт + репозитории + коннекторы; одна сессия на PR, которая доотвечает на комментарии и падения CI | Облако Anthropic; планы Pro, Max, Team, Enterprise; research preview |

### Десктоп-приложения

| Продукт | Что даёт | Ограничения |
| --- | --- | --- |
| [OpenAI Codex app](https://developers.openai.com/codex/app) | Параллельные задачи в worktree, ревью diff, Skills, автоматизации по расписанию; входит в подписки ChatGPT Plus, Pro, Business, Enterprise | macOS и Windows; локальные автоматизации работают, только пока приложение запущено |
| [Zenflow (Zencoder)](https://zencoder.ai/lp/zenflow) | Бесплатно; спецификация-ориентированные воркфлоу в `.md`, kanban, перекрёстная проверка одной модели другой, запуск до 4 моделей на одну задачу | Триггеров от внешних систем нет; агенты — Claude Code, Codex, Gemini, Zencoder или своя модель |

### Агенты внутри систем, которые уже есть

| Продукт | Что даёт | Ограничения |
| --- | --- | --- |
| [GitLab Duo Agent Platform](https://about.gitlab.com/blog/multi-step-software-delivery-with-agentic-flows/) | Custom Flows (GA с июля 2026) запускаются по событиям GitLab: упоминание, назначение, пайплайн, жизненный цикл MR, смена статуса задачи; выполняются в CI/CD | Premium/Ultimate; [self-hosted модели](https://about.gitlab.com/blog/more-ai-models-for-duo-agent-platform-self-hosted/) (Devstral 2, GLM-5.1, Kimi-K2.6, MiniMax-M2.7) и BYOM через AI Gateway, в том числе без интернета |
| [GitHub Copilot + Agent HQ](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/integrate-cloud-agent-with-jira) | Назначение issue агенту Copilot, Claude или Codex; задачу можно назначить прямо из Jira | Нужен Jira Cloud с Rovo; расходует минуты Actions и premium requests |
| [Atlassian Agents in Jira](https://community.atlassian.com/forums/Jira-articles/Introducing-Agents-in-Jira/ba-p/3194583) | Тикет назначается Rovo или стороннему агенту как сотруднику; Jira Automation может запускать агента по событию или расписанию | Jira Cloud |
| [Sentry Seer](https://docs.sentry.io/product/ai-in-sentry/seer/autofix) | Autofix сам находит корневую причину и открывает PR для ошибок, которые считает исправимыми; может передать задачу Cursor или Claude | С 08.12.2026 оплата кредитами по использованию; с 12.01.2027 новый Autofix-флоу и изменения API |

OpenHands также продаётся как облако и Enterprise с поддержкой Jira Data Center и Bitbucket Data Center, а Auto-Claude после ребрендинга в Aperant анонсировал платные тарифы.

## Сводная таблица сравнения

Ни одно решение не закрывает все девять критериев сразу. Ближе всего по набору функций OpenHands и n8n, но у них нет доски задач для кодинга; у десктопных досок, наоборот, нет триггеров.

| Решение | Тип | Формат | Доска | Редактируемые пайплайны | Триггеры от событий | Расписание | MCP | Свои LLM и self-host |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| OpenHands | OSS (MIT) + Enterprise | Веб, self-hosted | нет | частично: автоматизации-промпты | да: GitHub, Jira, Slack, Linear, webhook | да | да | да |
| Archon | OSS (MIT) | CLI + веб | нет | да: YAML-граф | частично: GitHub, Slack, чаты | не заявлено | через SDK агента | да, через провайдер Pi |
| n8n | fair-code | Веб, self-hosted | нет | да: визуальный граф | да: Jira, Sentry, webhook | да | да, в обе стороны | да |
| Paperclip | OSS (MIT) | Веб, self-hosted | тикеты | частично: оргструктура, routines | нет | да | да | через CLI-агента |
| Composio Agent Orchestrator | OSS (MIT) | CLI + дашборд | дашборд | плагины | да: CI, ревью, конфликты | нет | не заявлено | через CLI-агента |
| Agor | BSL 1.1 | Веб, self-hosted | да: холст с зонами | частично: шаблон промпта на зоне | нет | да | да | через CLI-агента |
| Vibe Kanban | OSS (Apache-2.0) | Локальный веб | да | частично: последовательный запуск | нет | нет | да | через CLI-агента |
| Emdash | OSS (MIT) | Electron | список задач | нет | вручную: тикеты Jira, Linear, GitHub | нет | через CLI-агента | через CLI-агента |
| Auto-Claude / Aperant | AGPL → коммерция | Electron | да | нет: фиксированный конвейер | нет | нет | через Claude Code | ограничено |
| Zenflow | бесплатно, закрытый | Десктоп | да | да: `.md`-воркфлоу | нет | нет | не заявлено | частично: своя модель |
| OpenAI Codex app | в подписке ChatGPT | Десктоп | нет | частично: Skills | нет | да | да | нет |
| Factory | платный | CLI, веб, десктоп | нет | частично: automations | да: Sentry, Jira, PagerDuty | да | да | нет |
| Tembo | платный | Облако | нет | частично: JSON в репозитории | да: Sentry, GitHub, Linear | да | да | нет |
| Grok Build (Cursor) | платный | IDE + облако | нет | частично: automations | да: Sentry, PagerDuty, GitHub, Linear | да | да | нет |
| JetBrains Air Teams | платный | Облако | нет | да: цепочки с шагами людей | да: Jira, GitHub, GitLab | да | да | нет |
| GitLab Duo Agent Platform | платный | Внутри GitLab | нет | да: Custom Flows | да: события GitLab | не заявлено | да | да: self-managed и свои модели |

«Через CLI-агента» означает: модель задаёт подключённый агент (Claude Code, Codex, OpenCode и др.), а не сама оболочка.

## Типовые возможности AI-фабрик

Рынок предлагает десять повторяющихся возможностей. Ни одна из них не уникальна, отличается лишь набор и место исполнения (локально или в облаке).

1. **Изоляция задачи**: свой git worktree, ветка и терминал (почти все OSS-оболочки) или контейнер и облачная песочница (Tembo, Air Teams, Devin).
2. **Выбор агента на задачу**: оболочка над Claude Code, Codex, Gemini CLI, OpenCode, Qwen Code и др.; Emdash поддерживает 20+ CLI-агентов.
3. **Визуализация работы**: kanban (Vibe Kanban, Auto-Claude, Cline Kanban, Zenflow), пространственный холст (Agor), дашборд флота агентов (Composio AO).
4. **Пайплайн как код**: YAML-граф (Archon), Markdown с YAML-шапкой (GitHub Agentic Workflows, Zenflow), JSON в репозитории (Tembo), визуальный граф (n8n, Dify).
5. **Триггеры**: события трекеров (Jira, Linear, GitHub Issues), мониторинга (Sentry, PagerDuty, Datadog), чатов (Slack, Teams), CI, cron, webhook и API.
6. **Петля обратной связи**: упавший CI, комментарии ревью и merge-конфликты автоматически возвращаются агенту-автору (Composio AO, Claude Code routines, шаблоны Grok Build).
7. **Взаимная проверка**: отдельный QA-агент (Auto-Claude), перекрёстная проверка одной модели другой (Zenflow), цикл «реализуй, пока тесты не пройдут» с одобрением человеком (Archon).
8. **Переиспользуемые знания**: Skills, плейбуки и правила в репозитории (Codex Skills, Devin Skills, rule files в Tembo), контекст через MCP-коннекторы.
9. **Контроль и безопасность**: запись только через разрешённые действия (safe outputs в gh-aw), режимы «разрешено / спросить / выключено» для инструментов и бюджеты (Paperclip), шаг для человека в цепочке (Air Teams), аудит запусков.
10. **Удалённое исполнение**: агенты на удалённых машинах по SSH (Emdash), облачные VM, self-hosted раннеры (GitLab, Warp).

## Корпоративный контур и пробелы рынка

Для работы на внутренних LLM внутри периметра остаются только self-hosted решения. Облачные фабрики (Factory, Tembo, Devin, Grok Build, Air Teams, Warp, Claude Code routines) исполняют код и модели у вендора, их можно брать как образец функциональности, но не как платформу.

### Короткий список для закрытого контура

| Решение | Что взять | При каком условии |
| --- | --- | --- |
| OpenHands | Исполнитель задач с автоматизациями от Jira, webhook и расписания, MCP для внутренних систем | Внутренняя LLM даёт OpenAI-совместимый API |
| Archon | Движок редактируемых пайплайнов (YAML-граф, шаги-циклы, одобрение человеком) | Внутренняя LLM подключается через провайдер Pi |
| n8n | Шина событий: Sentry, Jira, Mattermost, расписание → запуск агента → отчёт в чат | Лицензия fair-code допускает внутреннее использование |
| Emdash, Vibe Kanban | Код для форка: Electron-оболочка, доска, worktree на задачу, подключение CLI-агентов | MIT и Apache-2.0 удобны для внутреннего форка |
| GitLab Duo Agent Platform | Готовые событийные флоу на self-hosted моделях | Репозитории в GitLab Self-Managed и есть лицензия Premium/Ultimate |

AGPL (Auto-Claude) и BSL (Agor) неудобны для форка во внутренний продукт: их лучше изучать как референс UX. Codex app можно использовать через подписку ChatGPT, но работа с корпоративным кодом там зависит от политики безопасности.

### Чего нет на рынке

- **Всего в одном приложении.** Нет продукта, где сразу есть локальный десктоп, доска, редактируемый граф пайплайна, триггеры от Sentry/Jira и свои LLM. Десктопные доски не умеют триггеры, а фабрики с триггерами живут в облаке.
- **Визуальный редактор кодинг-пайплайна.** Пайплайны для кода задаются текстом (YAML, Markdown); визуальные графы n8n и Dify не знают про репозитории, worktree и PR.
- **Mattermost.** Кодинг-оркестраторы из обзора интегрируются в основном со Slack, Teams и Linear; Mattermost придётся подключать через MCP, webhook или n8n.
- **Независимость от облачных моделей.** Большинство OSS-оболочек рассчитаны на Claude Code и Codex. Внутренняя LLM попадает в них только через агентов с OpenAI-совместимым endpoint, и качество автономной работы тогда целиком зависит от этой модели.

Эти четыре пробела и есть ниша для собственной фабрики: практичный путь — собрать её из форка Emdash или Vibe Kanban (UI), модели пайплайнов по образцу Archon и событийного слоя на n8n или OpenHands.

## Источники

Данные собраны из открытых источников по состоянию на 17.12.2026; лицензии и тарифы стоит перепроверить перед выбором.

- [Auto-Claude: ребрендинг в Aperant](https://rywalker.com/research/auto-claude)
- [Vibe Kanban: закрытие bloop](https://vibekanban.com/blog/shutdown)
- [Emdash, YC](https://www.ycombinator.com/companies/emdash)
- [Cline Kanban, документация](https://docs.cline.bot/kanban/overview)
- [Superset, README](https://raw.githubusercontent.com/superset-sh/superset/main/README.md)
- [Agor, карточка с лицензией](https://www.everydev.ai/tools/agor)
- [Archon, GitHub](https://github.com/coleam00/archon)
- [OpenHands: событийные автоматизации](https://docs.openhands.dev/openhands/usage/automations/event-automations)
- [Composio Agent Orchestrator, документация](https://mintlify.com/ComposioHQ/agent-orchestrator/introduction)
- [Paperclip, README](https://raw.githubusercontent.com/paperclipai/paperclip/HEAD/README.md)
- [GitHub Agentic Workflows: о проекте](https://github.github.com/gh-aw/about/)
- [Gas Town, The New Stack](https://thenewstack.io/steve-yegges-ai-agent-orchestration-project-gas-town-comes-to-the-cloud-and-brings-the-wasteland-with-it/)
- [n8n: MCP Client Tool](https://docs.n8n.io/integrations/builtin/cluster-nodes/sub-nodes/n8n-nodes-langchain.toolmcp/)
- [Dify: триггеры](https://docs.dify.ai/en/guides/workflow/node/trigger)
- [Factory: Automations](https://docs.factory.ai/web/automations.md)
- [Tembo: Automations](https://docs.tembo.io/features/agents)
- [Devin: релизы 2026](https://docs.devin.ai/release-notes/2026) и [цены](https://automationatlas.io/answers/devin-review-2026/)
- [Grok Build (Cursor): Automations](https://cursor.com/docs/cloud-agent/automations) и [переименование](https://testingcatalog.com/cursor-becomes-grok-build-with-a-rewritten-agents-window)
- [JetBrains Air Teams: Automations](https://www.jetbrains.com/help/air/automations.html)
- [Warp Oz: триггеры](https://docs.warp.dev/platform/triggers/)
- [Claude Code routines](https://code.claude.com/docs/en/routines)
- [OpenAI Codex app](https://developers.openai.com/codex/app)
- [Zenflow](https://zencoder.ai/lp/zenflow)
- [GitLab Duo: Custom Flows GA](https://about.gitlab.com/blog/multi-step-software-delivery-with-agentic-flows/) и [self-hosted модели](https://about.gitlab.com/blog/more-ai-models-for-duo-agent-platform-self-hosted/)
- [GitHub Copilot для Jira](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/cloud-agent/integrate-cloud-agent-with-jira)
- [Agents in Jira](https://community.atlassian.com/forums/Jira-articles/Introducing-Agents-in-Jira/ba-p/3194583)
- [Sentry Seer Autofix](https://docs.sentry.io/product/ai-in-sentry/seer/autofix)
