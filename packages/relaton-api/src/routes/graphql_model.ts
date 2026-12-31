// The GraphQL type system, derived from the Relaton model schema
// (relaton-api-js, TODO.api/04).
//
// The API declares no shapes of its own: every GraphQL type, field and field
// type here is read from the model JSON Schema the `relaton` npm package ships
// — the lutaml-model export of relaton/relaton's definitions, source-pinned in
// its schema/manifest.json and served at /schema/relaton-bib-item.json
// (TODO.api/05). A model attribute added to the lutaml-model definitions and
// re-exported reaches GraphQL on the next package bump with no code change
// here, and every field resolves by its model attribute name from the stored
// record JSON — no per-field mapping.
//
// The stored corpus is heterogeneous (v1.5 records, plus v1.2-era dialects the
// model accepts loosely), and flavor `ext` blocks carry fields no generic
// schema declares (gbtype, stagename, …). The projection is therefore
// lossless by construction:
//
// - a field the model declares as a list is presented as a list, a single
//   stored value wrapped as its one-element list (cardinality normalization);
// - a stored value whose shape does not match the declared type is null on the
//   typed field and appears, unchanged, in the parent's `unmodeled`;
// - `unmodeled: JSON` on every type carries every property the schema does not
//   declare (or whose shape differs), and `raw: JSON` on the root carries the
//   stored record exactly as stored.
//
// Polymorphic value types (the `enum` strings whose allowed values include
// tokens that are not GraphQL Names, e.g. "electronic resource") stay String
// fields with the allowed values in the description: GraphQL enum values are
// Names, so an enum would rename the model's values.

import bibItemSchema from "relaton/schema/bib-item.schema.json";

export interface JsonSchemaNode {
  $ref?: string;
  type?: string | string[];
  enum?: string[];
  items?: JsonSchemaNode;
  properties?: Record<string, JsonSchemaNode>;
  additionalProperties?: boolean | JsonSchemaNode;
  pattern?: string;
  description?: string;
}

export interface JsonSchemaDoc {
  $defs?: Record<string, JsonSchemaNode>;
  $ref?: string;
}

/** The root definition of the model schema (`Relaton::Bib::Item`). */
export const ROOT_DEF = "Relaton_Bib_Item";
/** The GraphQL type of a stored record (the model's bibliographic item). */
export const ROOT_TYPE = "BibliographicItem";

export type ScalarKind = "String" | "Boolean" | "Int" | "Float";

export interface ModelField {
  name: string;
  /** The GraphQL type expression of the field, e.g. `String`, `[Title]`, `Ext`. */
  type: string;
  kind: "scalar" | "object" | "json";
  scalar?: ScalarKind;
  /** The referenced GraphQL object type of an `object` field. */
  object?: string;
  list: boolean;
  /** The allowed values of a string field the schema constrains with `enum`. */
  enumValues?: string[];
  pattern?: string;
}

export interface ModelType {
  /** The GraphQL type name. */
  name: string;
  /** The schema definition it is derived from, e.g. `Relaton_Bib_Title`. */
  def: string;
  fields: ModelField[];
}

export interface ModelGraphql {
  types: ModelType[];
  root: ModelType;
}

/**
 * The GraphQL type name of a schema definition: `Relaton_Bib_` is dropped and
 * the underscore-separated segments are Pascal-cased (`Relaton_Bib_Document_Identifier`
 * → `DocumentIdentifier`; `Relaton_Bib_ICS` → `ICS`). The root is the model's
 * public name, `BibliographicItem`.
 */
export function modelTypeName(defKey: string): string {
  if (defKey === ROOT_DEF) return ROOT_TYPE;
  const rest = defKey.replace(/^Relaton_(?:Bib|Ietf)_/, "").replace(/^Relaton_/, "");
  const name = rest
    .split("_")
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join("");
  return name || "Type";
}

function refName(ref: string): string | null {
  const match = /^#\/\$defs\/(.+)$/.exec(ref);
  return match ? modelTypeName(match[1]!) : null;
}

/** The field a schema property becomes. */
function fieldOf(name: string, prop: JsonSchemaNode): ModelField {
  const type = Array.isArray(prop.type) ? prop.type : prop.type ? [prop.type] : [];
  const base = type.find((t) => t !== "null") ?? (prop.properties ? "object" : undefined);

  if (prop.$ref) {
    const object = refName(prop.$ref);
    if (object) return { name, type: object, kind: "object", object, list: false };
    return { name, type: "JSON", kind: "json", list: false };
  }
  if (base === "array") {
    const item = prop.items ? fieldOf(name, prop.items) : { name, type: "JSON", kind: "json" as const, list: false };
    return { ...item, name, type: `[${item.type}]`, list: true };
  }
  if (base === "object" || prop.properties) {
    // An inline object (the relaton schema uses $refs only): keep it lossless.
    return { name, type: "JSON", kind: "json", list: false };
  }
  if (prop.enum && prop.enum.length > 0) {
    return { name, type: "String", kind: "scalar", scalar: "String", list: false, enumValues: prop.enum };
  }
  const scalar: ScalarKind | null = base === "string" ? "String"
    : base === "boolean" ? "Boolean"
    : base === "integer" ? "Int"
    : base === "number" ? "Float"
    : null;
  if (scalar) {
    return { name, type: scalar, kind: "scalar", scalar, list: false, ...(prop.pattern ? { pattern: prop.pattern } : {}) };
  }
  return { name, type: "JSON", kind: "json", list: false };
}

function assertNoCollision(names: Map<string, string>, name: string, def: string): void {
  const existing = names.get(name);
  if (existing && existing !== def) {
    throw new Error(`graphql model: schema definitions ${existing} and ${def} both derive the type name ${name}`);
  }
  names.set(name, def);
}

/**
 * Build the GraphQL view of the model schema: one object type per `$defs`
 * entry, its fields the declared properties with their declared types.
 */
export function buildModelGraphql(schema: JsonSchemaDoc = bibItemSchema as unknown as JsonSchemaDoc): ModelGraphql {
  const defs = schema.$defs ?? {};
  const names = new Map<string, string>();
  const types: ModelType[] = [];

  for (const [defKey, node] of Object.entries(defs)) {
    const name = modelTypeName(defKey);
    assertNoCollision(names, name, defKey);
    const fields = Object.entries(node.properties ?? {}).map(([fieldName, prop]) => fieldOf(fieldName, prop));
    // `unmodeled` is the lossless escape hatch on every model type; a schema
    // declaring a property of that name would collide.
    if (fields.some((field) => field.name === "unmodeled")) {
      throw new Error(`graphql model: ${defKey} declares a property named unmodeled`);
    }
    types.push({ name, def: defKey, fields });
  }

  const root = types.find((type) => type.name === ROOT_TYPE);
  if (!root) throw new Error(`graphql model: the model schema has no ${ROOT_DEF} definition`);

  return { types, root };
}

// --- the generic resolution policy -----------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Does a stored value have the shape the field's declared type describes? */
function shapeMatches(field: ModelField, value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (field.list) {
    return Array.isArray(value) ? value.every((item) => shapeMatches({ ...field, list: false }, item)) : shapeMatches({ ...field, list: false }, value);
  }
  switch (field.kind) {
    case "object":
      return isPlainObject(value);
    case "json":
      return true;
    case "scalar":
      if (field.scalar === "String") return typeof value === "string";
      if (field.scalar === "Boolean") return typeof value === "boolean";
      return typeof value === "number";
  }
}

/**
 * The value a typed field presents: the stored value when its shape matches
 * the declared type (a single value at a list field wrapped as its one-element
 * list), else null — the raw value then appears in the parent's `unmodeled`.
 */
export function modeledValue(field: ModelField, raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;
  if (!shapeMatches(field, raw)) return null;
  if (!field.list) return raw;
  return Array.isArray(raw) ? raw : [raw];
}

/** The stored properties of `parent` that this type does not faithfully present. */
export function unmodeledOf(type: ModelType, parent: unknown): Record<string, unknown> | null {
  if (!isPlainObject(parent)) return null;
  const declared = new Map(type.fields.map((field) => [field.name, field]));
  const extra: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(parent)) {
    const field = declared.get(key);
    if (!field || !shapeMatches(field, value)) {
      extra[key] = value;
      count += 1;
    }
  }
  return count ? extra : null;
}

/** The declared field of a type by name, or null. */
export function fieldOfType(type: ModelType, name: string): ModelField | null {
  return type.fields.find((field) => field.name === name) ?? null;
}
