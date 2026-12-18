import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { SettingsGroup, SettingsValues } from '@flow/shared';

export const settings = sqliteTable('settings', {
  name: text().primaryKey().$type<SettingsGroup>(),
  value: text({ mode: 'json' }).notNull().$type<SettingsValues>(),
  updatedAt: integer('updated_at').notNull(),
});

export const ui = sqliteTable('ui', {
  name: text().primaryKey(),
  value: text({ mode: 'json' }).notNull(),
});

export const auditLog = sqliteTable('audit_log', {
  id: integer().primaryKey({ autoIncrement: true }),
  ts: integer().notNull(),
  actor: text().notNull(),
  action: text().notNull(),
  target: text().notNull(),
  fields: text({ mode: 'json' }).notNull().$type<string[]>(),
});
