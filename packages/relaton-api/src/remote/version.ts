// The identity of the relaton-ts build that parses and serializes remote
// items. A serialization or validation change in the package must invalidate
// the entries it produced, so its version is part of every entry's grammar
// hash (`store.grammarHashOf`).
import { version } from "relaton/package.json";

export const RELATON_TS_VERSION: string = version;
