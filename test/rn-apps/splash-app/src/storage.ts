import AsyncStorage from "@react-native-async-storage/async-storage";

export const storage = {
  async save(key: string, value: string) {
    await AsyncStorage.setItem(key, value);
  },
};

export const rememberSession = (jwt: string) => storage.save("jwt", jwt);
export const rememberTheme = (theme: string) => storage.save("theme", theme);
