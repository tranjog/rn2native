import { createNativeStackNavigator } from "@react-navigation/native-stack";
import { Feed } from "./Feed";
import { Login } from "./Login";

const useIsSignedIn = () => true;
const useIsSignedOut = () => false;

export const RootStack = createNativeStackNavigator({
  groups: {
    LoggedIn: { if: useIsSignedIn, screens: { Feed } },
    LoggedOut: { if: useIsSignedOut, screens: { Login } },
  },
});
