// Citation rendering shared by POST /v3/cite (#177) and POST /v3/validate
// (#182). The narrative styles render in the relaton-ts renderers; the
// machine interchange formats (BibTeX, RIS, CSL-JSON) render through
// lib/export_formats, the one export implementation the worker has — so
// POST /v3/cite and GET /v3/documents/{key}?format= answer the same bytes.
import { toIso690 } from "relaton/dist/iso690.js";
import { isExportFormat, renderExport } from "./export_formats";

export const CITE_STYLES = ["iso690", "chicago", "apa", "mla", "bibtex", "ris", "csl-json"] as const;
export type CiteStyle = (typeof CITE_STYLES)[number];

export function isCiteStyle(style: string): style is CiteStyle {
  return (CITE_STYLES as readonly string[]).includes(style);
}

export function renderCitation(data: Record<string, unknown>, style: CiteStyle, lang?: string): string {
  if (isExportFormat(style)) return renderExport(data, style);
  const item = data as never;
  const opts: { lang?: string; style?: string } = {};
  if (lang) opts.lang = lang;
  if (style !== "iso690") opts.style = style;
  return toIso690(item, opts);
}
