import { ApolloClient, InMemoryCache } from "@apollo/client";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { SIGN_IN } from "./operations";

export const client = new ApolloClient({ uri: "https://api.example.dev/graphql", cache: new InMemoryCache() });

export async function signIn(email, password) {
  const { data } = await client.mutate({ mutation: SIGN_IN, variables: { email, password } });
  await AsyncStorage.setItem("session_token", data.signIn.token);
  await SecureStore.setItemAsync("refresh_token", data.signIn.refresh);
}
