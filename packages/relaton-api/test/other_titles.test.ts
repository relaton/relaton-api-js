import { describe, expect, it } from "vitest";
import { otherTitlesOf } from "../src/lib/storage2";

const texts = (...values: string[]) => values.map((text) => ({ text }));

describe("otherTitlesOf (relaton-api-js#362)", () => {
  it("keeps only the full title of the other language when it holds the title parts", () => {
    const titles = texts(
      "Quality management systems",
      "Requirements",
      "Quality management systems - Requirements",
      "Systèmes de management de la qualité",
      "Exigences",
      "Systèmes de management de la qualité - Exigences",
    );
    expect(otherTitlesOf(titles, "Quality management systems - Requirements"))
      .toBe("Systèmes de management de la qualité - Exigences");
  });

  it("gives an empty text when the shown title is the only title", () => {
    expect(otherTitlesOf(texts("Qualité"), "Qualité")).toBe("");
    expect(otherTitlesOf([], null)).toBe("");
  });

  it("keeps the title parts of a language that has no full title", () => {
    expect(otherTitlesOf(texts("Quality - Requirements", "Exigences", "Qualité"), "Quality - Requirements"))
      .toBe("Exigences\nQualité");
  });

  it("keeps a text that two languages share one time", () => {
    expect(otherTitlesOf(texts("Quality", "Metadata", "Metadata"), "Quality")).toBe("Metadata");
  });

  it("gives the same value for each order of the titles", () => {
    const titles = texts("Quality", "Norme B", "Norme A", "Titre long");
    expect(otherTitlesOf([...titles].reverse(), "Quality")).toBe(otherTitlesOf(titles, "Quality"));
  });

  it("writes each title on one line", () => {
    expect(otherTitlesOf(texts("Quality", "Systèmes\n  de qualité"), "Quality")).toBe("Systèmes de qualité");
  });
});
