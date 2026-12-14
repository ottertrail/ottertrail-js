/** A value that JSON can hold. */
export type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

/** A JSON object, as each answer of the API is. */
export interface JsonObject {
  [key: string]: JsonValue;
}
