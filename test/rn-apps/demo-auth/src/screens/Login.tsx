import { Pressable, TextInput, View } from "react-native";
import { useSession } from "../context/Session";

export function Login() {
  const { userEmail, setUserEmail, setSessionToken } = useSession();

  function logIn() {
    if (!userEmail) return;
    // Any token works: the demo has no server.
    setSessionToken(String(Date.now()));
  }

  return (
    <View testID="login.screen">
      <TextInput testID="login.email" value={userEmail} onChangeText={setUserEmail} />
      <Pressable testID="login.submit" onPress={logIn} />
    </View>
  );
}
