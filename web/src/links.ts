export interface PastedLink { url: string; name: string }

/** Reads pasted links, one or more to a line, with an optional name in front, as when copied from a spreadsheet. */
export function readLines(text: string): { links: PastedLink[]; unread: string[] } {
  const links = new Map<string, PastedLink>();
  const unread: string[] = [];
  for (const line of text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
    const urls = line.match(/https?:\/\/[^\s,]+/g);
    if (!urls) { unread.push(line); continue; }
    const name = urls.length === 1 ? line.slice(0, line.indexOf(urls[0])).replace(/[\s|,;:=–-]+$/, '') : '';
    for (const url of urls) if (!links.get(url)?.name) links.set(url, { url, name });
  }
  return { links: [...links.values()], unread };
}
