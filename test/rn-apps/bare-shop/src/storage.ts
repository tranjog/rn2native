import { MMKV } from "react-native-mmkv";

export const storage = new MMKV();
export const KEYS = { refresh: "refresh_token" } as const;
