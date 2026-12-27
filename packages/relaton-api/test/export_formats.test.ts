import { describe, expect, it } from "vitest";
import {
  EXPORT_MEDIA_TYPES,
  exportFilename,
  exportFormatOfMediaType,
  renderExport,
} from "../src/lib/export_formats";
import iso9001 from "./fixtures/cite/iso-9001-2015.json";
import rfc8446 from "./fixtures/cite/rfc-8446.json";
import isoBib from "./fixtures/export/iso-9001-2015.bib?raw";
import isoRis from "./fixtures/export/iso-9001-2015.ris?raw";
import isoCsl from "./fixtures/export/iso-9001-2015.csl.json?raw";
import rfcBib from "./fixtures/export/rfc-8446.bib?raw";
import rfcRis from "./fixtures/export/rfc-8446.ris?raw";
import rfcCsl from "./fixtures/export/rfc-8446.csl.json?raw";

const ISO_9001 = iso9001 as Record<string, unknown>;
const RFC_8446 = rfc8446 as Record<string, unknown>;

// Each fixture is the Ruby gem converter's output for the very record the
// API serves (the JSON fixture beside it), produced in a scratch script:
//   item = Relaton::BibdataParser.parse_yaml(JSON.parse(record))
//   item.to_bibtex / item.to_ris / item.to_csl_json        # relaton 3.1.66
// Two model shims were applied on the gem side because its RIS/CSL
// converters call `edition.to_s` (an Edition model prints an object
// inspect) and `keyword.content` (a Keyword carries vocab/taxon) — the
// fixture holds the value the model carries (`5`, the keyword vocab), which
// is what lib/export_formats renders.
describe("export formats, gem converter parity (#317)", () => {
  it("renders the ISO 9001:2015 record as BibTeX like the gem", () => {
    expect(renderExport(ISO_9001, "bibtex")).toBe(isoBib);
  });

  it("renders the ISO 9001:2015 record as RIS like the gem", () => {
    expect(renderExport(ISO_9001, "ris")).toBe(isoRis);
  });

  it("renders the ISO 9001:2015 record as CSL-JSON like the gem", () => {
    expect(renderExport(ISO_9001, "csl-json")).toBe(isoCsl);
  });

  it("renders the RFC 8446 record as BibTeX like the gem", () => {
    expect(renderExport(RFC_8446, "bibtex")).toBe(rfcBib);
  });

  it("renders the RFC 8446 record as RIS like the gem", () => {
    expect(renderExport(RFC_8446, "ris")).toBe(rfcRis);
  });

  it("renders the RFC 8446 record as CSL-JSON like the gem", () => {
    expect(renderExport(RFC_8446, "csl-json")).toBe(rfcCsl);
  });

  it("composes decomposed titles for RIS and CSL-JSON", () => {
    expect(renderExport(ISO_9001, "ris")).toContain("TI  - Quality management systems — Requirements");
    expect(renderExport(RFC_8446, "ris")).toContain("TI  - The Transport Layer Security (TLS) Protocol Version 1.3");
  });

  it("carries the ISO 9001:2015 edition content, not an object inspect", () => {
    expect(renderExport(ISO_9001, "ris")).toContain("ET  - 5\r\n");
    expect(JSON.parse(renderExport(ISO_9001, "csl-json"))[0].edition).toBe("5");
  });

  it("keeps BibTeX field mapping: month, address, url, month_numeric", () => {
    const bib = renderExport(ISO_9001, "bibtex");
    expect(bib).toContain("  month = {sep},\n");
    expect(bib).toContain("  address = {Geneva},\n");
    expect(bib).toContain("  url = {https://www.iso.org/standard/62085.html},\n");
    expect(bib.trimEnd().endsWith("month_numeric = {9}\n}")).toBe(true);
  });

  it("maps media types to export formats and file names", () => {
    expect(exportFormatOfMediaType(EXPORT_MEDIA_TYPES.bibtex)).toBe("bibtex");
    expect(exportFormatOfMediaType(EXPORT_MEDIA_TYPES.ris)).toBe("ris");
    expect(exportFormatOfMediaType(EXPORT_MEDIA_TYPES["csl-json"])).toBe("csl-json");
    expect(exportFormatOfMediaType("application/json")).toBeNull();
    expect(exportFilename("bibtex", "ISO 9001:2015")).toBe("ISO90012015.bib");
    expect(exportFilename("ris", "ISO 9001:2015")).toBe("ISO90012015.ris");
    expect(exportFilename("csl-json", "RFC 8446")).toBe("RFC8446.csl.json");
  });
});
