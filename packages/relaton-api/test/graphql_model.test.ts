import { describe, expect, it } from "vitest";
import bibItemSchema from "relaton/schema/bib-item.schema.json";
import {
  buildModelGraphql,
  fieldOfType,
  modeledValue,
  modelTypeName,
  ROOT_TYPE,
  unmodeledOf,
  type JsonSchemaDoc,
  type ModelType,
} from "../src/routes/graphql_model";

// The GraphQL type system is derived from the model schema, not declared:
// one GraphQL type per schema definition, field types from the schema's
// property types, generic resolution by model attribute name.

const schema = bibItemSchema as unknown as JsonSchemaDoc;
const model = buildModelGraphql(schema);

describe("the model-schema GraphQL generator", () => {
  it("derives one type per schema definition, named by the definition", () => {
    expect(model.types.length).toBe(Object.keys(schema.$defs ?? {}).length);
    const names = model.types.map((type) => type.name);
    expect(new Set(names).size).toBe(names.length);
    expect(model.root).toMatchObject({ name: ROOT_TYPE, def: "Relaton_Bib_Item" });
    expect(modelTypeName("Relaton_Bib_Title")).toBe("Title");
    expect(modelTypeName("Relaton_Bib_Contributor_Role")).toBe("ContributorRole");
    expect(modelTypeName("Relaton_Bib_ICS")).toBe("ICS");
    expect(modelTypeName("Relaton_Bib_Status_Stage")).toBe("StatusStage");
    expect(modelTypeName("Relaton_Bib_ItemBase")).toBe("ItemBase");
    expect(modelTypeName("Relaton_Bib_Item")).toBe("BibliographicItem");
    for (const name of ["Title", "Docidentifier", "Contributor", "ContributorRole", "Date", "Organization", "Person", "FullName", "FullNameTypeForename", "Relation", "ItemBase", "Ext", "Status", "StatusStage", "Place", "Series", "LocalizedString", "Edition", "Version", "LocalityStack"]) {
      expect(model.types.map((type) => type.name)).toContain(name);
    }
  });

  it("derives field types from the schema's property types", () => {
    const field = (type: ModelType, name: string) => fieldOfType(type, name);
    expect(field(model.root, "title")).toMatchObject({ type: "[Title]", kind: "object", object: "Title", list: true });
    expect(field(model.root, "language")).toMatchObject({ type: "[String]", kind: "scalar", scalar: "String", list: true });
    expect(field(model.root, "docnumber")).toMatchObject({ type: "String", kind: "scalar", list: false });
    expect(field(model.root, "ext")).toMatchObject({ type: "Ext", kind: "object", list: false });
    expect(field(model.root, "status")).toMatchObject({ type: "Status", kind: "object", list: false });
    // A string field the schema constrains with enum stays String (GraphQL
    // enum values are Names) and carries the allowed values.
    expect(field(model.root, "type")).toMatchObject({ type: "String", list: false });
    expect(field(model.root, "type")?.enumValues).toContain("standard");
    expect(field(model.root, "type")?.enumValues).toContain("electronic resource");
    const date = model.types.find((type) => type.name === "Date")!;
    expect(field(date, "at")).toMatchObject({ type: "String", list: false });
    expect(field(date, "type")?.enumValues).toContain("published");
    const docid = model.types.find((type) => type.name === "Docidentifier")!;
    expect(field(docid, "primary")).toMatchObject({ type: "Boolean", kind: "scalar" });
  });

  it("references only types the schema defines, and every type has fields", () => {
    const names = new Set(model.types.map((type) => type.name));
    for (const type of model.types) {
      expect(type.fields.length, `${type.name} has fields`).toBeGreaterThan(0);
      for (const field of type.fields) {
        if (field.kind === "object") expect(names, `${type.name}.${field.name}`).toContain(field.object);
      }
    }
  });

  it("names every generated type a valid GraphQL name", () => {
    const valid = /^[_A-Za-z][_0-9A-Za-z]*$/;
    for (const type of model.types) {
      expect(type.name, type.name).toMatch(valid);
      expect(type.name.startsWith("__")).toBe(false);
      for (const field of type.fields) {
        expect(field.name, `${type.name}.${field.name}`).toMatch(valid);
        expect(field.name).not.toBe("unmodeled");
      }
    }
  });

  it("presents a single stored value at a list field as its one-element list", () => {
    const title = fieldOfType(model.root, "title")!;
    expect(modeledValue(title, { content: "x" })).toEqual([{ content: "x" }]);
    expect(modeledValue(title, [{ content: "x" }])).toEqual([{ content: "x" }]);
    expect(modeledValue(title, null)).toBeNull();
    // A value of the wrong shape is null on the typed field…
    expect(modeledValue(title, "not a title")).toBeNull();
    // …and scalar shapes are checked too.
    const docnumber = fieldOfType(model.root, "docnumber")!;
    expect(modeledValue(docnumber, "42")).toBe("42");
    expect(modeledValue(docnumber, 42)).toBeNull();
  });

  it("collects undeclared and shape-mismatched properties into unmodeled", () => {
    const keyword = model.types.find((type) => type.name === "Keyword")!;
    const ext = model.types.find((type) => type.name === "Ext")!;
    // Declared and matching: nothing unmodeled.
    expect(unmodeledOf(keyword, { vocab: { content: "x" }, taxon: [{ content: "y" }] })).toBeNull();
    // An undeclared key, and a declared key in a shape the type does not describe.
    expect(unmodeledOf(keyword, { vocab: [{ content: "x" }], extra: 1 })).toEqual({ vocab: [{ content: "x" }], extra: 1 });
    expect(unmodeledOf(ext, { flavor: "iso", gbtype: "x" })).toEqual({ gbtype: "x" });
    expect(unmodeledOf(ext, { ics: { code: "x" } })).toBeNull(); // single value at a list field is normalized
    expect(unmodeledOf(ext, null)).toBeNull();
  });
});
