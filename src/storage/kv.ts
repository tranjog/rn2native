// The RN app's key-value storage as rn2native reads and seeds it, whatever the library.

/** One stored value. AsyncStorage holds strings only; MMKV also numbers and bytes (base64). */
export type Value =
  | { type: "string"; value: string }
  | { type: "varint"; value: number }
  | { type: "double"; value: number }
  | { type: "bytes"; value: string };

/** One store: key → value. */
export type Store = Record<string, Value>;

/**
 * `rn2native storage dump` output, and the fixtures `rn2native storage seed` writes back:
 * every store the app keeps, by name (an MMKV instance id, `default` for AsyncStorage's default
 * export, or a v3 `createAsyncStorage` name).
 */
export type StorageDump = { schema: "rn2native-storage/1"; kind: StoreKind; stores: Record<string, Store> };

export type StoreKind = "mmkv" | "async-storage";

/** Strings as stored values. */
export const strings = (entries: Record<string, string>): Store => Object.fromEntries(Object.entries(entries).map(([key, value]) => [key, { type: "string", value }]));

/** A store whose every value must be a string (AsyncStorage): key → text. */
export const asStrings = (store: Store, what: string): Record<string, string> =>
  Object.fromEntries(
    Object.entries(store).map(([key, value]) => {
      if (value.type !== "string") throw new Error(`${what}: "${key}" is ${value.type}; AsyncStorage stores strings only`);
      return [key, value.value];
    }),
  );
