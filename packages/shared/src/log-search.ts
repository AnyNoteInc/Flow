// Private main-process port. Paths come from the log writer's own directory listing.
export interface LogOffset {
  offset: number;
  digest: string;
}
export interface IndexedLog extends LogOffset { text: string }
export interface LogIndex {
  matches(source: string, text: string): LogOffset[];
  fresh(source: string, stamp: string): boolean;
  keep(sources: Set<string>): void;
  replace(source: string, stamp: string, lines: IndexedLog[]): void;
  append(source: string, previous: string | undefined, stamp: string, line: IndexedLog): void;
}
