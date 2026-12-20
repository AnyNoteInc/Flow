// The part of sax 1.8 that company-ews.ts uses. The package ships no types.
declare module 'sax' {
  export interface Tag { name: string; attributes: Record<string, string>; isSelfClosing: boolean }
  export interface SAXParser {
    onopentag: (tag: Tag) => void;
    onclosetag: (name: string) => void;
    ontext: (text: string) => void;
    oncdata: (text: string) => void;
    ondoctype: (doctype: string) => void;
    onprocessinginstruction: (instruction: { name: string; body: string }) => void;
    onerror: (error: Error) => void;
    write(chunk: string): SAXParser;
    close(): SAXParser;
  }
  export function parser(strict: boolean, options?: { xmlns?: false; position?: boolean }): SAXParser;
  const sax: { parser: typeof parser };
  export default sax;
}
