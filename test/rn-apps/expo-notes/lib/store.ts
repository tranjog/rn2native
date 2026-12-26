import { create } from "zustand";

export const useNotes = create<{ notes: string[] }>()(() => ({ notes: [] }));
export const useSettings = create(() => ({ dark: false }));
