"use client";

import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { defaultStorage } from "@multica/core/platform";
import { CameraFrames, desktopFrame, fit, moveCamera, type Camera, type DesktopGestures, type Point } from "@multica/core/runtimes/desktop-gestures";
import { computerKeyboard, defaultKeys, keyLabel, modifiers, shortcutOrder, baseKeys } from "@multica/core/runtimes/desktop-tools";
import { Bot, ChevronLeft, ChevronRight, Ellipsis, Keyboard, MousePointer2, Smartphone, X } from "@multica/ui/icons";
import { Checkbox } from "@multica/ui/components/ui/checkbox";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../../../i18n";
import { MirrorLiveInput } from "./mirror-live-input";
import { DeckTouch } from "./mirror-deck-touch";
import { DeckShare, type AgentTarget, type DeckSend } from "./mirror-deck-share";

function cursorTransform(frame: ReturnType<typeof desktopFrame>, point: Point) {
  return `translate3d(${frame.x + point.x * frame.width - 6}px, ${frame.y + point.y * frame.height - 6}px, 0)`;
}

type Panel = "pad" | "keyboard";
type Sheet = "options" | "keys" | "agent" | "transfer";
const tile = "flex min-h-9 min-w-0 flex-1 items-center justify-center rounded-lg bg-background px-1 text-caption font-medium hover:bg-accent active:bg-accent disabled:opacity-40 aria-pressed:bg-primary aria-pressed:text-primary-foreground";
const settingRow = "flex min-h-11 items-center gap-3 px-1 py-1 text-body";

export function MirrorDeck({ inputHandle, children, enabled, controlling, account, platform, target, send, finishMotion, canCoast, upload, agent, options, exit, viewport, change, ratio, task = false, onModeChange }: {
  inputHandle?: React.RefObject<(() => void) | null>; children: ReactNode; enabled: boolean; controlling: boolean; account: string; platform?: string; target: string;
  send: DeckSend; finishMotion?: () => void; canCoast?: () => boolean; upload: boolean; agent?: AgentTarget;
  options?: ReactNode | ((close: () => void) => ReactNode);
  exit?: () => void;
  viewport: Camera; change: (next: Camera) => void; ratio: number; task?: boolean;
  onModeChange?: (mode: { readonly wide: boolean; readonly roomy: boolean }) => void;
}) {
  const { t } = useT("runtimes");
  const [area, setArea] = useState({ width: 0, height: 0 });
  const [layout, setLayout] = useState({ wide: true, roomy: true });
  const wide = layout.wide;
  const [tab, setTab] = useState<"quick" | "launch" | "toolbox">("toolbox");
  const [toolsHidden, setToolsHidden] = useState(false);
  const hideRails = wide && toolsHidden;
  const [panel, setPanel] = useState<Panel>("pad");
  const [sheet, setSheet] = useState<Sheet>();
  const [file, setFile] = useState<File>();
  const [directChoice, setDirect] = useState<boolean>();
  const direct = directChoice ?? !wide;
  const field = useRef<HTMLInputElement>(null);
  const focusEpoch = useRef(0);
  const [assist, setAssist] = useState<"hold" | "once">();
  const [locked, setLocked] = useState<Point>();
  const [previousControl, setPreviousControl] = useState(controlling);
  const [folded, setFolded] = useState(false);
  const [fold, setFold] = useState(true);
  const [threeDrag, setThreeDrag] = useState(true);
  const [naturalScroll, setNaturalScroll] = useState(true);
  const [helper, setHelper] = useState(true);
  const [computer, setComputer] = useState(false);
  const [page, setPage] = useState<keyof typeof computerKeyboard>("abc");
  const [mods, setMods] = useState<string[]>([]);
  const [compose, setCompose] = useState(false);
  const [base, setBase] = useState("");
  const [failed, setFailed] = useState(false);
  const pointer = useRef<Point>({ x: 0.5, y: 0.5 });
  const cursor = useRef<HTMLSpanElement>(null);
  const hideCursor = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const activeGestures = useRef<DesktopGestures | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const held = useRef(0);
  const mac = platform === "macos" || platform === "darwin";
  const key = "desktop.keys." + account + "." + platform;
  const [saved, setSaved] = useState<{ key: string; keys: string[] }>();
  const keys = saved?.key === key ? saved.keys : shortcutOrder(defaultStorage.getItem(key));
  const availableKeys = mac ? keys : keys.filter(k => !k.includes("cmd"));
  const [editing, setEditing] = useState(defaultKeys);
  const [dragged, setDragged] = useState<number>();
  if (sheet === "agent" && !agent) setSheet(undefined);
  if (previousControl !== controlling) {
    setPreviousControl(controlling);
    setPanel("pad"); setDirect(undefined); setSheet(undefined); setFile(undefined); setAssist(undefined);
    setToolsHidden(false);
    setLocked(undefined); setMods([]); setBase("");
  }
  const press = (value: string) => { if (controlling) void send({ action: "press", key: value }); };
  const open = (next: Panel) => {
    if (next !== "keyboard") field.current?.blur();
    setToolsHidden(false);
    setPanel(next); setSheet(undefined); setMods([]); setBase(""); setLocked(undefined); setFolded(false); setAssist(undefined);
    if (next === "pad" && wide) setDirect(false);
  };
  const close = () => { setMods([]); setBase(""); setSheet(undefined); setFile(undefined); setFailed(false); };
  const showSheet = (next: Sheet) => {
    field.current?.blur();
    setPanel("pad"); setAssist(undefined); setLocked(undefined); setMods([]); setBase("");
    if (next === "options") setTab("toolbox");
    setSheet(next);
  };
  const edit = () => { setEditing(keys); showSheet("keys"); };
  const pick = (photo: boolean) => {
    if (!picker.current) return;
    picker.current.accept = photo ? "image/*" : "";
    picker.current.value = "";
    picker.current.click();
  };
  useLayoutEffect(() => { onModeChange?.(layout); }, [layout, onModeChange]);
  useLayoutEffect(() => {
    if (!enabled || !root.current || !screen.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (entry.target === root.current) {
          const next = { wide: width > height, roomy: width >= 640 && height >= 420 };
          setLayout(prev => prev.wide === next.wide && prev.roomy === next.roomy ? prev : next);
        }
        else setArea({ width, height });
      }
    });
    observer.observe(root.current); observer.observe(screen.current);
    return () => observer.disconnect();
  }, [enabled]);
  const { x, y, zoom } = viewport;
  const frame = useMemo(() => desktopFrame(area.width, area.height, ratio || 16/9, { x, y, zoom }),
    [area, ratio, x, y, zoom]);
  const persistentCursor = !wide && !direct;
  // Move just the overlay during a swipe. Waiting for a React render of the
  // whole keyboard and video deck makes the local marker trail the finger.
  const movePointer = (point: Point) => {
    pointer.current = point;
    const node = cursor.current;
    if (!node) return;
    node.style.transform = cursorTransform(frame, point);
    node.hidden = false;
    clearTimeout(hideCursor.current);
    if (!persistentCursor) hideCursor.current = setTimeout(() => { node.hidden = true; }, 500);
  };
  useLayoutEffect(() => {
    const node = cursor.current;
    if (node) {
      node.hidden = !persistentCursor;
      node.style.transform = cursorTransform(frame, pointer.current);
    }
    return () => clearTimeout(hideCursor.current);
  }, [enabled, controlling, persistentCursor, panel, sheet, frame]);
  const changeRef = useRef(change);
  useLayoutEffect(() => { changeRef.current = change; });
  const [frames] = useState(() => new CameraFrames(next => changeRef.current(next)));
  useLayoutEffect(() => { frames.rendered(viewport); });
  const navigate = (from: Point, to: Point, factor: number) =>
    frames.push(viewport, old => moveCamera(area, ratio, old, from, to, factor));
  const navigation = useRef(navigate);
  useLayoutEffect(() => { navigation.current = navigate; });
  useLayoutEffect(() => {
    const node = screen.current;
    if (!node || !enabled) return;
    const wheel = (event: WheelEvent) => {
      if ((!event.ctrlKey && !event.metaKey) || !(event.target instanceof HTMLVideoElement)) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = node.getBoundingClientRect();
      const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      navigation.current(point, point, Math.exp(-Math.max(-60, Math.min(60, event.deltaY * unit)) * 0.009));
    };
    node.addEventListener("wheel", wheel, { passive: false, capture: true });
    return () => { node.removeEventListener("wheel", wheel, true); frames.cancel(); };
  }, [enabled, frames, area, ratio]);
  useLayoutEffect(() => () => { focusEpoch.current++; }, [panel, sheet, enabled, controlling]);
  const focusInput = () => {
    if (!enabled || !controlling || sheet) return;
    if (window.matchMedia?.("(pointer: coarse)").matches) open("keyboard");
    setComputer(false);
    field.current?.focus({ preventScroll: true });
  };
  useImperativeHandle(inputHandle, () => focusInput);
  const forward: DeckSend = async event => {
    const epoch = ++focusEpoch.current;
    const result = await send(event);
    if (result?.textTarget && focusEpoch.current === epoch) focusInput();
    return result;
  };
  const actions = {
    frame, mac, threeDrag, naturalScroll, panPreview: viewport.zoom > 1.04, locked, unlock: () => setLocked(undefined), assist: !!assist,
    consumed: () => setAssist(value => value === "hold" ? value : undefined),
    zoomed: () => {
      const zoom = (frames.flush() ?? viewport).zoom;
      if (zoom <= 1.04) setFolded(false);
      else if (!wide && fold) setFolded(true);
    },
    haptic: () => {}, pointer: () => pointer.current, move: movePointer,
    send: forward, finishMotion, canCoast, navigate, resetZoom: (p: Point) => viewport.zoom > 1 ? change(fit) : navigate(p,p,2),
  };
  const menu = (label: string, icon: typeof MousePointer2, action: () => void, selected = false, disabled = false) => {
    const Icon = icon;
    return <button type="button" className="flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-lg text-micro hover:bg-accent disabled:opacity-40 aria-pressed:bg-primary/10 aria-pressed:text-primary"
      aria-pressed={selected} disabled={disabled} onClick={action}><Icon className="size-4" /><span className="max-w-full truncate">{label}</span></button>;
  };
  const gesture = helper && mac && controlling && <button type="button" className="flex min-h-11 min-w-0 flex-1 touch-none flex-col items-center justify-center rounded-lg text-micro aria-pressed:bg-primary/15"
    aria-pressed={!!assist} onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); held.current = Date.now(); setAssist(assist ? undefined : "hold"); }}
    onPointerUp={() => setAssist(value => value && Date.now()-held.current < 320 ? "once" : undefined)}
    onPointerCancel={() => setAssist(undefined)} onClick={e => { if (!e.detail) setAssist(old => old ? undefined : "once"); }}>
    <MousePointer2 className="size-4" /><span className="max-w-full truncate">{t($ => $.desktop_deck.gesture)}</span></button>;
  const rail = <div role="group" aria-label={t($ => $.desktop_deck.remote)}
    className={wide ? "flex w-16 shrink-0 flex-col overflow-y-auto p-1" : "flex h-14 shrink-0 border-t p-1"}>
    {wide && <Button size="icon" variant="ghost" className="size-11 shrink-0 self-center"
      aria-label={t($ => $.desktop_deck.hide_tools)} onClick={() => {
        field.current?.blur();
        setPanel("pad"); setAssist(undefined); setLocked(undefined); setToolsHidden(true);
      }}><ChevronRight /></Button>}
    {menu(t($ => $.desktop_deck.pad), MousePointer2, () => open("pad"), panel === "pad")}
    {menu(t($ => $.desktop_deck.keyboard), Keyboard, () => { open("keyboard"); setComputer(false); field.current?.focus({ preventScroll: true }); }, panel === "keyboard", !controlling)}
    {agent && menu(t($ => $.desktop_deck.agent), Bot, () => showSheet("agent"), sheet === "agent")}
    {menu(t($ => $.desktop_deck.more), Ellipsis, () => showSheet("options"), sheet === "options")}
    {wide && menu(t($ => direct ? $.desktop_deck.touch : $.desktop_deck.mouse), Smartphone, () => setDirect(!direct), direct, !controlling)}
  </div>;
  const strip = <div className={wide ? "flex w-14 shrink-0 flex-col gap-1 overflow-y-auto p-1" : "flex h-12 shrink-0 gap-1 p-1"}>
    {availableKeys.slice(0, wide ? 6 : 4).map(k => <button type="button" key={k} className={tile}
      onClick={() => press(k)}>{k === "cmd+shift+4" ? t($ => $.desktop_deck.shot) : keyLabel(k)}</button>)}
    <button type="button" aria-label={t($ => $.desktop_deck.keys)} className={tile} onClick={edit}>•••</button>
    {wide && gesture}
    {!wide && controlling && <button type="button" className={tile} onClick={() => setDirect(!direct)}>
      {t($ => direct ? $.desktop_deck.touch : $.desktop_deck.mouse)}
    </button>}
  </div>;
  const keycap = (k: string) => <button key={k} type="button" className={tile} aria-pressed={mods.includes(k) || base === k} onClick={() => {
    if (modifiers.includes(k)) setMods(old => old.includes(k) ? old.filter(item => item !== k) : [...old, k]);
    else if (compose) setBase(k);
    else { press([...mods,k].join("+")); setMods([]); }
  }}>{keyLabel(k)}</button>;
  const keyboard = <div className={`flex flex-col gap-1 overflow-auto p-2 ${wide ? "max-h-[48dvh] shrink-0" : "min-h-0 flex-1"}`}>
    <div className="flex gap-1">
      <button className={tile} aria-pressed={!computer} onClick={() => { setComputer(false); setMods([]); setBase(""); field.current?.focus({ preventScroll: true }); }}>{t($ => $.desktop_deck.ime)}</button>
      <button className={tile} aria-pressed={computer} onClick={() => setComputer(true)}>{t($ => $.desktop_deck.computer)}</button>
      <Button variant="ghost" size="icon-sm" aria-label={t($ => $.desktop_deck.back)} onClick={() => open("pad")}><X /></Button>
    </div>
    {computer ? <>
      <div className="flex gap-1"><button className={tile} aria-pressed={compose} onClick={() => { setCompose(!compose); setMods([]); setBase(""); }}>{t($ => $.desktop_deck.combo)}</button>
        {modifiers.map(keycap)}
        {compose && base && <Button onClick={() => { press([...mods,base].join("+")); setMods([]); setBase(""); }}>{keyLabel([...mods,base].join("+"))}</Button>}
      </div>
      <div className="flex gap-1">{keycap("escape")}{keycap("tab")}{(["abc","symbols","function"] as const).map(k =>
        <button className={tile} key={k} aria-pressed={page === k} onClick={() => setPage(k)}>{t($ => $.desktop_deck[k])}</button>)}{keycap("delete")}</div>
      {computerKeyboard[page].map((row,i) => <div className="flex gap-1" key={i}>{row.map(keycap)}</div>)}
      <div className="flex gap-1">{["space","return","left","down","up","right"].map(keycap)}</div>
    </> : <>
      <div className="flex gap-1">{upload && <><Button variant="outline" onClick={() => pick(true)}>{t($ => $.desktop_deck.photo)}</Button>
        <Button variant="outline" onClick={() => pick(false)}>{t($ => $.desktop_deck.file)}</Button></>}{["left","down","up","right"].map(keycap)}</div>
    </>}
    {failed && <span role="alert">{t($ => $.vscreen.control_failed)}</span>}
  </div>;
  const collapsed = !wide && folded;
  const showQuick = controlling && availableKeys.length > 0;
  const tabs = (["toolbox", "quick", "launch"] as const).filter(item =>
    item === "toolbox" || (item === "quick" ? showQuick : controlling && mac));
  const activeTab = tabs.includes(tab) ? tab : "toolbox";
  const sheetTitle = sheet && t($ => sheet === "options" ? $.desktop_deck.remote : $.desktop_deck[sheet]);
  const buttonGroup = <>
    {controlling && <fieldset className="flex min-w-0 flex-wrap gap-2">
      <legend className="mb-1 text-caption text-muted-foreground">{t($ => $.desktop_deck.clipboard)}</legend>
      <Button className="min-h-10 flex-auto" variant="outline" onClick={async () => {
        try {
          const value = await navigator.clipboard.readText();
          if (value) setFailed(!await send({action: "clipboard_set",text:value}));
        } catch { setFailed(true); }
      }}>{t($ => $.vscreen.clipboard_browser_to_remote)}</Button>
      <Button className="min-h-10 flex-auto" variant="outline" onClick={async () => {
        try {
          const result = await send({action: "clipboard_get"});
          if (result?.clipboard == null) { setFailed(true); return; }
          await navigator.clipboard.writeText(result.clipboard);
          setFailed(false);
        } catch { setFailed(true); }
      }}>{t($ => $.vscreen.clipboard_remote_to_browser)}</Button>
      {failed && <span role="alert" className="w-full text-caption text-destructive">{t($ => $.vscreen.clipboard_failed)}</span>}
    </fieldset>}
    {upload && controlling && <Button variant="outline" onClick={() => pick(false)}>{t($ => $.desktop_deck.transfer)}</Button>}
    {!showQuick && <Button variant="outline" onClick={edit}>{t($ => $.desktop_deck.keys)}</Button>}
  </>;
  return <div ref={root} className={enabled ? "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-muted text-foreground" : "contents"}>
    <div inert={enabled && !!sheet} className={!enabled ? "contents" : wide ? "flex min-h-0 flex-1" : "flex min-h-0 flex-1 flex-col"}>
      {enabled && wide && controlling && !hideRails && strip}
      <DeckTouch activeGestures={activeGestures} ref={screen} enabled={enabled && !sheet} screen={!task} task={task} ops={{ ...actions, screen: true, mode: !controlling ? "view" : direct ? "direct" : wide ? "pad" : "view" }}
        className={!enabled ? "contents" : "relative min-h-0 min-w-0 touch-none overflow-hidden bg-black " + (wide || collapsed ? "flex-1" : "shrink")}
        style={enabled && !wide && !collapsed ? { aspectRatio: String(ratio), maxHeight: "46%", width: "100%" } : undefined}>
        {children}
        {enabled && <>
          {hideRails && <Button size="icon" variant="secondary" className="absolute right-1 top-1/2 z-20 size-11 -translate-y-1/2"
            aria-label={t($ => $.desktop_deck.show_tools)} onClick={() => setToolsHidden(false)}><ChevronLeft /></Button>}
          {assist && <div className="pointer-events-none absolute inset-x-3 top-10 z-20 rounded-md bg-background/90 p-2 text-center text-caption">{t($ => $.desktop_deck.gesture_hint)}</div>}
          {controlling && <span ref={cursor} aria-hidden="true" hidden
            className="pointer-events-none absolute left-0 top-0 z-10 size-3 rounded-full border-2 border-white ring-1 ring-black" />}
        </>}
      </DeckTouch>
      {enabled && collapsed && (
        <div className="flex shrink-0 justify-between gap-2 px-2 py-1">
          <Button size="xs" onClick={() => { change(fit); setFolded(false); }}>{t($ => $.desktop_deck.fit)}</Button>
          {controlling && <Button size="xs" variant="secondary" onClick={() => setDirect(!direct)}>
            {t($ => direct ? $.desktop_deck.touch : $.desktop_deck.mouse)}
          </Button>}
        </div>
      )}
      {enabled && !wide && !collapsed && controlling && panel === "pad" && strip}
      {enabled && !wide && !collapsed && panel === "pad" && <div className="mx-2 flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background/75">
        <div className="flex h-11 shrink-0 select-none divide-x border-b text-caption">
          <button disabled={!controlling} className="flex-1 touch-none select-none" onPointerDown={() => { activeGestures.current?.flushTap(); held.current = Date.now(); }}
            onClick={e => { if (locked) setLocked(undefined); else if (e.detail && Date.now()-held.current > 450) setLocked(pointer.current); else void forward({ action:"click", ...pointer.current }); }}>
            {t($ => $.desktop_deck.left)}<small className="block">{t($ => locked ? $.desktop_deck.locked : $.desktop_deck.lock)}</small></button>
          <button disabled={!controlling} className="flex-1 select-none" onPointerDown={() => activeGestures.current?.flushTap()} onClick={() => void send({ action:"right_click", ...pointer.current })}>{t($ => $.desktop_deck.right)}</button>
          {gesture}
        </div>
        <DeckTouch role="group" aria-label={t($ => $.desktop_deck.pad)} activeGestures={activeGestures} enabled={controlling && !sheet} ops={{ ...actions, mode: "pad" }} className="flex flex-1 touch-none select-none items-end justify-center p-2 text-micro text-muted-foreground">
          {t($ => controlling ? $.desktop_deck.hint : $.vscreen.view_only)}
        </DeckTouch>
      </div>}
      {enabled && !wide && !collapsed && controlling && panel === "keyboard" && keyboard}
      {enabled && !hideRails && rail}
    </div>
    {enabled && wide && controlling && panel === "keyboard" && keyboard}
    {enabled && controlling && !sheet && <MirrorLiveInput input={field} label={t($ => $.desktop_deck.ime)} send={send} failed={() => setFailed(true)} />}
    {enabled && <input type="file" hidden ref={picker} onChange={event => { const next = event.target.files?.[0]; if (next && controlling) { setFile(next); showSheet("transfer"); } }} />}
    {enabled && sheet && <div className="absolute inset-0 z-30 flex items-end justify-center bg-black/20" onPointerDown={e => { if (e.target === e.currentTarget) close(); }}>
      <div role="dialog" aria-label={sheetTitle} className="flex max-h-[86%] w-full max-w-xl flex-col gap-3 rounded-t-3xl bg-muted p-3 shadow-floating">
        <div className="flex items-center justify-between gap-2"><strong className="min-w-0 truncate">{sheetTitle}</strong>
          <Button variant="ghost" onClick={close}>{t($ => $.desktop_deck.done)}</Button></div>
        {sheet === "options" && tabs.length > 1 && (
          <div className="flex shrink-0 gap-1">
            {tabs.map(k => <button key={k} type="button" aria-pressed={activeTab === k} className={tile}
              onClick={() => setTab(k)}><span className="truncate">{t($ => $.desktop_deck[k])}</span></button>)}
          </div>
        )}
        <div className="flex flex-col gap-2 overflow-auto">
          {sheet === "options" && activeTab !== "toolbox" && <>
            <div className="grid grid-cols-3 gap-2">
              {(activeTab === "quick" ? availableKeys : ["ctrl+up","ctrl+down","f11","f4","ctrl+left","ctrl+right"]).map(k =>
                <Button key={k} className="h-12 min-w-0" variant="outline" onClick={() => { close(); press(k); }}>
                  <span className="truncate">{activeTab === "launch" && k === "ctrl+up" ? t($ => $.desktop_deck.windows)
                    : activeTab === "launch" && k === "f11" ? t($ => $.desktop_deck.desktop) : keyLabel(k)}</span>
                </Button>)}
            </div>
            {activeTab === "quick" && <Button variant="outline" onClick={edit}>{t($ => $.desktop_deck.add)}</Button>}
          </>}
          {sheet === "options" && activeTab === "toolbox" && <>
            {exit && <Button variant="outline" onClick={() => { close(); exit(); }}>{t($ => $.desktop_deck.shrink)}</Button>}
            <span className="break-words text-caption text-muted-foreground">{target}</span>
            <div className="flex flex-wrap gap-2">
              <Button className="min-h-10 flex-auto" variant="outline" onClick={() => { change(fit); close(); setFolded(false); }}>{t($ => $.desktop_deck.fit)}</Button>
              <Button className="min-h-10 flex-auto" variant="outline" onClick={() => {
                const element = screen.current?.querySelector<HTMLVideoElement>("video:not(.invisible)");
                if (element?.videoWidth) change({ x:0,y:0,zoom:element.videoWidth / window.devicePixelRatio / Math.min(area.width,area.height*ratio) });
                close();
              }}>100%</Button>
              <Button className="min-h-10 flex-auto" variant="outline" onClick={() => { change({ x:0,y:0,zoom:Math.max(area.width,area.height*ratio)/Math.min(area.width,area.height*ratio) }); close(); }}>{t($ => $.vscreen.view_fill)}</Button>
            </div>
            <div className="contents">{typeof options === "function" ? options(close) : options}</div>{buttonGroup}
            <div className="divide-y">
              <label className={settingRow}><Checkbox checked={naturalScroll} onCheckedChange={setNaturalScroll} />{t($ => $.desktop_deck.natural_scroll)}</label>
              {mac && <label className={settingRow}><Checkbox checked={helper} onCheckedChange={value => { setHelper(value); setAssist(undefined); }} />{t($ => $.desktop_deck.assist)}</label>}
              {mac && <label className={settingRow}><Checkbox checked={threeDrag} onCheckedChange={setThreeDrag} />{t($ => $.desktop_deck.three)}</label>}
              <label className={settingRow}><Checkbox checked={fold} onCheckedChange={setFold} />{t($ => $.desktop_deck.auto_fold)}</label>
            </div>
            {mac && <p className="text-caption text-muted-foreground">{t($ => $.desktop_deck.trackpad_help)}</p>}
          </>}
          {sheet === "keys" && <>
            <div className="flex gap-2"><Button onClick={() => { defaultStorage.setItem(key, JSON.stringify(editing)); setSaved({key,keys:editing}); close(); }}>{t($ => $.desktop_deck.save)}</Button>
              <Button variant="outline" onClick={() => { if (window.confirm(t($ => $.desktop_deck.reset))) setEditing(defaultKeys); }}>{t($ => $.desktop_deck.reset)}</Button></div>
            {editing.map((k,i) => <div key={k} className="flex items-center gap-2 rounded-lg bg-background p-1" draggable
              onDragStart={() => setDragged(i)} onDragOver={event => event.preventDefault()} onDrop={() => {
                if (dragged === undefined) return;
                const next = editing.slice(); next.splice(i,0,...next.splice(dragged,1)); setEditing(next); setDragged(undefined);
              }}><span className="flex-1 px-2">{keyLabel(k)}</span>
              <Button variant="ghost" disabled={!i} onClick={() => { const next = editing.slice(); next.splice(i-1,0,...next.splice(i,1)); setEditing(next); }}>↑</Button>
              <Button variant="ghost" disabled={editing.length === 1} onClick={() => setEditing(editing.filter(x => x !== k))}>{t($ => $.desktop_deck.remove)}</Button>
            </div>)}
            <div className="flex gap-1">{modifiers.map(m => <button type="button" key={m} className={tile}
              aria-pressed={mods.includes(m)} onClick={() => setMods(old => old.includes(m) ? old.filter(k => k !== m) : [...old,m])}>{keyLabel(m)}</button>)}</div>
            <div className="flex flex-wrap gap-1">{[...new Set([...(mods.length ? [] : defaultKeys),...baseKeys.map(k => [...mods,k].join("+"))])].filter(k => !editing.includes(k)).map(k =>
              <Button key={k} variant="outline" disabled={editing.length >= 32} onClick={() => setEditing([...editing,k])}>+ {keyLabel(k)}</Button>)}</div>
          </>}
          {(sheet === "agent" && agent || sheet === "transfer" && file && controlling) && <DeckShare key={(agent?.name ?? target) + String(controlling)}
            target={target} close={close} send={send} file={sheet === "transfer" ? file : undefined}
            agent={sheet === "agent" ? agent : undefined} video={() => screen.current?.querySelector("video:not(.invisible)") ?? null} />}
        </div>
      </div>
    </div>}
  </div>;
}
