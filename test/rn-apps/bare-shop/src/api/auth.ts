import { api } from "./client";
import { storage, KEYS } from "../storage";

export async function signIn(email: string, password: string) {
  const { data } = await api.post("/auth/login", { email, password });
  storage.set("auth_token", data.token);
  storage.set(KEYS.refresh, data.refreshToken);
  storage.set("last_screen", "Home");
  return data.user;
}
