// Atom 1.0 rendering for the update feeds (#319): RFC 4287 — a feed with
// id, title, updated and an author, carrying one entry per dataset update.
// Every text node is escaped; a feed with no entries is still a valid feed.

export interface AtomEntry {
  id: string;
  title: string;
  updated: string;
  link: string;
  summary: string;
}

export interface AtomFeed {
  id: string;
  title: string;
  self: string;
  alternateJson?: string;
  updated: string;
  entries: AtomEntry[];
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

// RFC 3339 in UTC: an Atom date-time is `YYYY-MM-DDTHH:MM:SSZ`.
function rfc3339(value: string): string {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : value;
}

export function renderAtomFeed(feed: AtomFeed): string {
  const lines = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<feed xmlns="http://www.w3.org/2005/Atom">`,
    `  <id>${escapeXml(feed.id)}</id>`,
    `  <title>${escapeXml(feed.title)}</title>`,
    `  <updated>${rfc3339(feed.updated)}</updated>`,
    `  <link rel="self" type="application/atom+xml" href="${escapeXml(feed.self)}"/>`,
    ...(feed.alternateJson ? [`  <link rel="alternate" type="application/json" href="${escapeXml(feed.alternateJson)}"/>`] : []),
    `  <author><name>Relaton</name></author>`,
    ...feed.entries.flatMap((entry) => [
      `  <entry>`,
      `    <id>${escapeXml(entry.id)}</id>`,
      `    <title>${escapeXml(entry.title)}</title>`,
      `    <updated>${rfc3339(entry.updated)}</updated>`,
      `    <link rel="alternate" href="${escapeXml(entry.link)}"/>`,
      `    <summary>${escapeXml(entry.summary)}</summary>`,
      `  </entry>`,
    ]),
    `</feed>`,
  ];
  return lines.join("\n") + "\n";
}
