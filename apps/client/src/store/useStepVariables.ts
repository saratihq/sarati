"use client";

import { create } from "zustand";
import type { Variable } from "@/api/variables";

/** The variables the steps of the workflow in the editor can read; null while nobody knows them. */
export const useStepVariables = create<{ variables: Variable[] | null }>(() => ({ variables: null }));
