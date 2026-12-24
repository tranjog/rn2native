export type Config = { injected: string[]; values: Record<string, string | number> };

export type Tokens = {
  colors: Record<string, { r: number; g: number; b: number; a: number; source: string }>;
  fonts: Record<string, string>;
  sizing: Record<string, number>;
};

export type TestIds = {
  ids: Record<string, Record<string, string>>;
  listItems: Record<string, { contentId: string; pattern: string }>;
};

export type Strings = { strings: Record<string, { value: string; sources: string[] }> };

export type AssetManifest = {
  assets: Record<string, { file: string; kind: "images" | "videos" | "fonts" | "sounds"; sha256: string }>;
};

export const INJECTED_ENV = (key: string): string => `MM_${key.toUpperCase()}`;

/** Groups list-item patterns under their test-ID group: `Group_Base` → [Group, Base]. */
/** shared/test-ids/native-test-ids.json: native elements with no RN counterpart that flows touch. */
export type NativeTestIds = { ids: Record<string, Record<string, string>> };

/** RN's exported ids with the native-only ones merged in; a group or id both have is an error. */
export const withNativeIds = (rn: TestIds, native: NativeTestIds): TestIds => {
  const taken = new Set(Object.values(rn.ids).flatMap((group) => Object.values(group)));
  const ids = { ...rn.ids };
  for (const [group, members] of Object.entries(native.ids)) {
    if (group in rn.ids) throw new Error(`native-test-ids: group ${group} is also in test-ids.json`);
    for (const id of Object.values(members)) {
      if (taken.has(id)) throw new Error(`native-test-ids: ${id} is also in test-ids.json`);
    }
    ids[group] = members;
  }
  return { ...rn, ids };
};

export const listItemsByGroup = (ids: TestIds): Map<string, [string, string][]> => {
  const groups = new Map<string, [string, string][]>();
  for (const [name, { pattern }] of Object.entries(ids.listItems)) {
    const [group, ...base] = name.split("_");
    if (!base.length || !pattern.endsWith("<contentId>")) throw new Error(`listItems: unexpected ${name}`);
    groups.set(group, [...(groups.get(group) ?? []), [base.join("_"), pattern.replace("<contentId>", "")]]);
  }
  return groups;
};

/** Splits `group.key` string keys. */
export const stringGroups = (strings: Strings): Map<string, [string, string][]> => {
  const groups = new Map<string, [string, string][]>();
  for (const [key, { value }] of Object.entries(strings.strings)) {
    const dot = key.lastIndexOf(".");
    const group = key.slice(0, dot);
    groups.set(group, [...(groups.get(group) ?? []), [key, value]]);
  }
  return groups;
};
