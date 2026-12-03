import { describe, expect, it } from "vitest";
import { renderCitation } from "../src/lib/cite";
import iso9001 from "./fixtures/cite/iso-9001-2015.json";
import rfc8446 from "./fixtures/cite/rfc-8446.json";

// Issue #216: the relaton renderer (relaton-ts) misrenders full standard
// records as stored in documents.data. The fix lives in relaton-ts; each
// `it.fails` below pins one defect of the installed renderer. When a fixed
// relaton is installed, an `it.fails` reports a failure: change it to `it`.

const ISO_9001 = iso9001 as Record<string, unknown>;
const RFC_8446 = rfc8446 as Record<string, unknown>;

const SLIM_ISO_9001: Record<string, unknown> = {
  docidentifier: [{ content: "ISO 9001:2015", type: "ISO", primary: true }],
  title: [{ content: "Quality management systems — Requirements", language: "en", script: "Latn", type: "main" }],
  date: [{ type: "published", at: "2015-09-15" }],
  contributor: [{
    organization: { name: [{ content: "International Organization for Standardization" }] },
    role: [{ type: "publisher" }],
  }],
  edition: "5",
};

function occurrences(text: string, pattern: RegExp): number {
  return (text.match(pattern) ?? []).length;
}

describe("renderCitation, citation-testsuite golden (slim ISO 9001:2015 record)", () => {
  it("renders ISO 690 as the golden", () => {
    expect(renderCitation(SLIM_ISO_9001, "iso690")).toBe(
      "_Quality management systems — Requirements_. 5th ed. International Organization for Standardization, 2015. ISO 9001:2015.",
    );
  });

  it("renders APA as the golden", () => {
    expect(renderCitation(SLIM_ISO_9001, "apa")).toBe(
      "ISO 9001:2015. (2015). Quality management systems — Requirements. International Organization for Standardization.",
    );
  });
});

describe("renderCitation, full ISO 9001:2015 record (#216)", () => {
  it.fails("does not show the docnumber as a report number", () => {
    expect(renderCitation(ISO_9001, "iso690")).not.toContain("Report no.");
  });

  it.fails("shows only the primary identifier in ISO 690", () => {
    const citation = renderCitation(ISO_9001, "iso690");
    expect(citation).not.toContain("urn:iso");
    expect(occurrences(citation, /ISO 9001/g)).toBe(1);
  });

  it.fails("leads APA with the primary identifier only", () => {
    const citation = renderCitation(ISO_9001, "apa");
    expect(citation).toMatch(/^ISO 9001:2015\. \(2015\)\./);
    expect(occurrences(citation, /ISO 9001/g)).toBe(1);
  });

  it.fails("uses the full main title in BibTeX", () => {
    expect(renderCitation(ISO_9001, "bibtex")).toMatch(/title = \{+Quality management systems\W+Requirements\}+/);
  });
});

describe("renderCitation, full RFC 8446 record (#216)", () => {
  it.fails("does not show the docnumber as a report number", () => {
    expect(renderCitation(RFC_8446, "iso690")).not.toContain("Report no.");
  });

  it.fails("shows the RFC series number at most once", () => {
    expect(occurrences(renderCitation(RFC_8446, "iso690"), /no\.\s*(?:RFC\s?)?8446/g)).toBeLessThanOrEqual(1);
  });

  it.fails("shows only the primary identifier in ISO 690", () => {
    const citation = renderCitation(RFC_8446, "iso690");
    expect(citation).not.toContain("doi.org");
    expect(citation).toMatch(/RFC 8446\.$/);
  });

  it.fails("leads APA with the primary identifier only", () => {
    expect(renderCitation(RFC_8446, "apa")).toMatch(/^RFC 8446\. \(2018\)\./);
  });
});
