import {
  createContext, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect,
  useRef, useState, type ReactNode, type RefObject,
} from "react";
import { Music2, Pause, Pin, Play, Volume2, VolumeX, X } from "lucide-react";
import type { FileEntry } from "../../shared/types";
import { api, fileUrl } from "@/lib/api";
import { Button } from "./ui/button";

type Playback = { file: FileEntry; media: HTMLMediaElement };
type Pinned = Playback | { file: FileEntry; error: string };
type PreviewProps = {
  file: FileEntry;
  compact: boolean;
  onMediaSize?: (width: number, height: number) => void;
  onError: () => void;
};
type Player = {
  pinned: Pinned | null;
  current: RefObject<Playback | null>;
  dock: RefObject<HTMLDivElement | null>;
  pin: (file: FileEntry, media: HTMLMediaElement) => void;
  fail: (media: HTMLMediaElement, message: string) => void;
  close: () => void;
};
const PlayerContext = createContext<Player | null>(null);

function release(media: HTMLMediaElement) {
  media.onplay = null;
  media.pause();
  media.removeAttribute("src");
  media.load();
  media.remove();
}

function attach(media: HTMLMediaElement, host: HTMLElement, onPlayError: (error: Error) => void) {
  if (media.parentNode === host) return;
  if (media.isConnected && host.isConnected && typeof host.moveBefore === "function") {
    host.moveBefore(media, null);
  } else {
    const playing = !media.paused && !media.ended;
    host.appendChild(media);
    if (playing && media.paused) void media.play().catch(onPlayError);
  }
}

function pauseOtherPlayers(event: Event) {
  const media = event.currentTarget;
  if (!(media instanceof HTMLMediaElement) || media.paused) return;
  const players = document.querySelectorAll<HTMLMediaElement>(".preview-media-host > *, .miniplayer-media > *");
  for (const other of players) {
    if (other !== media && !other.paused) other.pause();
  }
}

export function MediaPlayerProvider({ children }: { children: ReactNode }) {
  const [pinned, setPinned] = useState<Pinned | null>(null);
  const current = useRef<Playback | null>(null);
  const dock = useRef<HTMLDivElement>(null);

  const releaseCurrent = useCallback(() => {
    const previous = current.current;
    current.current = null;
    if (previous) release(previous.media);
  }, []);
  // The unlocked App owns this provider, including media on loan to Quick View.
  useLayoutEffect(() => releaseCurrent, [releaseCurrent]);

  function pin(file: FileEntry, media: HTMLMediaElement) {
    if (current.current?.media === media) return;
    releaseCurrent();
    current.current = { file, media };
    setPinned(current.current);
  }
  const fail = useCallback((media: HTMLMediaElement, error: string) => {
    const playing = current.current;
    if (playing?.media !== media) return;
    releaseCurrent();
    setPinned({ file: playing.file, error });
  }, [releaseCurrent]);
  function close() {
    releaseCurrent();
    setPinned(null);
  }
  return (
    <PlayerContext.Provider value={{ pinned, current, dock, pin, fail, close }}>
      {children}
    </PlayerContext.Provider>
  );
}

export function MediaPreview(props: PreviewProps) {
  const { pinned } = useContext(PlayerContext)!;
  if (pinned?.file.path === props.file.path) {
    if ("error" in pinned) return <div className="unsupported" role="alert">{pinned.error}</div>;
    if (props.compact) return <div className="preview-loading"><Pin size={16} />Pinned to miniplayer</div>;
  }
  return <PlayablePreview {...props} />;
}

function PlayablePreview({ file, compact, onMediaSize, onError }: PreviewProps) {
  const { current, dock, pin, pinned, fail } = useContext(PlayerContext)!;
  const host = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);
  const metadata = useEffectEvent((media: HTMLMediaElement) => {
    setReady(true);
    if (media instanceof HTMLVideoElement) onMediaSize?.(media.videoWidth, media.videoHeight);
  });
  const failed = useEffectEvent(onError);
  const url = fileUrl(file);
  const video = file.kind === "video";
  useLayoutEffect(() => {
    const parent = host.current!;
    const existing = current.current;
    const borrowed = !compact && existing?.file.path === file.path ? existing.media : null;
    const media = borrowed ?? document.createElement(video ? "video" : "audio");
    const loaded = () => metadata(media);
    const error = () => {
      if (current.current?.media !== media && media.error) failed();
    };
    const resumeError = (reason: Error) => {
      if (reason.name !== "AbortError") fail(media, "Your browser could not resume playback.");
    };
    media.addEventListener("loadedmetadata", loaded);
    media.addEventListener("error", error);
    if (!borrowed) {
      media.preload = "metadata";
      media.setAttribute("aria-label", file.name);
      if (media instanceof HTMLVideoElement) media.playsInline = true;
      media.onplay = pauseOtherPlayers;
      media.src = url;
    }
    media.controls = true;
    attach(media, parent, resumeError);
    if (media.readyState >= media.HAVE_METADATA) loaded();
    return () => {
      media.removeEventListener("loadedmetadata", loaded);
      media.removeEventListener("error", error);
      if (current.current?.media === media) {
        media.controls = false;
        if (dock.current) attach(media, dock.current, resumeError);
      } else if (media.parentNode === parent) {
        release(media);
      }
    };
  }, [url, video, file.path, file.name, compact, current, dock, fail]);

  const isPinned = pinned?.file.path === file.path;
  return (
    <div className={video ? "video-preview media-preview" : "audio-preview media-preview"}>
      {!video && <div className="audio-art"><Music2 size={50} strokeWidth={1} /></div>}
      <div ref={host} className="preview-media-host" />
      {!compact && (
        <Button
          className="pin-media"
          size="sm"
          variant="outline"
          disabled={!ready || isPinned}
          onClick={() => {
            const media = host.current?.firstElementChild;
            if (media instanceof HTMLMediaElement && !media.error) pin(file, media);
          }}
        >
          <Pin />
          {isPinned ? "Pinned to miniplayer" : "Pin to miniplayer"}
        </Button>
      )}
    </div>
  );
}

function clock(seconds: number) {
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}

function readControls(media: HTMLMediaElement) {
  return {
    paused: media.paused || media.ended,
    time: media.currentTime,
    duration: Number.isFinite(media.duration) ? media.duration : 0,
    volume: media.volume,
    muted: media.muted,
  };
}

function PlaybackControls({ file, media }: Playback) {
  const { fail } = useContext(PlayerContext)!;
  const failed = useEffectEvent((message: string) => fail(media, message));
  const [state, setState] = useState(() => readControls(media));
  useLayoutEffect(() => {
    const sync = () => setState(readControls(media));
    const error = () => {
      if (media.error) failed("Your browser could not play this file.");
    };
    const events = ["play", "pause", "ended", "timeupdate", "durationchange", "volumechange", "seeked"];
    for (const event of events) media.addEventListener(event, sync);
    media.addEventListener("error", error);
    sync();
    error();
    return () => {
      for (const event of events) media.removeEventListener(event, sync);
      media.removeEventListener("error", error);
    };
  }, [media]);
  useEffect(() => {
    // A buffered track can still play after its path disappears.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      const timeout = AbortSignal.timeout(15_000);
      try {
        await api.checkMedia(file, AbortSignal.any([controller.signal, timeout]));
      } catch {
        if (!controller.signal.aborted && !timeout.aborted) {
          failed("Frost can no longer open this file. It may have moved or been deleted.");
          return;
        }
      }
      if (!controller.signal.aborted) timer = setTimeout(check, 10_000);
    };
    timer = setTimeout(check, 10_000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [file, media]);

  const playLabel = state.paused ? "Play" : "Pause";
  const muteLabel = state.muted ? "Unmute" : "Mute";
  return (
    <div className="miniplayer-controls">
      <div className="miniplayer-seek">
        <Button size="icon" aria-label={playLabel} title={playLabel}
          onClick={() => {
            if (!media.paused && !media.ended) media.pause();
            else void media.play().catch((error: Error) => {
              if (error.name !== "AbortError") fail(media, "Your browser could not play this file.");
            });
          }}
        >
          {state.paused ? <Play /> : <Pause />}
        </Button>
        <input
          aria-label="Seek"
          aria-valuetext={`${clock(state.time)} of ${clock(state.duration)}`}
          type="range"
          min={0}
          max={state.duration}
          step={Math.min(1, state.duration / 100) || 1}
          disabled={!state.duration}
          value={state.time}
          onChange={(event) => {
            media.currentTime = event.currentTarget.valueAsNumber;
            setState(readControls(media));
          }}
        />
        <span aria-hidden="true">{clock(state.time)} / {clock(state.duration)}</span>
      </div>
      <div className="miniplayer-volume">
        <Button size="icon" aria-label={muteLabel} title={muteLabel}
          onClick={() => { media.muted = !media.muted; }}
        >
          {state.muted ? <VolumeX /> : <Volume2 />}
        </Button>
        <input
          aria-label="Volume"
          aria-valuetext={`${Math.round(state.volume * 100)} percent`}
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={state.volume}
          onChange={(event) => {
            media.volume = event.currentTarget.valueAsNumber;
            setState(readControls(media));
          }}
        />
      </div>
    </div>
  );
}

export function Miniplayer() {
  const { pinned, dock, close } = useContext(PlayerContext)!;
  return (
    <section className="miniplayer" aria-label="Miniplayer" hidden={!pinned}>
      {pinned && (
        <header className="miniplayer-heading">
          <Pin size={14} aria-hidden="true" />
          <strong title={pinned.file.name}>{pinned.file.name}</strong>
          <Button size="icon" aria-label="Close miniplayer" title="Close miniplayer" onClick={close}><X /></Button>
        </header>
      )}
      <div className="miniplayer-media" ref={dock} />
      {pinned && ("error" in pinned ? <p role="alert">{pinned.error}</p> :
        <PlaybackControls key={pinned.file.path} {...pinned} />)}
    </section>
  );
}
