import { envelope, parseXml, xmlText, type EwsFetch, type XmlNode } from './company-ews.js';

// A training Exchange Server for tests (S6-17.5): it keeps an inbox, drafts and sent items and
// answers the EWS operations «Поток» uses, in the format of the EWS reference. It was written from
// the documentation, not captured from a server, and it never touches the network.
export interface TrainingLetter {
  id: string; from: string; name: string; subject: string; body: string; at: string; references?: string[]; parent?: string;
}
interface Item { id: string; change: number; draft?: { subject: string; body: string; to: string; parent: string; mark: string }; message?: string; at?: string }

const find = (node: XmlNode, name: string): XmlNode[] => [...(node.name === name ? [node] : []), ...node.children.flatMap(item => find(item, name))];
const text = (node: XmlNode, name: string) => find(node, name)[0]?.text ?? '';
const ok = (operation: string, inner: string) => `<m:${operation}Response><m:ResponseMessages><m:${operation}ResponseMessage ResponseClass="Success">` +
  `<m:ResponseCode>NoError</m:ResponseCode>${inner}</m:${operation}ResponseMessage></m:ResponseMessages></m:${operation}Response>`;

export function ewsTraining() {
  const letters: TrainingLetter[] = [];
  const drafts = new Map<string, Item>();
  const sent: Item[] = [];
  const operations: string[] = [];
  const server = {
    letters, drafts, sent, operations,
    /** Sent Items show a letter only after this many lookups, as a real server files it a moment later. */
    filing: 0,
    /** Drops the connection after the operation took effect. */
    cut: '' as string,
    status: 200,
  };
  const state = (count: number) => Buffer.from('state-' + String(count).padStart(6, '0')).toString('base64');
  const count = (value: string) => value ? Number(Buffer.from(value, 'base64').toString().slice(6)) : 0;
  const itemXml = ({ id, change }: Item) => `<t:ItemId Id="${id}" ChangeKey="C${change}"/>`;
  function answer(operation: string, node: XmlNode): string {
    switch (operation) {
      case 'GetFolder': return `<m:GetFolderResponse><m:ResponseMessages>${['inbox', 'drafts', 'sentitems'].map(() =>
        '<m:GetFolderResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Folders/></m:GetFolderResponseMessage>').join('')}</m:ResponseMessages></m:GetFolderResponse>`;
      case 'SyncFolderItems': {
        const after = count(text(node, 'SyncState')), max = Number(text(node, 'MaxChangesReturned'));
        const page = letters.slice(after, after + max), next = after + page.length;
        return ok('SyncFolderItems', `<m:SyncState>${state(next)}</m:SyncState><m:IncludesLastItemInRange>${next >= letters.length}</m:IncludesLastItemInRange>` +
          `<m:Changes>${page.map(letter => `<t:Create><t:Message><t:ItemId Id="${letter.id}" ChangeKey="C1"/></t:Message></t:Create>`).join('')}</m:Changes>`);
      }
      case 'GetItem': {
        const id = find(node, 'ItemId').map(item => item.attrs.Id!);
        const messages = id.map(one => {
          const draft = drafts.get(one);
          const letter = letters.find(item => item.id === one);
          const inner = draft?.draft ? `<t:Message>${itemXml(draft)}<t:Subject>${xmlText(draft.draft.subject)}</t:Subject><t:Body BodyType="Text">${xmlText(draft.draft.body)}</t:Body>` +
            `<t:ExtendedProperty><t:ExtendedFieldURI PropertyName="FlowDelivery"/><t:Value>${draft.draft.mark}</t:Value></t:ExtendedProperty>` +
            `<t:InReplyTo>${xmlText(draft.draft.parent)}</t:InReplyTo><t:ToRecipients><t:Mailbox><t:EmailAddress>${draft.draft.to}</t:EmailAddress><t:RoutingType>SMTP</t:RoutingType></t:Mailbox></t:ToRecipients></t:Message>` :
            letter ? `<t:Message><t:ItemId Id="${letter.id}" ChangeKey="C1"/><t:ItemClass>IPM.Note</t:ItemClass><t:Subject>${xmlText(letter.subject)}</t:Subject>` +
              `<t:Body BodyType="Text">${xmlText(letter.body)}</t:Body><t:DateTimeReceived>${letter.at}</t:DateTimeReceived><t:HasAttachments>false</t:HasAttachments>` +
              (letter.parent ? `<t:InReplyTo>${xmlText('<' + letter.parent + '>')}</t:InReplyTo>` : '') +
              `<t:From><t:Mailbox><t:Name>${xmlText(letter.name)}</t:Name><t:EmailAddress>${letter.from}</t:EmailAddress><t:RoutingType>SMTP</t:RoutingType></t:Mailbox></t:From>` +
              `<t:InternetMessageId>${xmlText('<' + letter.id + '@mail.corp.example>')}</t:InternetMessageId>` +
              (letter.references ? `<t:References>${xmlText(letter.references.map(ref => '<' + ref + '>').join(' '))}</t:References>` : '') + '</t:Message>' : undefined;
          return inner ? `<m:GetItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Items>${inner}</m:Items></m:GetItemResponseMessage>` :
            '<m:GetItemResponseMessage ResponseClass="Error"><m:ResponseCode>ErrorItemNotFound</m:ResponseCode></m:GetItemResponseMessage>';
        });
        return `<m:GetItemResponse><m:ResponseMessages>${messages.join('')}</m:ResponseMessages></m:GetItemResponse>`;
      }
      case 'FindItem': {
        const mark = find(node, 'Constant')[0]!.attrs.Value;
        const inSent = find(node, 'DistinguishedFolderId')[0]!.attrs.Id === 'sentitems';
        const hit = (inSent ? sent : [...drafts.values()]).find(item => item.draft?.mark === mark);
        const visible = hit && !(inSent && server.filing > 0 && server.filing--);
        return ok('FindItem', `<m:RootFolder TotalItemsInView="${visible ? 1 : 0}" IncludesLastItemInRange="true"><t:Items>${visible ? `<t:Message>${itemXml(hit)}` +
          (inSent ? `<t:InternetMessageId>${xmlText(hit.message!)}</t:InternetMessageId><t:DateTimeSent>${hit.at}</t:DateTimeSent>` : '') + '</t:Message>' : ''}</t:Items></m:RootFolder>`);
      }
      case 'CreateItem': {
        const item: Item = { id: 'Draft' + (drafts.size + sent.length + 1), change: 1, draft: { subject: text(node, 'Subject'), body: text(node, 'Body'),
          to: text(find(node, 'ToRecipients')[0]!, 'EmailAddress'), parent: text(node, 'InReplyTo'), mark: text(node, 'Value') } };
        drafts.set(item.id, item);
        return ok('CreateItem', `<m:Items><t:Message>${itemXml(item)}</t:Message></m:Items>`);
      }
      case 'SendItem': {
        const ref = find(node, 'ItemId')[0]!.attrs, item = drafts.get(ref.Id!);
        if (!item || 'C' + item.change !== ref.ChangeKey) return '<m:SendItemResponse><m:ResponseMessages><m:SendItemResponseMessage ResponseClass="Error">' +
          '<m:ResponseCode>ErrorStaleObject</m:ResponseCode></m:SendItemResponseMessage></m:ResponseMessages></m:SendItemResponse>';
        drafts.delete(item.id);
        sent.push({ ...item, message: '<sent-' + (sent.length + 1) + '@mail.corp.example>', at: '2026-12-21T09:30:00Z' });
        return ok('SendItem', '');
      }
      default: throw new Error('Unexpected ' + operation);
    }
  }
  const fetch: EwsFetch = async (_url, { body }) => {
    const request = find(parseXml(body), 'Body')[0]!.children[0]!;
    operations.push(request.name);
    if (server.status !== 200) return new Response('', { status: server.status });
    const result = answer(request.name, request);
    if (server.cut === request.name) { server.cut = ''; throw new TypeError('net::ERR_CONNECTION_RESET'); }
    return new Response(envelope(result).replace(/<soap:Header>.*?<\/soap:Header>/s,
      '<soap:Header><t:ServerVersionInfo MajorVersion="15" MinorVersion="2"/></soap:Header>'), { status: 200, headers: { 'content-type': 'text/xml' } });
  };
  return Object.assign(server, { fetch });
}
