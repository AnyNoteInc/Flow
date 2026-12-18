import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launch } from './support/launch.mjs';
import { until } from './support/workflow.mjs';

test('exports only a stable root snapshot from the active training account', { timeout: 45_000 }, async () => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'flow-export-'));
  let desktop;
  try {
    desktop = await launch(home);
    const page = await desktop.firstWindow();
    page.setDefaultTimeout(12_000);
    const file = join(home, 'flow.export.toml');
    const generation = await until(page, async () => (await window.flow.chat.state('main')).generation);
    await page.evaluate(generation => window.flow.memory.suggest({ generation, origin: { kind: 'manual', scope: { kind: 'user' } },
      text: 'Текст кандидата не переносится.' }), generation);
    await page.getByRole('link', { name: 'Настройки', exact: true }).click();
    await page.getByRole('button', { name: 'Данные и журналы' }).click();
    await page.getByRole('button', { name: 'Экспорт всех настроек' }).click();
    await page.getByText('Сохранено в папке «Потока» · flow.export.toml').waitFor();
    const first = await readFile(file, 'utf8');
    assert.doesNotMatch(first, /Текст кандидата|workspace|approval|digest|threadId/);
    assert.match(first, /\[repos\.billing-api\]/);
    await assert.rejects(page.evaluate(() => window.flow.settings.export('somewhere')));
    assert.equal(await page.evaluate(() => window.flow.settings.export()), 'flow.export.toml');
    assert.equal(await readFile(file, 'utf8'), first);
  } finally {
    await desktop?.close();
    await rm(home, { recursive: true, force: true });
  }
});
