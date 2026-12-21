import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { commPost, type CommDispatch } from '@flow/shared';
import { RetryLater } from './batches.js';
import { ApiFailure } from './company-api.js';
import {
  checkExchange, deliveryMark, ewsTransport, exchangeLogin, exchangeMailbox, exchangeReply, mailText, messageHeader, messageRef,
  parseXml, xmlText, type EwsResponse,
} from './company-ews.js';
import { mailPage } from './letters.js';

// Answers in the format of Exchange Server 2019 and SE (15.2), written from the EWS reference, not captured from a server.
const recorded = (name: string) => readFileSync(new URL(`./fixtures/company/ews/${name}.xml`, import.meta.url), 'utf8');
const xml = (name: string, status = 200): EwsResponse => ({ status, headers: { 'content-type': 'text/xml; charset=utf-8' }, body: recorded(name) });
const connection = { name: 'corp-mail', mailbox: 'anna@corp.example' };

/** Answers in order, each for the operation it expects; every envelope is kept for the asserts. */
function exchange(...script: Array<[operation: string, answer: EwsResponse | Error]>) {
  const sent: string[] = [];
  const transport = async (envelope: string) => {
    sent.push(envelope);
    const operation = /<soap:Body><m:(\w+)/.exec(envelope)?.[1];
    const step = script.shift();
    if (!step) throw new Error('Unexpected ' + operation);
    expect(operation).toBe(step[0]);
    if (step[1] instanceof Error) throw step[1];
    return step[1];
  };
  return { transport, sent, left: () => script.length };
}

describe('reading the inbox', () => {
  it('records the inbox first, then reads new letters as conversation posts', async () => {
    const baseline = exchange(['SyncFolderItems', xml('sync-baseline')]);
    const first = await exchangeMailbox(connection, baseline.transport).read(null);
    expect(first).toMatchObject({ baseline: true, more: false, posts: [], skipped: 3, reset: false });
    expect(first.next.startsWith('s:H4sI')).toBe(true);
    expect(baseline.sent[0]).toContain('<m:MaxChangesReturned>512</m:MaxChangesReturned>');
    expect(baseline.sent[0]).not.toContain('<m:SyncState>');
    expect(baseline.sent[0]).toContain('<t:DistinguishedFolderId Id="inbox"><t:Mailbox><t:EmailAddress>anna@corp.example</t:EmailAddress>');

    const fresh = exchange(['SyncFolderItems', xml('sync-new')], ['GetItem', xml('get-items')]);
    const page = await exchangeMailbox(connection, fresh.transport).read(first.next);
    expect(fresh.sent[0]).toContain(`<m:SyncState>${first.next.slice(2)}</m:SyncState><m:MaxChangesReturned>50</m:MaxChangesReturned>`);
    // Four letters asked for; the meeting request, the update, the read flag and the deletion are not.
    expect([...fresh.sent[1]!.matchAll(/<t:ItemId Id="([^"]+)"\/>/g)].map(match => match[1]))
      .toEqual(['AAMkADNew1/a+b=', 'AAMkADNew2=', 'AAMkADNdr3=', 'AAMkADGone4=']);
    expect(fresh.sent[1]).toContain('<t:BodyType>Text</t:BodyType>');
    expect(page).toMatchObject({ baseline: false, more: true, skipped: 3, reset: false });
    expect(page.next.startsWith('s:')).toBe(true);
    expect(page.posts.map(post => commPost.parse(post))).toEqual(page.posts);

    const [partner, vera] = page.posts;
    // An Exchange DN in From becomes the sender's SMTP address; the quoted history stays out.
    expect(vera).toMatchObject({
      externalId: 'AM0PR07MB1234.5678@mail.corp.example', kind: 'message', author: 'Вера Петрова', actor: 'vera.petrova',
      subject: 'Стенд к среде', at: Date.parse('2026-12-18T07:05:00Z'), self: false,
      target: { channel: 'mail', connection: 'corp-mail', mailbox: 'anna@corp.example', from: 'vera.petrova@corp.example',
        recipient: 'vera.petrova@corp.example', subject: 'Стенд к среде', chain: 'root-1@mail.corp.example',
        parent: 'AM0PR07MB1234.5678@mail.corp.example', references: ['root-1@mail.corp.example', 'prev-1@mail.corp.example'] },
    });
    expect(vera!.text).toBe('Привет!\n\nНужен стенд к среде до десяти утра. Схема тут: [ссылка]\n\nВера\n\n' +
      'Во вложении есть файлы. «Поток» их не открывал.');
    // A password in a letter is not shown; an odd Message-ID is still carried for the reply.
    expect(partner).toMatchObject({ kind: 'manual', author: 'Partner Support',
      target: { from: 'noreply@partner.example', recipient: 'support@partner.example' } });
    expect(partner!.text).not.toContain('Winter2026');
    expect(messageHeader(partner!.externalId)).toBe('<{4F1C}$x=y@srv.partner.example>');
  });

  it('starts over when the server forgot the state and waits when it is busy', async () => {
    const reset = exchange(['SyncFolderItems', xml('sync-invalid')]);
    await expect(exchangeMailbox(connection, reset.transport).read('s:AAAA')).resolves
      .toEqual({ next: 'b:', baseline: true, more: true, posts: [], skipped: 0, reset: true });
    const busy = exchange(['SyncFolderItems', xml('server-busy', 500)]);
    const error = await exchangeMailbox(connection, busy.transport).read('s:AAAA').catch(caught => caught);
    expect(error).toBeInstanceOf(RetryLater);
    expect((error as RetryLater).seconds).toBe(30);
  });

  it('tells a sign-in page from Exchange and a refused password from a wrong address', async () => {
    const kinds = async (answer: EwsResponse) => {
      const error = await exchangeMailbox(connection, exchange(['SyncFolderItems', answer]).transport).read(null).catch(caught => caught);
      return error instanceof ApiFailure ? error.kind : error;
    };
    expect(await kinds({ status: 200, headers: {}, body: '<!DOCTYPE html><html><body>Outlook</body></html>' })).toBe('address');
    expect(await kinds({ status: 401, headers: { 'www-authenticate': 'NTLM' }, body: '' })).toBe('credentials');
    expect(await kinds({ status: 302, headers: { location: 'https://adfs.corp.example/' }, body: '' })).toBe('address');
    expect(await kinds({ status: 200, headers: {}, body: '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><x>&a;</x>' })).toBe('address');
  });

  it('keeps the letter itself and drops links, quotes and hidden characters', () => {
    expect(mailText('Готово.\u200B\r\n> было раньше\r\nwww.corp.example/x\r\n\r\n-----Original Message-----\r\nстарое', false))
      .toBe('Готово.\n[ссылка]');
    expect(mailText('token=glpat-AAAAAAAAAAAAAAAAAAAA', false)).toBeUndefined();
    expect(mailText('', false)).toBeUndefined();
    expect(() => parseXml('<?xml-stylesheet href="x"?><a/>')).toThrow();
    expect(() => xmlText('bad\u0001')).toThrow();
    expect(xmlText('<a href="x">&\'')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&apos;');
  });

  it('keeps Message-IDs that fit and carries the rest reversibly', () => {
    expect(messageRef('<abc.1@mail.corp.example>')).toBe('abc.1@mail.corp.example');
    expect(messageRef('abc@x')).toBeUndefined();
    const odd = messageRef('<x/y=z@corp.example>')!;
    expect(odd).toMatch(/^b[A-Za-z0-9_-]+@flow\.invalid$/);
    expect(messageHeader(odd)).toBe('<x/y=z@corp.example>');
    const long = messageRef('<' + 'x/'.repeat(80) + '@corp.example>')!;
    expect(long).toMatch(/^h[0-9a-f]{40}@flow\.invalid$/);
    expect(messageHeader(long)).toBeUndefined();
    expect(messageHeader('bAAAA@flow.invalid')).toBeUndefined();
    // A sender cannot pose as a carried reference: its own id in that form is carried in turn.
    const posing = messageRef('<bPHhAeT4@flow.invalid>')!;
    expect(posing).not.toBe('bPHhAeT4@flow.invalid');
    expect(messageHeader(posing)).toBe('<bPHhAeT4@flow.invalid>');
  });

  it('leaves the training mailbox on EML as it was', () => {
    const page = mailPage(0);
    expect(page?.baseline).toBe(true);
    expect(page?.posts[0]?.target.connection).toBe('training-mail');
  });
});

describe('sending a reply', () => {
  const parent = 'AM0PR07MB1234.5678@mail.corp.example';
  const job: CommDispatch = {
    operation: '6f1d2c1e-5b7a-4c1e-9f0a-1d2e3f4a5b6c', digest: '3b'.repeat(32),
    target: { channel: 'mail', connection: 'corp-mail', mailbox: 'anna@corp.example', from: 'vera.petrova@corp.example',
      recipient: 'vera.petrova@corp.example', subject: 'Стенд к среде', chain: 'root-1@mail.corp.example', parent,
      references: ['root-1@mail.corp.example', 'prev-1@mail.corp.example'] },
    text: 'Стенд будет готов в среду к десяти.\nПроверю и отпишусь.',
  };
  const receipt = { operation: job.operation, digest: job.digest, target: job.target,
    message: 'DB9PR07MB9999.1@mail.corp.example', at: Date.parse('2026-12-18T07:20:00Z') };

  it('saves the approved text as a marked draft, checks it and sends that version', async () => {
    const server = exchange(['FindItem', xml('find-empty')], ['FindItem', xml('find-empty')], ['CreateItem', xml('create-item')],
      ['GetItem', xml('get-draft')], ['SendItem', xml('send-item')], ['FindItem', xml('find-sent')]);
    await expect(exchangeReply(connection, server.transport, job, true)).resolves.toEqual(receipt);
    const [sentFolder, drafts, create, , send] = server.sent;
    expect(sentFolder).toContain('<t:DistinguishedFolderId Id="sentitems">');
    expect(drafts).toContain('<t:DistinguishedFolderId Id="drafts">');
    expect(sentFolder).toContain(`<t:Constant Value="${deliveryMark(job)}"/>`);
    expect(create).toContain('MessageDisposition="SaveOnly"');
    expect(create).toContain('<t:Subject>Re: Стенд к среде</t:Subject>');
    expect(create).toContain('<t:Body BodyType="Text">Стенд будет готов в среду к десяти.\nПроверю и отпишусь.</t:Body>');
    expect(create).toContain(`<t:InReplyTo>&lt;${parent}&gt;</t:InReplyTo>`);
    expect(create).toContain('<t:References>&lt;root-1@mail.corp.example&gt; &lt;prev-1@mail.corp.example&gt; &lt;' + parent + '&gt;</t:References>');
    expect(create).toContain('<t:ToRecipients><t:Mailbox><t:EmailAddress>vera.petrova@corp.example</t:EmailAddress></t:Mailbox></t:ToRecipients>');
    expect(create).not.toMatch(/CcRecipients|BccRecipients/);
    expect(send).toContain('<t:ItemId Id="AAMkADDraft1=" ChangeKey="CQAAABYAAAB2"/>');
    expect(send).toContain('SaveItemToFolder="true"');
  });

  it('finds a reply sent before a crash and never sends it twice', async () => {
    const after = exchange(['FindItem', xml('find-sent')]);
    await expect(exchangeReply(connection, after.transport, job, true)).resolves.toEqual(receipt);
    const check = exchange(['FindItem', xml('find-empty')]);
    await expect(exchangeReply(connection, check.transport, job, false)).resolves.toBe('unknown');
    expect(check.sent).toHaveLength(1);
    // Sent, but not yet filed in Sent Items: unknown until the next check finds it there.
    const filing = exchange(['FindItem', xml('find-empty')], ['FindItem', xml('find-draft')], ['GetItem', xml('get-draft')],
      ['SendItem', xml('send-item')], ['FindItem', xml('find-empty')]);
    await expect(exchangeReply(connection, filing.transport, job, true)).resolves.toBe('unknown');
    expect(filing.sent.some(envelope => envelope.includes('<m:CreateItem'))).toBe(false);
  });

  it('does not send a draft edited in Outlook or changed after the check', async () => {
    const edited = exchange(['FindItem', xml('find-empty')], ['FindItem', xml('find-draft')], ['GetItem', xml('get-draft-edited')]);
    await expect(exchangeReply(connection, edited.transport, job, true)).resolves.toBe('failed');
    expect(edited.left()).toBe(0);
    const raced = exchange(['FindItem', xml('find-empty')], ['FindItem', xml('find-draft')], ['GetItem', xml('get-draft')],
      ['SendItem', xml('send-conflict')]);
    await expect(exchangeReply(connection, raced.transport, job, true)).resolves.toBe('failed');
  });

  it('waits when Exchange is busy and reports unknown when the send itself was cut off', async () => {
    const busy = exchange(['FindItem', xml('server-busy', 500)]);
    await expect(exchangeReply(connection, busy.transport, job, true, 1_000)).resolves.toEqual({ retryAt: 31_000 });
    const down = exchange(['FindItem', new ApiFailure('unreachable')]);
    await expect(exchangeReply(connection, down.transport, job, true, 1_000)).resolves.toEqual({ retryAt: 61_000 });
    const cut = exchange(['FindItem', xml('find-empty')], ['FindItem', xml('find-draft')], ['GetItem', xml('get-draft')],
      ['SendItem', new ApiFailure('unreachable')]);
    await expect(exchangeReply(connection, cut.transport, job, true)).resolves.toBe('unknown');
    const steps: Parameters<typeof exchange> = [['FindItem', xml('find-empty')], ['FindItem', xml('find-draft')], ['GetItem', xml('get-draft')]];
    // A pause asked for by a gateway, or while the sent letter is looked up, must not read as "not sent".
    const paused = exchange(...steps, ['SendItem', xml('server-busy', 500)]);
    await expect(exchangeReply(connection, paused.transport, job, true)).resolves.toBe('unknown');
    const later = exchange(...steps, ['SendItem', xml('send-item')], ['FindItem', xml('server-busy', 500)]);
    await expect(exchangeReply(connection, later.transport, job, true)).resolves.toBe('unknown');
    // Exchange itself refused this very request: the letter is still a draft.
    const refusal = xml('send-conflict');
    const early = exchange(...steps, ['SendItem', { ...refusal, body: refusal.body.replace('ErrorIrresolvableConflict', 'ErrorServerBusy') }]);
    await expect(exchangeReply(connection, early.transport, job, true, 1_000)).resolves.toHaveProperty('retryAt');
  });

  it('refuses replies it cannot address exactly, before any request', async () => {
    const none = exchange();
    for (const input of [
      { ...job, target: { ...job.target, connection: 'other-mail' } },
      { ...job, target: { ...job.target, mailbox: 'boss@corp.example' } },
      { ...job, target: { ...job.target, parent: 'h' + 'a'.repeat(40) + '@flow.invalid' } },
      { ...job, text: 'Bcc: all@corp.example\nПривет' },
      { ...job, target: { ...job.target, channel: 'telegram' } } as unknown as CommDispatch,
    ]) await expect(exchangeReply(connection, none.transport, input, true)).resolves.toBe('failed');
    expect(none.sent).toHaveLength(0);
  });
});

describe('connection', () => {
  const at = Date.parse('2026-12-20T09:00:00Z');
  it('checks the address, the sign-in and the three folders', async () => {
    const result = async (...answers: EwsResponse[]) => checkExchange(connection,
      exchange(...answers.map(answer => ['GetFolder', answer] as [string, EwsResponse])).transport, at);
    expect(await result(xml('get-folder'))).toEqual({ name: 'corp-mail', result: 'ok', checkedAt: '2026-12-20T09:00:00.000Z' });
    expect(await result(xml('get-folder-denied'))).toMatchObject({ result: 'permissions', subject: 'sentitems' });
    expect(await result({ status: 200, headers: {}, body: '<html>portal</html>' })).toMatchObject({ result: 'address' });
    expect(await result({ status: 401, headers: {}, body: '' })).toMatchObject({ result: 'credentials' });
    expect(await result(xml('server-busy', 500))).toMatchObject({ result: 'unreachable' });
  });

  it('answers a sign-in request only from the EWS address with the configured scheme', () => {
    const ntlm = { ews: 'https://mail.corp.example/EWS/Exchange.asmx',
      auth: { scheme: 'ntlm' as const, user: 'CORP\\anna', password: '${secret:exchange}' } };
    const asked = { url: 'https://mail.corp.example/EWS/Exchange.asmx', isProxy: false, scheme: 'NTLM', host: 'mail.corp.example', port: 443 };
    expect(exchangeLogin(ntlm, asked)).toEqual({ user: 'CORP\\anna', password: '${secret:exchange}' });
    expect(exchangeLogin(ntlm, { ...asked, isProxy: true })).toBeUndefined();
    expect(exchangeLogin(ntlm, { ...asked, scheme: 'basic' })).toBeUndefined();
    expect(exchangeLogin(ntlm, { ...asked, host: 'evil.example' })).toBeUndefined();
    expect(exchangeLogin(ntlm, { ...asked, port: 8443 })).toBeUndefined();
    expect(exchangeLogin(ntlm, { ...asked, url: 'https://mail.corp.example/owa/' })).toBeUndefined();
    expect(exchangeLogin({ ...ntlm, auth: { scheme: 'negotiate' } }, { ...asked, scheme: 'negotiate' })).toBeUndefined();
  });

  it('posts through a fetch without following redirects and bounds the answer', async () => {
    const calls: Array<{ url: string; init: unknown }> = [];
    const fetcher = (status: number, body: string) => async (url: string, init: unknown) => {
      calls.push({ url, init });
      return new Response(body, { status, headers: { 'content-type': 'text/xml' } });
    };
    const ews = { ews: 'https://mail.corp.example/EWS/Exchange.asmx' };
    const answer = await ewsTransport(ews, fetcher(200, recorded('get-folder')))('<x/>');
    expect(answer.status).toBe(200);
    expect(answer.headers['content-type']).toBe('text/xml');
    expect(calls[0]).toMatchObject({ url: ews.ews, init: { method: 'POST', redirect: 'manual', body: '<x/>' } });
    await expect(ewsTransport(ews, fetcher(200, 'x'.repeat(2048)), { maxBytes: 1024 })('<x/>')).rejects.toMatchObject({ kind: 'incompatible' });
    await expect(ewsTransport(ews, async () => { throw new Error('net::ERR_CERT_AUTHORITY_INVALID'); })('<x/>')).rejects.toMatchObject({ kind: 'certificate' });
    await expect(ewsTransport(ews, async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); })('<x/>')).rejects.toMatchObject({ kind: 'unreachable' });
  });
});
