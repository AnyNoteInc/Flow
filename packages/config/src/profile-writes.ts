// During a synchronous compare-and-replace, ignore exactly our own temporary
// path when re-scanning a skill. Other hidden files remain untrusted.
export const activeWrites = new Set<string>();
