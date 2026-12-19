import { relayPage, relayWorkerRequest, relayWorkerResponse, teamProtocolVersion,
  type RelayWorkerRequest, type RelayWorkerResponse } from '@flow/shared';

type Fetch = typeof fetch;
type Reason = Extract<RelayWorkerResponse, { type: 'relay.error' }>['reason'];

function reason(status: number): Reason {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 409) return 'cursor';
  if (status === 429 || status === 503) return 'busy';
  return status >= 500 ? 'unreachable' : 'invalid';
}

// A page holds at most 100 normalized events, far below this limit.
const maxBody = 8 * 1024 * 1024;
async function limitedText(response: Response) {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > maxBody || !response.body) {
    await response.body?.cancel();
    throw new Error('Response too large');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBody) {
      await reader.cancel();
      throw new Error('Response too large');
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

/**
 * Executes one relay request in the connectors process. The answer is always a
 * schema-checked response: errors carry a reason, never the token, URL or body.
 */
export async function relayRequest(raw: RelayWorkerRequest, transport: Fetch = fetch): Promise<RelayWorkerResponse> {
  const request = relayWorkerRequest.parse(raw);
  const { id, endpoint, consumer, token } = request;
  const pull = request.type === 'relay.pull';
  const body = pull
    ? { protocol: teamProtocolVersion, consumer, after: request.after, limit: request.limit, waitSeconds: request.waitSeconds }
    : { protocol: teamProtocolVersion, consumer, through: request.through };
  let response: Response;
  try {
    response = await transport(new URL(pull ? 'v1/pull' : 'v1/ack', endpoint), {
      method: 'POST', redirect: 'error', credentials: 'omit', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(((pull ? request.waitSeconds : 0) + 10) * 1000),
    });
  } catch {
    return { type: 'relay.error', id, reason: 'unreachable' };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { type: 'relay.error', id, reason: reason(response.status) };
  }
  try {
    const data: unknown = JSON.parse(await limitedText(response));
    if (pull) return relayWorkerResponse.parse({ type: 'relay.page', id, page: relayPage.parse(data) });
    const acked = (data as { acked?: unknown } | null)?.acked;
    return relayWorkerResponse.parse({ type: 'relay.acked', id, acked });
  } catch {
    return { type: 'relay.error', id, reason: 'invalid' };
  }
}
