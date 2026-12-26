import { api } from "./client";

export const products = () => api.get("/v1/products");
export const product = (id: string) => api.get(`/v1/products/${id}`);
export const addToCart = (id: string) => api.post(`/v1/carts/current/items`, { id });
export const categories = () => fetch(`${process.env.API_URL}/v1/categories?all=1`);
