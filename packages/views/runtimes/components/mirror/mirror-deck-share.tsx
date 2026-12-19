"use client";

import { useEffect, useRef, useState, type PointerEvent } from "react";
import type { DesktopInput } from "@multica/core/runtimes/desktop-gestures";
import { selection, type Box } from "@multica/core/runtimes/desktop-selection";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../../../i18n";

export type DeckSend = (input: DesktopInput) => Promise<{ clipboard: string | null; textTarget?: boolean } | null>;
export type AgentTarget = { name: string; send: (message: string, file: File | null, signal: AbortSignal) => Promise<void> };

export function DeckShare({ agent, file, send, video, target, close }: {
  agent?: AgentTarget; file?: File; send: DeckSend; video: () => HTMLVideoElement | null; target: string; close: () => void;
}) {
  const { t } = useT("runtimes");
  const [message, setMessage] = useState("");
  const [frame, setFrame] = useState<HTMLCanvasElement>();
  const [crop, setCrop] = useState<HTMLCanvasElement>();
  const [box, setBox] = useState<Box>({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 });
  const start = useRef({ x: 0, y: 0 });
  const [progress, setProgress] = useState<number>();
  const [status, setStatus] = useState("");
  const job = useRef<AbortController | null>(null);
  const busy = progress !== undefined;
  useEffect(() => () => job.current?.abort(), []);
  const capture = () => {
    const source = frame ?? video();
    if (!source) return;
    const w = source instanceof HTMLVideoElement ? source.videoWidth : source.width;
    const h = source instanceof HTMLVideoElement ? source.videoHeight : source.height;
    const canvas = document.createElement("canvas");
    const region = frame ? box : { x: 0, y: 0, w: 1, h: 1 };
    canvas.width = Math.floor(w * region.w);
    canvas.height = Math.floor(h * region.h);
    const ctx = canvas.getContext("2d");
    if (!ctx || !canvas.width || !canvas.height) return;
    ctx.drawImage(source, Math.round(w*region.x), Math.round(h*region.y), canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
    if (frame) setCrop(canvas); else setFrame(canvas);
  };
  const point = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
  };
  const submit = async () => {
    if (job.current) return;
    const controller = new AbortController();
    job.current = controller;
    setProgress(0); setStatus("");
    try {
      if (file) {
        const { size, name } = file;
        if (!size || size > 100 * 1024 * 1024 || name.startsWith(".") || /[\\/:\r\n]/.test(name) ||
          new TextEncoder().encode(name).length > 200) { setStatus(t($ => $.desktop_deck.invalid)); return; }
        const id = crypto.randomUUID();
        for (let offset = 0; offset < size;) {
          const bytes = new Uint8Array(await file.slice(offset, offset + 48*1024).arrayBuffer());
          if (controller.signal.aborted) {
            if (offset) await send({ action: "cancel_upload", upload: { id, name, size, offset } });
            return;
          }
          const data = btoa(String.fromCharCode(...bytes));
          if (!await send({ action: "upload", upload: { id, name, size, offset, data } })) throw new Error();
          offset += bytes.length;
          setProgress(Math.round(offset * 100 / size));
        }
        setStatus(t($ => $.desktop_deck.uploaded));
      } else if (agent) {
        const attachment = crop ? await new Promise<File>((resolve, reject) =>
          crop.toBlob(blob => blob ? resolve(new File([blob], "selection.png", { type: blob.type })) : reject(new Error()))) : null;
        if (controller.signal.aborted) return;
        await agent.send(message.trim(), attachment, controller.signal);
        setMessage(""); setCrop(undefined); setFrame(undefined);
        setStatus(t($ => $.desktop_deck.sent));
      }
    } catch { setStatus(t($ => file ? $.desktop_deck.failed : $.desktop_deck.retry)); }
    finally { setProgress(undefined); job.current = null; }
  };
  return <div className="flex flex-col gap-3">
    <strong>{agent?.name ?? target}</strong>
    {file && <span className="break-all">{file.name} · {Math.ceil(file.size/1024) + " KB · ~/Downloads/Multica-…/"}</span>}
    {agent && <>
      {frame && !crop && <>
        <span>{t($ => $.desktop_deck.select_hint)}</span>
        <div className="relative cursor-crosshair touch-none select-none" onPointerDown={event => {
          event.currentTarget.setPointerCapture(event.pointerId);
          const p = point(event);
          const x = [box.x, box.x+box.w].find(v => Math.abs(v-p.x)<0.05);
          const y = [box.y, box.y+box.h].find(v => Math.abs(v-p.y)<0.05);
          start.current = x !== undefined && y !== undefined ? {x: 2*box.x+box.w-x,y:2*box.y+box.h-y} : p;
        }} onPointerMove={event => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          const next = selection(start.current, point(event));
          if (next) setBox(next);
        }}>
          <img alt={target} draggable={false} src={frame.toDataURL()} className="block w-full" />
          <div className="pointer-events-none absolute border-2 border-white bg-primary/15" style={{left:box.x*100+"%", top:box.y*100+"%", width:box.w*100+"%", height:box.h*100+"%"}} />
        </div>
      </>}
      {crop && <img alt={target} src={crop.toDataURL()} className="max-h-64 object-contain" />}
      {!crop && <Button variant="outline" disabled={busy} onClick={capture}>{t($ => frame ? $.desktop_deck.preview : $.desktop_deck.select)}</Button>}
      {frame && <Button variant="ghost" disabled={busy} onClick={() => { setFrame(undefined); setCrop(undefined); }}>{t($ => $.desktop_deck.discard)}</Button>}
      <textarea className="rounded-lg border bg-background p-2" disabled={busy} aria-label={t($ => $.vscreen.ai_message)} value={message} onChange={e => setMessage(e.target.value)} />
    </>}
    <Button disabled={busy || (file ? status === t($ => $.desktop_deck.uploaded) : !message.trim() || (!!frame && !crop))} onClick={() => void submit()}>
      {t($ => file ? $.desktop_deck.confirm_file : $.desktop_deck.send_agent)}{busy && " · " + progress + "%"}
    </Button>
    {busy && <Button variant="outline" onClick={() => { job.current?.abort(); close(); }}>{t($ => $.desktop_deck.cancel)}</Button>}
    <span role="status">{status}</span>
  </div>;
}
