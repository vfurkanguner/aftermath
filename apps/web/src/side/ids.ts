/** The element ids the toggles' `aria-controls` point at. */
export const SIDEBAR_ID = "sidebar";
export const SIDE_PANEL_ID = "side-panel";

/** Stacking of the side surfaces: the overlaid column above the dock, the toggles above both. */
export const Z_SIDE_PANEL_CLASS = "z-20";
export const Z_SIDE_TOGGLE_CLASS = "z-30";
export const SIDE_TABPANEL_ID = "side-panel-tabpanel";
/** A column tab's element id: the tabpanel is labelled by the selected one. */
export const sideTabElementId = (tabId: string): string => `side-tab-${tabId}`;
