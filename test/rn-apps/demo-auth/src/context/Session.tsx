import { createContext, useContext } from "react";
import { useMMKVString } from "react-native-mmkv";

// A demo app's session: no server, the token is whatever the login screen stores.
const SessionContext = createContext(null);

export function SessionProvider({ children }) {
  const [sessionToken, setSessionToken] = useMMKVString("Session.token");
  const [userEmail, setUserEmail] = useMMKVString("Session.email");
  const [theme, setTheme] = useMMKVString("Settings.theme");
  const value = { signedIn: !!sessionToken, sessionToken, setSessionToken, userEmail, setUserEmail, theme, setTheme };
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export const useSession = () => useContext(SessionContext);
