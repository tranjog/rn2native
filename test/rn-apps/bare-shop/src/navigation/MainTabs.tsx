import { createBottomTabNavigator } from "@react-navigation/bottom-tabs";

import { Routes } from "./routes";
import { CartScreen } from "../screens/Cart";
import { HomeScreen } from "../screens/Home";

const Tabs = createBottomTabNavigator();

export const MainTabs = () => (
  <Tabs.Navigator initialRouteName={Routes.Home}>
    <Tabs.Screen name={Routes.Cart} component={CartScreen} />
    <Tabs.Screen name={Routes.Home} component={HomeScreen} />
  </Tabs.Navigator>
);
