import { create } from "zustand";

/** Lets another app ask the Knowledge Base window to open a specific article (e.g. a
 * ticket hint's "Open article" link). The KB app consumes and clears the request. */
interface KbFocusState {
  articleId: string | null;
  focusArticle: (articleId: string) => void;
  clear: () => void;
}

export const useKbFocusStore = create<KbFocusState>((set) => ({
  articleId: null,
  focusArticle: (articleId) => set({ articleId }),
  clear: () => set({ articleId: null }),
}));
