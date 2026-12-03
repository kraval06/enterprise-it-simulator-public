import { create } from "zustand";

/** Desktop-level simulation dialogs (they outlive the Start menu, which unmounts). */
interface SessionUiState {
  endSessionOpen: boolean;
  pickerOpen: boolean;
  changePasswordOpen: boolean;
  setEndSessionOpen: (open: boolean) => void;
  setPickerOpen: (open: boolean) => void;
  setChangePasswordOpen: (open: boolean) => void;
}

export const useSessionUiStore = create<SessionUiState>((set) => ({
  endSessionOpen: false,
  pickerOpen: false,
  changePasswordOpen: false,
  setEndSessionOpen: (endSessionOpen) => set({ endSessionOpen }),
  setPickerOpen: (pickerOpen) => set({ pickerOpen }),
  setChangePasswordOpen: (changePasswordOpen) => set({ changePasswordOpen }),
}));
