import type { Point } from "./desktop-gestures";

export const defaultKeys = ["cmd+w", "cmd+shift+4", "escape", "tab", "ctrl+c", "cmd+tab", "return", "delete", "left", "up", "down", "right", "cmd+a", "cmd+c", "cmd+v", "cmd+z"];
export const modifiers = ["cmd", "ctrl", "alt", "shift"];
const labels: Record<string,string> = { cmd: "⌘", ctrl: "⌃", alt: "⌥", shift: "⇧", escape: "Esc", tab: "Tab", return: "↵", delete: "⌫", left: "←", up: "↑", down: "↓", right: "→" };
export const keyLabel = (key: string) => key.split("+").map(part => labels[part] ?? part.toUpperCase()).join(" ");
export const baseKeys = [...defaultKeys.slice(2, 4), ...defaultKeys.slice(6, 12), "space", "home", "end", "pageup", "pagedown",
  ...Array.from({ length: 12 }, (_, i) => "f" + (i + 1)), ..."abcdefghijklmnopqrstuvwxyz0123456789-=[];',./"];
export function shortcutOrder(raw: string | null) {
  if (!raw) return defaultKeys;
  try {
    const keys: unknown = JSON.parse(raw);
    if (Array.isArray(keys) && keys.length > 0 && keys.length <= 32 && new Set(keys).size === keys.length &&
      keys.every(key => {
        if (typeof key !== "string") return false;
        const parts = key.split("+");
        return baseKeys.includes(parts.pop() ?? "") && parts.every(part => modifiers.includes(part)) && new Set(parts).size === parts.length;
      })) return keys as string[];
  } catch { /* Ignore invalid stored preferences. */ }
  return defaultKeys;
}

export function systemGesture(start: Point[], end: Point[]): string | undefined {
  if (start.length !== end.length || !start.length) return;
  const mean = (points: Point[]) => ({
    x: points.reduce((sum, p) => sum + p.x, 0) / points.length,
    y: points.reduce((sum, p) => sum + p.y, 0) / points.length,
  });
  const a = mean(start), b = mean(end);
  const radius = (points: Point[], middle: Point) =>
    points.reduce((sum, p) => sum + Math.hypot(p.x - middle.x, p.y - middle.y), 0) / points.length;
  const spread = radius(end, b) - radius(start, a);
  const x = b.x - a.x, y = b.y - a.y;
  if (Math.abs(spread) >= 24 && Math.abs(spread) > Math.hypot(x, y)) return spread > 0 ? "f11" : "f4";
  if (Math.max(Math.abs(x), Math.abs(y)) < 44) return;
  if (Math.abs(x) > Math.abs(y) * 1.3) {
    if (start.length === 2) return x < 0 ? "cmd+rightbracket" : "cmd+leftbracket";
    return x < 0 ? "ctrl+right" : "ctrl+left";
  }
  if (Math.abs(y) > Math.abs(x) * 1.3) return y < 0 ? "ctrl+up" : "ctrl+down";
  return undefined;
}

export function displayScale(width: number, height: number, ratio: number, pixels: number, density: number, fill: boolean) {
  const fitted = Math.min(width, height * ratio);
  if (!fitted) return 1;
  return (fill ? Math.max(width, height * ratio) : pixels / density) / fitted;
}


export const computerKeyboard = {
  abc: ["1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm"].map(row => [...row]),
  symbols: ["!@#$%^&*()", "-_=+[]{}|", ";:'\",.<>/?"].map(row => [...row]),
  function: [["f1","f2","f3","f4","f5","f6"],["f7","f8","f9","f10","f11","f12"],["home","end","pageup","pagedown","return"]],
};
