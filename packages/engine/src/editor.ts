import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { graphOperation, graphStep, workflowDocument, workflowKey, type WorkflowDocument } from '@flow/shared';
import type { Redactor } from '@flow/logging';
import type { N8nApi } from './api.js';
import { engineType as editorType } from './lab.js';

const localId = z.string().regex(/^[\w-]{1,128}$/);
const inactive = z.object({ id: localId, active: z.literal(false) });
const graphFields = workflowDocument.shape;
const node = z.strictObject({
  id: workflowKey, type: z.enum(['CUSTOM.flowStep','CUSTOM.flowWait','CUSTOM.flowBrowser']), typeVersion: z.literal(1),
  parameters: z.strictObject({ operation: graphStep.default('agent') }),
  name: graphFields.name, position: z.tuple([z.int(), z.int()]),
  disabled: z.literal(false).optional(),
  // n8n gives one to a node that can wait (S8-06). It stays in the copy: the graph is rebuilt from the other fields.
  webhookId: z.uuid().optional(),
});
const edit = z.object({
  id: localId.optional(), name: graphFields.name, nodes: z.array(node).min(1).max(24),
  connections: graphFields.connections, active: z.literal(false).optional(), isArchived: z.literal(false).optional(),
  pinData: z.strictObject({}).nullish(), staticData: z.null().optional(), activeVersionId: z.null().optional(),
});


export function editorGraph(graph: WorkflowDocument) {
  return { name: graph.name, settings: { executionOrder: 'v1' }, connections: graph.connections,
    nodes: graph.nodes.map(step => ({
      id: step.id, name: step.name, type: editorType(step), typeVersion: 1, position: step.position,
      parameters: { operation: graphOperation(step) },
    })) };
}

// Only accept layout, names, a subset of the original steps and a single path
// through them. Never import n8n expressions, credentials or execution settings.
export function importEditorCopy(original: WorkflowDocument, id: string, value: unknown) {
  const { id: identity, name, nodes, connections } = edit.parse(value);
  if (identity && id !== identity) throw new Error('Wrong workflow');
  const targets = new Set(Object.values(connections).map(edge => edge.main[0][0].node));
  let first = nodes.find(n => !targets.has(n.name));
  const ordered = [];
  while (first && ordered.length < nodes.length) {
    const current = first;
    const source = original.nodes.find(n => n.id === current.id);
    if (!source || current.type!==editorType(source) || current.parameters.operation !== graphOperation(source)) throw new Error('Unexpected step');
    // The native canvas snaps the entire document to a 16px grid on save.
    // Restore untouched coordinates so moving one step changes only that step.
    const snapped = source.position.every((axis, n) => Math.round(axis / 16) * 16 === current.position[n]);
    ordered.push({ ...source, name: current.name, position: snapped ? source.position : current.position });
    first = nodes.find(n => connections[current.name]?.main[0][0].node === n.name);
  }
  if (ordered.length !== nodes.length) throw new Error('Disconnected steps');
  return workflowDocument.parse({ ...original, name, nodes: ordered, connections });
}

const properties = z.object({ data: z.record(z.string(), z.unknown()) });
const version = z.string().regex(/^\d+\.\d+\.\d+$/);

const scopes = ['workflow:read', 'workflow:update', 'workflow:list', 'project:read'];
const project = z.object({ id: localId, type: z.literal('personal'), name: z.string() });
const workflow = inactive.extend({ isArchived: z.literal(false), activeVersionId: z.null(), versionId: localId,
  versionCounter: z.int(), checksum: z.string(), createdAt: z.string(), updatedAt: z.string(), homeProject: project });

export async function openEditorCopy(api: Pick<N8nApi, 'request' | 'editorInfo'>, original: WorkflowDocument, redactor: Redactor) {
  const { id } = inactive.parse(await api.request('POST', 'workflows', editorGraph(original)));
  const read = async (path: string) => properties.parse(await api.editorInfo('/rest/' + path)).data;
  const resource = 'workflows/' + id;
  const [config, initial] = await Promise.all([read('settings'), read(resource)]);
  // The editor has no browser login. Supply only a local display identity and
  // the UI capabilities of this projection; even nested settings can hold URLs.
  const user = {
    id: '00000000-0000-4000-8000-000000000001', kind: 'user', createdAt: '2020-01-01T00:00:00Z',
    email: 'editor@flow.invalid', firstName: 'Flow', lastName: 'Local', signInType: 'email', role: 'global:member',
    isOwner: false, disabled: false, isPending: false, settings: {}, globalScopes: scopes,
    personalizationAnswers: { submittedAt: new Date().toISOString() }, featureFlags: {}, featureFlagPayloads: {} };
  const settings = {
    versionCli: version.parse(config.versionCli), settingsMode: 'authenticate', defaultLocale: 'en', timezone: 'UTC',
    endpointWebhook: 'webhook', endpointWebhookTest: 'webhook-test', endpointWebhookWaiting: 'webhook-waiting',
    saveDataErrorExecution: 'none', saveDataSuccessExecution: 'none', saveManualExecutions: false, executionTimeout: -1,
    maxExecutionTimeout: -1, nodeEnv: 'production', expressionEngine: 'disabled',
    userManagement: { showSetupOnFirstLoad: false, authenticationMethod: 'email', smtpSetup: false },
    sso: { saml: {}, ldap: {}, oidc: {} }, logStreaming: {}, dataTables: {}, deployment: {}, enterprise: { projects: { team: { limit: 0 } } }, authCookie: { secure: true },
    mfa: { enabled: false }, license: { planName: 'Community' }, variables: {}, banners: { dismissed: [] },
    workflowHistory: {}, pruning: {}, security: { blockFileAccessToN8nFiles: true, postMessageAllowedOrigins: [] },
    chatTrigger: { disablePublicChat: true }, folders: { enabled: false }, evaluation: { enabled: false },

    urlBaseEditor: '/', urlBaseWebhook: '/', urlBaseWebhookTest: '/', instanceId: 'local', installId: 'local',
    publicApi: { enabled: false }, posthog: { enabled: false }, telemetry: { enabled: false },
    aiAssistant: { enabled: false }, aiBuilder: { enabled: false }, aiPreferences: { enabled: false },
    ai: { enabled: false }, templates: { enabled: false }, versionNotifications: { enabled: false },
    workflowTagsDisabled: true, workflowsAutosaveDisabled: true, communityNodesEnabled: false,
    collaboration: { crdt: { enabled: false } }, dynamicBanners: { enabled: false }, pushBackend: 'sse',
    inbox: { enabled: false, availableTypes: [], failedTypes: [] }, envFeatureFlags: {}, activeModules: [],
    excludeNodes: [], allowedModules: {}, hideUsagePage: true, easyAIWorkflowOnboarded: true,
  };
  let graph = original;
  function checked(data: Record<string, unknown>, expected: WorkflowDocument) {
    const verified = workflow.parse(data);
    if (verified.id !== id || !isDeepStrictEqual(importEditorCopy(original, id, data), expected))
      throw new Error('Copy mismatch');
    return { ...verified, homeProject: { ...verified.homeProject, name: 'Поток' }, ...editorGraph(expected), scopes, pinData: {}, usedCredentials: [], sharedWithProjects: [],
      tags: [], staticData: null, activeVersion: null, meta: null, parentFolder: null };
  }
  let copy = checked(initial, original);
  const personal = { ...copy.homeProject, scopes, creatorId: user.id, projectRelations: [] };
  const save = async (raw: unknown) => {
    const { versionId, expectedChecksum } = z.object({ versionId: localId, expectedChecksum: z.string().min(1) }).parse(raw);
    if (copy.versionId !== versionId || copy.checksum !== expectedChecksum)
      throw new Error('Stale editor update');
    const parsed = importEditorCopy(original, id, raw);
    if (redactor.containsSecret(JSON.stringify(parsed))) throw new Error('Unsafe editor value');
    // Regenerate the whole body. Never forward any editor request to REST.
    const result = inactive.parse(await api.request('PUT', resource, editorGraph(parsed)));
    if (result.id !== id) throw new Error('Unexpected editor copy');
    copy = checked(await read(resource), parsed);
    graph = parsed;
    return copy;
  };
  return { id, settings, user, personal, read: () => copy, save, graph: () => graph };
}
export type EditorCopy = Awaited<ReturnType<typeof openEditorCopy>>;
