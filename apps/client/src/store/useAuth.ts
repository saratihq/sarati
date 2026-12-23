"use client";

import { create } from "zustand";
import * as api from "@/api/client";
import { askAgain } from "@/lib/askAgain";

export interface AuthUser {
  id: string;
  email: string;
  name: string;
}

// The service owns the session lifecycle; this store holds only the signed-in account's profile.
interface AuthState {
  user: AuthUser | null;
  /** A load somebody asked for is under way, not one asked again by itself. */
  isProfileLoading: boolean;

  /** Never rejects; without a profile, one that failed is asked again by itself. */
  loadMe: () => Promise<void>;
  clearProfile: () => void;
}

const again = askAgain(() => {
  if (!useAuth.getState().user) void load();
});

async function load(): Promise<void> {
  try {
    const { user } = await api.authMe();
    useAuth.setState({ user });
  } catch (e) {
    // A failure never erases a profile another load already set.
    again.later(e);
  }
}

export const useAuth = create<AuthState>((set) => ({
  user: null,
  isProfileLoading: false,

  loadMe: async () => {
    again.stop();
    set({ isProfileLoading: true });
    await load();
    set({ isProfileLoading: false });
  },

  clearProfile: () => {
    again.stop();
    set({ user: null, isProfileLoading: false });
  },
}));
