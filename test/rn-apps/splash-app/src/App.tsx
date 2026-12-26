import { createStackNavigator } from "@react-navigation/stack";
import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";
import { useEffect } from "react";
import { Pressable, View } from "react-native";

const Stack = createStackNavigator();
const Tabs = createBottomTabNavigator();

function Splash({ navigation }) {
  const session = useStoredSession();
  useEffect(() => {
    if (session?.token) {
      navigation.replace("Main");
    }
  }, []);
  return (
    <View testID="splash.screen">
      <Pressable testID="splash.login" onPress={() => navigation.navigate("Login")} />
    </View>
  );
}

const Feed = () => <View testID="feed.screen" />;
const Profile = () => <View testID="profile.screen" />;
const Login = () => <View testID="login.screen" />;

function Main() {
  return (
    <Tabs.Navigator>
      <Tabs.Screen name="Feed" component={Feed} />
      <Tabs.Screen name="Profile" component={Profile} />
    </Tabs.Navigator>
  );
}

export default function App() {
  return (
    <Stack.Navigator initialRouteName="Splash">
      <Stack.Screen name="Login" component={Login} />
      <Stack.Screen name="Splash" component={Splash} />
      <Stack.Screen name="Main" component={Main} />
    </Stack.Navigator>
  );
}

const useStoredSession = () => null;
