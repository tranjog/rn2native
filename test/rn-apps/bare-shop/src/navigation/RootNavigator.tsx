import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { useSelector } from "react-redux";

import { MainTabs } from "./MainTabs";
import { Routes } from "./routes";
import { SignInScreen } from "../screens/SignIn";
import WelcomeScreen from "../screens/Welcome";

const Stack = createNativeStackNavigator();

export function RootNavigator() {
  const isSignedIn = useSelector((state: { auth: { token: string | null } }) => state.auth.token !== null);
  return (
    <Stack.Navigator>
      {isSignedIn ? (
        <Stack.Screen name={Routes.Main} component={MainTabs} />
      ) : (
        <>
          <Stack.Screen name={Routes.Welcome} component={WelcomeScreen} />
          <Stack.Screen name={Routes.SignIn} component={SignInScreen} />
        </>
      )}
    </Stack.Navigator>
  );
}
