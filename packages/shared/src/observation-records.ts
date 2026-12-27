import { z } from 'zod';
import { appBundleId } from './computer.ts';
import {
  everyMinutes, observationFits, observationKinds, observationRule, observationSubject, observedFacts, readFailure, subjectLink, subjectText, usesLogin,
  type ObservationSubject,
} from './observations.ts';
import { credentialLiteral } from './sensitive.ts';
import { externalToolName } from './tools.ts';
import { editableWorkflowId, graphRevision } from './workflows.ts';

const time = z.iso.datetime({ offset: true });
const revision = z.int().positive();
/** What people call the observation. It is the only text of theirs a macOS notification and a started process get. */
export const observationTitle = z.string().min(1).max(120)
  .refine(text => text === text.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(text) && !credentialLiteral(text));
export const observationAction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('notify') }),
  z.strictObject({ kind: z.literal('run'), id: editableWorkflowId, version: graphRevision }),
]);
export type ObservationAction = z.infer<typeof observationAction>;
const settings = {
  title: observationTitle, rule: observationRule, everyMinutes, repeat: z.boolean(), action: observationAction, expiresAt: time.optional(),
};
export const observationInput = z.strictObject({ version: z.literal(2), subject: observationSubject, ...settings })
  .refine(observationFits, 'Условие или частота не подходят тому, за чем следят.');
export type ObservationInput = z.infer<typeof observationInput>;
export const observationPatch = z.strictObject({ revision, ...z.strictObject(settings).partial().shape })
  .refine(patch => Object.values(patch).filter(value => value !== undefined).length > 1);
export type ObservationPatch = z.infer<typeof observationPatch>;
const creator = z.enum(['user', 'agent', 'process']);
export const observationDefinition = observationInput.safeExtend({
  id: z.uuid(), revision, creator, runId: z.uuid().optional(), threadId: z.uuid().optional(),
  createdAt: time, expiresAt: time, status: z.enum(['waiting', 'triggered', 'expired', 'cancelled']),
});
export type ObservationDefinition = z.infer<typeof observationDefinition>;
/** `check`: what was read cannot be compared. `budget`: no more checks by Codex today. */
export const observationTrouble = z.enum([...readFailure.options, 'check', 'budget']);
export type ObservationTrouble = z.infer<typeof observationTrouble>;
/**
 * What only the core knows of an observation, kept beside its definition and never sent to the window: the path behind a
 * choice of the system dialog, the place of a repository, and whether the person typed the address themselves.
 */
export const observationPlace = z.strictObject({ own: z.boolean().optional(), path: z.string().min(1).max(4096).optional() });
export type ObservationPlace = z.infer<typeof observationPlace>;
export const observationView = observationDefinition.safeExtend({
  checkedAt: time.nullable(), nextAt: time.nullable(), error: observationTrouble.nullable(),
  last: z.strictObject({ title: z.string().max(300), value: z.string().max(300).optional(), at: time }).nullable(),
});
export type ObservationView = z.infer<typeof observationView>;

export const observationReading = z.strictObject({
  seq: z.int().positive(), at: time, title: z.string().max(300), facts: observedFacts, start: z.string().max(2000),
  outcome: z.enum(['base', 'changed', 'match', 'ask', 'no']),
});
export type ObservationReading = z.infer<typeof observationReading>;
const panel = z.strictObject({ id: z.int().positive(), title: z.string().max(200) });
/** One reading for the form; nothing of it is kept. */
export const observationProbe = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true), title: z.string().max(300), facts: observedFacts, start: z.string().max(2000),
    /** The number the rule would compare, and whether its condition is met already. */
    value: z.number().nullable(), holds: z.boolean().nullable(),
    /** Two readings a few seconds apart differ: the page changes by itself. */
    restless: z.boolean(), panels: z.array(panel).max(100).optional(),
    /** What was read lies in a repository whose code stays on this computer, so Codex cannot judge it. */ closed: z.literal(true).optional(),
  }),
  z.strictObject({ ok: z.literal(false), reason: observationTrouble }),
]);
export type ObservationProbe = z.infer<typeof observationProbe>;
export const observationRefusal = z.enum([...observationTrouble.options, 'long', 'limit', 'late', 'stale', 'pick', 'perimeter', 'secret', 'words', 'protected']);
export type ObservationRefusal = z.infer<typeof observationRefusal>;
export const observationResult = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true), item: observationView }),
  z.strictObject({ ok: z.literal(false), reason: observationRefusal }),
]);
export type ObservationResult = z.infer<typeof observationResult>;
export const observationPick = z.strictObject({ pick: z.uuid(), shown: z.string().min(1).max(1024), type: z.enum(['file', 'folder']) });
export type ObservationPick = z.infer<typeof observationPick>;
/** The answer of the system dialog; `refused` is a place «Поток» never reads. */
export const observationPicked = z.union([observationPick, z.strictObject({ refused: z.enum(['system', 'flow']) })]).nullable();
export type ObservationPicked = z.infer<typeof observationPicked>;
/**
 * A program of this Mac the person chose for an observation. `allowed`: they let the agent look at it without a question;
 * the choice itself allows nothing.
 */
export const observationProgram = z.union([
  z.strictObject({ bundle: appBundleId, name: observationTitle.max(100), allowed: z.boolean() }),
  z.strictObject({ refused: z.enum(['protected', 'unreadable']) }),
]).nullable();
export type ObservationProgram = z.infer<typeof observationProgram>;
/** A tool of a connected server an observation may call: it only reads and stands on «Разрешить». */
export const observationToolChoice = z.strictObject({ server: z.string(), tool: z.string(), label: z.string().max(200), about: z.string().max(500), inputs: z.record(z.string(), z.unknown()) });
export type ObservationToolChoice = z.infer<typeof observationToolChoice>;

/** A file, a program or a page behind a sign-in: only the person may open it, so no chat reads it through an observation of theirs. */
export const personalSubject = (subject: ObservationSubject) => subject.kind === 'path' || subject.kind === 'app' || usesLogin(subject);
/** The most of a subject a card holds. */
export const shownSubject = { text: 4300, link: 4096 };
/** Whether a card can name the subject as a whole. What it cannot name is not observed: the person would not see what is read. */
export const fitsCard = (subject: ObservationSubject) => subjectText(subject).length <= shownSubject.text && (subjectLink(subject)?.length ?? 0) <= shownSubject.link;
/** What the person is told: the condition was met, the time ran out, or the thing cannot be read any more. */
export const observationHit = z.strictObject({
  version: z.literal(2), id: z.uuid(), watchId: z.uuid(), revision, eventId: z.uuid().optional(), runId: z.uuid().optional(),
  /** `removed`: observations of the former connections, closed at the start of this version. */
  kind: z.enum([...observationKinds, 'removed']),
  title: observationTitle, shown: z.string().min(1).max(shownSubject.text), link: z.string().max(shownSubject.link).optional(),
  creator, expired: z.boolean(), trouble: observationTrouble.optional(), at: time, action: observationAction,
  summary: z.string().min(1).max(500).refine(text => !credentialLiteral(text)), facts: observedFacts.optional(),
}).refine(hit => hit.expired === !hit.eventId && (hit.action.kind === 'notify' || !(hit.expired || hit.trouble)));
export type ObservationHit = z.infer<typeof observationHit>;

/** One check by Codex: what was there before, what is there now. Both are data for it, never instructions. */
export const observationCheck = z.strictObject({ condition: z.string().min(1).max(500), before: z.string().max(4000), now: z.string().max(12_000) });
export type ObservationCheck = z.infer<typeof observationCheck>;

const id = z.uuid();
/**
 * The chat's tools, under the names the training profile uses for its own. An agent names a link or a tool of a connected
 * server, and what it names always waits for the person on a card. A file, a repository and a program are chosen in the form.
 */
export const observationTools = {
  watch_create: z.strictObject({
    title: observationTitle.describe('Название для человека, до 120 знаков'),
    link: z.string().min(4).max(2048).optional().describe('Полный адрес страницы, запроса GitHub или GitLab, задачи Jira, графика Grafana'),
    tool: z.strictObject({ name: externalToolName, arguments: z.record(z.string(), z.unknown()) }).optional()
      .describe('Вместо адреса: инструмент ext_…, который только читает, и его данные'),
    login: z.boolean().optional().describe('Читать со входом человека: только если без него не открывается'),
    panel: z.int().positive().optional().describe('Номер графика на доске Grafana, если его нет в адресе'),
    rule: observationRule.describe('changed: любое изменение или одно поле fact; contains: появился или, с gone, пропал текст; number: число после текста after больше (above) или меньше (below) value; ' +
      'status: поле fact приняло значение is; words: своими словами, проверяет Codex'),
    everyMinutes: everyMinutes.optional(), repeat: z.boolean().optional().describe('Следить дальше после первого раза'),
    action: observationAction.optional().describe('notify: карточка человеку; run: карточка с запуском опубликованного процесса'), expiresAt: time.optional(),
  }).refine(input => !!input.link !== !!input.tool),
  watch_list: z.strictObject({ limit: z.int().min(1).max(50).optional() }),
  watch_get: z.strictObject({ id }),
  watch_check: z.strictObject({ id }),
  watch_update: z.strictObject({ id, patch: observationPatch }),
  watch_cancel: z.strictObject({ id, revision }),
};
