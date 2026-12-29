import type { UiElementRole } from "@taolito/lukit-plugin-sdk";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ToolKind =
  | "select"
  | "rect"
  | "ellipse"
  | "arrow"
  | "line"
  | "pen"
  | "highlighter"
  | "text"
  | "step"
  | "mosaic"
  | "blur";

export type OverlayPhase =
  | "idle"
  | "selecting"
  | "selected"
  | "moving"
  | "resizing"
  | "drawing"
  | "anno-move"
  | "anno-resize"
  | "anno-rotate";

export interface Annotation {
  id: string;
  kind: Exclude<ToolKind, "select">;
  color: string;
  strokeWidth: number;
  fontSize?: number;
  rotation: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  points?: Array<{ x: number; y: number }>;
  text?: string;
  textW?: number;
  textH?: number;
  stepNum?: number;
}

export interface SnapCandidate {
  rect: Rect;
  label: string;
  priority: number;
  source: "uia" | "visual" | "window" | "monitor";
  role?: UiElementRole;
  parentIdx?: number;
  windowIdx?: number;
  semanticTier?: number;
  liveVerified?: boolean;
}

export const COLORS = ["#ff4d4f", "#fbbf24", "#22c55e", "#3aa0ff", "#a855f7", "#ffffff", "#111827"];

export const CURSOR_ROTATE =
  `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='22' height='22' viewBox='0 0 24 24' fill='none' stroke='%23ffffff' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 12a9 9 0 1 1-2.64-6.36' stroke='%23000000' stroke-width='4'/%3E%3Cpath d='M21 12a9 9 0 1 1-2.64-6.36'/%3E%3Cpolyline points='21 3 21 9 15 9' stroke='%23000000' stroke-width='4'/%3E%3Cpolyline points='21 3 21 9 15 9'/%3E%3C/svg%3E") 11 11, grab`;

export const MAX_HISTORY = 80;

export const IGNORED_WINDOW_TITLES = new Set([
  "program manager",
  "windows input experience",
  "default ime",
  "msctfime ui",
  "microsoft text input application",
  "nvidia geforce overlay",
  "windows shell experience host",
  "task switching",
  "popuphost",
  "search",
  "start",
]);

export const IGNORED_PROCESS_NAMES = new Set([
  "textinputhost.exe",
  "shellexperiencehost.exe",
  "startmenuexperiencehost.exe",
  "searchhost.exe",
  "nvidia share.exe",
  "wallpaper32.exe",
  "wallpaper64.exe",
]);
