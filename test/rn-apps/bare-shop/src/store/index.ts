import { configureStore, createSlice } from "@reduxjs/toolkit";

const auth = createSlice({ name: "auth", initialState: { token: null as string | null }, reducers: {} });
const cart = createSlice({ name: "cart", initialState: { items: [] as string[] }, reducers: {} });

export const store = configureStore({ reducer: { auth: auth.reducer, cart: cart.reducer } });
