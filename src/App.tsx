import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  MonitorOff,
  MousePointer2,
  Radio,
  Settings,
  X,
} from 'lucide-react';

interface StreamMeta {
  active: boolean;
  mode: 'webcodecs' | 'image';
  codec: string | null;
  description: string | null;
  width: number;
  height: number;
  fps: number;
  startedAt: string | null;
  remoteControl?: boolean;
}

interface ServerSettings {
  port: number;
  host: string;
  restartRequired?: boolean;
}

interface HostInfo {
  port: number;
  host: string;
  publicUrl: string;
  lanUrls: string[];
  managedByEnv: boolean;
  settings?: ServerSettings;
  stream: StreamMeta;
  viewers: number;
}

interface QualityPreset {
  id: '720p60' | '1080p60' | '1080p30' | '720p30';
  label: string;
  maxWidth: number;
  fps: number;
  bitrate: number;
  jpegQuality: number;
}

const QUALITY_PRESETS: QualityPreset[] = [
  { id: '1080p60', label: '1080p · 60 fps', maxWidth: 1920, fps: 60, bitrate: 6_500_000, jpegQuality: 0.68 },
  { id: '720p60', label: '720p · 60 fps', maxWidth: 1280, fps: 60, bitrate: 3_800_000, jpegQuality: 0.62 },
  { id: '1080p30', label: '1080p · 30 fps', maxWidth: 1920, fps: 30, bitrate: 3_200_000, jpegQuality: 0.72 },
  { id: '720p30', label: '720p · 30 fps', maxWidth: 1280, fps: 30, bitrate: 1_800_000, jpegQuality: 0.65 },
];

const PKT_KEYFRAME = 0x01;
const PKT_DELTA = 0x02;
const PKT_IMAGE = 0x03;

type Mode = 'view' | 'broadcast';

function readModeFromPath(): Mode {
  if (typeof window === 'undefined') return 'view';
  return window.location.pathname.startsWith('/broadcast') ? 'broadcast' : 'view';
}

function emptyMeta(): StreamMeta {
  return {
    active: false,
    mode: 'webcodecs',
    codec: null,
    description: null,
    width: 0,
    height: 0,
    fps: 0,
    startedAt: null,
  };
}

function supportsWebCodecsEncoder(): boolean {
  return typeof window !== 'undefined' && typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
}

function supportsWebCodecsDecoder(): boolean {
  return typeof window !== 'undefined' && typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined';
}

function encodeBase64(buffer: AllowSharedBufferSource): string {
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : buffer instanceof SharedArrayBuffer
        ? new Uint8Array(buffer)
        : new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function packEncodedChunk(isKey: boolean, timestampUs: number, chunkBytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(9 + chunkBytes.byteLength));
  out[0] = isKey ? PKT_KEYFRAME : PKT_DELTA;
  new DataView(out.buffer).setFloat64(1, timestampUs, false);
  out.set(chunkBytes, 9);
  return out;
}

function packImageFrame(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(1 + bytes.byteLength));
  out[0] = PKT_IMAGE;
  out.set(bytes, 1);
  return out;
}

async function pickSupportedCodec(width: number, height: number, bitrate: number, fps: number): Promise<string | null> {
  if (!supportsWebCodecsEncoder()) return null;
  const candidates = [
    'vp8',
    'vp09.00.10.08',
    'avc1.42E01F',
    'avc1.4D002A',
  ];
  for (const codec of candidates) {
    try {
      const support = await VideoEncoder.isConfigSupported({
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        latencyMode: 'realtime',
        hardwareAcceleration: 'prefer-hardware',
        ...(codec.startsWith('avc1') ? { avc: { format: 'annexb' } } : {}),
      });
      if (support.supported) {
        return codec;
      }
    } catch {
      // try next codec
    }
  }
  return null;
}

type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, metadata: unknown) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

export default function App() {
  // Auth token stays strictly in JS memory — never localStorage/sessionStorage
  const tokenRef = useRef<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const viewerStageRef = useRef<HTMLDivElement | null>(null);
  const viewerCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const encoderRef = useRef<VideoEncoder | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const decoderKeyRef = useRef<string>('');
  const awaitingKeyframeRef = useRef<boolean>(true);
  const forceKeyframeRef = useRef<boolean>(true);
  const captureLoopActiveRef = useRef<boolean>(false);
  const rvfcHandleRef = useRef<number | null>(null);
  const rafHandleRef = useRef<number | null>(null);
  const encodingImageRef = useRef<boolean>(false);
  const frameCounterRef = useRef<number>(0);
  const lastFpsTickRef = useRef<number>(performance.now());
  const prevBlobUrlRef = useRef<string | null>(null);

  const [mode, setMode] = useState<Mode>(readModeFromPath);
  const [booted, setBooted] = useState(false);
  const [passwordConfigured, setPasswordConfigured] = useState<boolean | null>(null);
  const [managedByEnv, setManagedByEnv] = useState(false);
  const [unlocked, setUnlocked] = useState(false);

  const [authPassword, setAuthPassword] = useState('');
  const [authConfirm, setAuthConfirm] = useState('');
  const [setupPort, setSetupPort] = useState('3000');
  const [setupHost, setSetupHost] = useState('0.0.0.0');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [restartBanner, setRestartBanner] = useState(false);

  const [wsConnected, setWsConnected] = useState(false);
  const [streamMeta, setStreamMeta] = useState<StreamMeta>(emptyMeta);
  const [viewerCount, setViewerCount] = useState(0);
  const [liveFps, setLiveFps] = useState(0);
  const [hasRenderedFrame, setHasRenderedFrame] = useState(false);
  const [fitMode, setFitMode] = useState<'contain' | 'actual'>('contain');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlEnabled, setControlEnabled] = useState(true);
  const [capturePreset, setCapturePreset] = useState<'fast' | 'smooth' | 'sharp'>('smooth');
  const [captureError, setCaptureError] = useState<string | null>(null);
  const lastMoveSentRef = useRef(0);
  const imageDecodingRef = useRef(false);
  const pendingImageRef = useRef<Uint8Array<ArrayBuffer> | null>(null);

  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const [broadcastError, setBroadcastError] = useState<string | null>(null);
  const [broadcastEngine, setBroadcastEngine] = useState<'webcodecs' | 'image' | null>(null);
  const [presetId, setPresetId] = useState<QualityPreset['id']>('1080p60');

  const [showSettings, setShowSettings] = useState(false);
  const [hostInfo, setHostInfo] = useState<HostInfo | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [envPortDraft, setEnvPortDraft] = useState('3000');
  const [envHostDraft, setEnvHostDraft] = useState('0.0.0.0');
  const [envSaving, setEnvSaving] = useState(false);
  const [envMsg, setEnvMsg] = useState<string | null>(null);
  const [envErr, setEnvErr] = useState<string | null>(null);
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);
  const [settingsErr, setSettingsErr] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);

  const currentPreset = QUALITY_PRESETS.find((p) => p.id === presetId) ?? QUALITY_PRESETS[0];

  const resetDecoder = useCallback(() => {
    if (decoderRef.current) {
      try {
        if (decoderRef.current.state !== 'closed') {
          decoderRef.current.close();
        }
      } catch {
        // ignore close race
      }
      decoderRef.current = null;
    }
    decoderKeyRef.current = '';
    awaitingKeyframeRef.current = true;
  }, []);

  const tickFps = useCallback(() => {
    frameCounterRef.current += 1;
    const now = performance.now();
    const elapsed = now - lastFpsTickRef.current;
    if (elapsed >= 1000) {
      setLiveFps(Math.round((frameCounterRef.current * 1000) / elapsed));
      frameCounterRef.current = 0;
      lastFpsTickRef.current = now;
    }
  }, []);

  const drawImageToViewerCanvas = useCallback(
    (blobBytes: Uint8Array) => {
      const canvas = viewerCanvasRef.current;
      if (!canvas) return;
      const copy = new Uint8Array(new ArrayBuffer(blobBytes.byteLength));
      copy.set(blobBytes);

      if (imageDecodingRef.current) {
        pendingImageRef.current = copy;
        return;
      }

      const decodeNext = (frame: Uint8Array<ArrayBuffer>) => {
        const blob = new Blob([frame], { type: 'image/jpeg' });
        imageDecodingRef.current = true;

        const finish = () => {
          imageDecodingRef.current = false;
          const queued = pendingImageRef.current;
          if (queued) {
            pendingImageRef.current = null;
            decodeNext(queued);
          }
        };

        if (typeof createImageBitmap === 'function') {
          createImageBitmap(blob)
            .then((bitmap) => {
              if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
                canvas.width = bitmap.width;
                canvas.height = bitmap.height;
              }
              const ctx = canvas.getContext('2d');
              if (ctx) {
                ctx.drawImage(bitmap, 0, 0);
                setHasRenderedFrame(true);
                tickFps();
              }
              bitmap.close();
              finish();
            })
            .catch(() => {
              finish();
            });
          return;
        }

        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          if (canvas.width !== img.width || canvas.height !== img.height) {
            canvas.width = img.width;
            canvas.height = img.height;
          }
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, 0, 0);
            setHasRenderedFrame(true);
            tickFps();
          }
          const prev = prevBlobUrlRef.current;
          prevBlobUrlRef.current = url;
          if (prev) URL.revokeObjectURL(prev);
          finish();
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          finish();
        };
        img.src = url;
      };

      decodeNext(copy);
    },
    [tickFps]
  );

  const ensureDecoder = useCallback(
    (meta: StreamMeta): VideoDecoder | null => {
      if (!supportsWebCodecsDecoder() || !meta.codec) return null;
      const key = `${meta.codec}:${meta.width}:${meta.height}:${meta.description ?? ''}`;
      if (decoderRef.current && decoderRef.current.state === 'configured' && decoderKeyRef.current === key) {
        return decoderRef.current;
      }

      resetDecoder();
      const decoder = new VideoDecoder({
        output: (frame) => {
          const canvas = viewerCanvasRef.current;
          if (canvas) {
            if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
              canvas.width = frame.displayWidth;
              canvas.height = frame.displayHeight;
            }
            const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
            if (ctx) {
              ctx.drawImage(frame, 0, 0);
              setHasRenderedFrame(true);
              tickFps();
            }
          }
          frame.close();
        },
        error: () => {
          resetDecoder();
          if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({ type: 'request:keyframe' }));
          }
        },
      });

      const cfg: VideoDecoderConfig = {
        codec: meta.codec,
        optimizeForLatency: true,
        hardwareAcceleration: 'prefer-hardware',
      };
      if (meta.width > 0 && meta.height > 0) {
        cfg.codedWidth = meta.width;
        cfg.codedHeight = meta.height;
      }
      if (meta.description) {
        cfg.description = decodeBase64(meta.description);
      }

      try {
        decoder.configure(cfg);
        decoderRef.current = decoder;
        decoderKeyRef.current = key;
        awaitingKeyframeRef.current = true;
        return decoder;
      } catch {
        resetDecoder();
        return null;
      }
    },
    [resetDecoder, tickFps]
  );

  const stopBroadcast = useCallback((notifyServer = true) => {
    captureLoopActiveRef.current = false;

    const vid = previewVideoRef.current as VideoWithRVFC | null;
    if (vid && rvfcHandleRef.current !== null && typeof vid.cancelVideoFrameCallback === 'function') {
      vid.cancelVideoFrameCallback(rvfcHandleRef.current);
      rvfcHandleRef.current = null;
    }
    if (rafHandleRef.current !== null) {
      cancelAnimationFrame(rafHandleRef.current);
      rafHandleRef.current = null;
    }

    if (encoderRef.current) {
      try {
        if (encoderRef.current.state !== 'closed') {
          encoderRef.current.close();
        }
      } catch {
        // ignore close race
      }
      encoderRef.current = null;
    }

    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        track.onended = null;
        track.stop();
      }
      mediaStreamRef.current = null;
    }
    if (previewVideoRef.current) {
      previewVideoRef.current.srcObject = null;
    }
    encodingImageRef.current = false;
    forceKeyframeRef.current = true;
    frameCounterRef.current = 0;
    setLiveFps(0);
    setBroadcastEngine(null);
    setIsBroadcasting(false);
    if (notifyServer && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'stream:stop' }));
    }
  }, []);

  useEffect(() => {
    const onPopState = () => setMode(readModeFromPath());
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/auth/status')
      .then((res) => res.json())
      .then(
        (data: {
          passwordConfigured: boolean;
          managedByEnv: boolean;
          defaults?: { port: number; host: string };
        }) => {
          if (cancelled) return;
          setPasswordConfigured(Boolean(data.passwordConfigured));
          setManagedByEnv(Boolean(data.managedByEnv));
          if (data.defaults) {
            setSetupPort(String(data.defaults.port));
            setSetupHost(data.defaults.host);
          }
          setBooted(true);
        }
      )
      .catch(() => {
        if (cancelled) return;
        setBooted(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const navigate = useCallback(
    (next: Mode) => {
      if (next === mode) return;
      if (mode === 'broadcast') stopBroadcast(true);
      resetDecoder();
      setHasRenderedFrame(false);
      setLiveFps(0);
      frameCounterRef.current = 0;
      const target = next === 'broadcast' ? '/broadcast' : '/';
      if (window.location.pathname !== target) {
        window.history.pushState(null, '', target);
      }
      setMode(next);
    },
    [mode, stopBroadcast, resetDecoder]
  );

  const loadHostInfo = useCallback(async () => {
    if (!tokenRef.current) return;
    try {
      const res = await fetch('/api/host-info', {
        headers: { Authorization: `Bearer ${tokenRef.current}` },
      });
      if (res.ok) {
        const info = (await res.json()) as HostInfo;
        setHostInfo(info);
        if (info.settings) {
          setEnvPortDraft(String(info.settings.port));
          setEnvHostDraft(info.settings.host);
          setRestartBanner(Boolean(info.settings.restartRequired));
        }
      }
    } catch {
      // ignore transient error
    }
  }, []);

  useEffect(() => {
    if (unlocked) {
      void loadHostInfo();
    }
  }, [unlocked, showSettings, mode, loadHostInfo]);

  const streamMetaRef = useRef<StreamMeta>(streamMeta);
  useEffect(() => {
    streamMetaRef.current = streamMeta;
  }, [streamMeta]);

  // Authenticated WebSocket connection for current role
  useEffect(() => {
    if (!unlocked || !tokenRef.current) return;

    let closed = false;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;

    const connect = () => {
      if (closed || !tokenRef.current) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            type: 'auth',
            token: tokenRef.current,
            role: mode === 'broadcast' ? 'host' : 'viewer',
          })
        );
        pingTimer = window.setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25000);
      };

      ws.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) {
          const bytes = new Uint8Array(event.data);
          if (bytes.byteLength < 2) return;
          const pktType = bytes[0];

          if (pktType === PKT_IMAGE) {
            drawImageToViewerCanvas(bytes.subarray(1));
            return;
          }

          if ((pktType === PKT_KEYFRAME || pktType === PKT_DELTA) && bytes.byteLength > 9) {
            const meta = streamMetaRef.current;
            const decoder = ensureDecoder(meta);
            if (!decoder || decoder.state !== 'configured') return;

            const isKey = pktType === PKT_KEYFRAME;
            if (awaitingKeyframeRef.current && !isKey) {
              return;
            }
            if (isKey) {
              awaitingKeyframeRef.current = false;
            }

            const timestampUs = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat64(1, false);
            try {
              decoder.decode(
                new EncodedVideoChunk({
                  type: isKey ? 'key' : 'delta',
                  timestamp: timestampUs,
                  data: bytes.subarray(9),
                })
              );
            } catch {
              resetDecoder();
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'request:keyframe' }));
              }
            }
          }
          return;
        }

        let msg: {
          type?: string;
          stream?: StreamMeta;
          viewers?: number;
          captureError?: string | null;
        };
        try {
          msg = JSON.parse(String(event.data)) as typeof msg;
        } catch {
          return;
        }

        switch (msg.type) {
          case 'auth:ok':
            setWsConnected(true);
            if (msg.stream) {
              setStreamMeta(msg.stream);
              streamMetaRef.current = msg.stream;
            }
            if (typeof msg.viewers === 'number') setViewerCount(msg.viewers);
            if (msg.captureError !== undefined) setCaptureError(msg.captureError || null);
            break;
          case 'auth:required':
          case 'auth:error':
            stopBroadcast(false);
            resetDecoder();
            tokenRef.current = null;
            setUnlocked(false);
            setWsConnected(false);
            setHasRenderedFrame(false);
            break;
          case 'host:replaced':
            stopBroadcast(false);
            setBroadcastError('Another tab or device took over broadcasting.');
            break;
          case 'request:keyframe':
            forceKeyframeRef.current = true;
            break;
          case 'status':
            if (msg.stream) {
              setStreamMeta(msg.stream);
              streamMetaRef.current = msg.stream;
              if (!msg.stream.active) {
                resetDecoder();
                setHasRenderedFrame(false);
                setLiveFps(0);
                frameCounterRef.current = 0;
              }
            }
            if (typeof msg.viewers === 'number') setViewerCount(msg.viewers);
            if (msg.captureError !== undefined) setCaptureError(msg.captureError || null);
            break;
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        if (pingTimer !== null) window.clearInterval(pingTimer);
        if (wsRef.current === ws) wsRef.current = null;
        if (!closed && tokenRef.current) {
          reconnectTimer = window.setTimeout(connect, 2000);
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (pingTimer !== null) window.clearInterval(pingTimer);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
      setWsConnected(false);
    };
  }, [unlocked, mode, stopBroadcast, resetDecoder, ensureDecoder, drawImageToViewerCanvas]);

  useEffect(() => {
    return () => {
      stopBroadcast(false);
      resetDecoder();
      if (prevBlobUrlRef.current) {
        URL.revokeObjectURL(prevBlobUrlRef.current);
        prevBlobUrlRef.current = null;
      }
    };
  }, [stopBroadcast, resetDecoder]);

  async function startBroadcast() {
    setBroadcastError(null);
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      setBroadcastError('Screen capture is not supported in this browser. Open /broadcast on a desktop browser over HTTPS or localhost.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          width: { ideal: currentPreset.maxWidth, max: currentPreset.maxWidth },
          frameRate: { ideal: currentPreset.fps, max: currentPreset.fps },
        },
        audio: false,
      });

      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack) {
        stream.getTracks().forEach((t) => t.stop());
        setBroadcastError('No video track was shared.');
        return;
      }

      try {
        videoTrack.contentHint = currentPreset.fps >= 60 ? 'motion' : 'detail';
      } catch {
        // ignore unsupported contentHint
      }

      mediaStreamRef.current = stream;
      videoTrack.onended = () => stopBroadcast(true);

      const videoEl = previewVideoRef.current as VideoWithRVFC | null;
      if (videoEl) {
        videoEl.srcObject = stream;
        await videoEl.play().catch(() => {});
      }

      // Wait briefly for video dimensions to populate
      const readyVideo = previewVideoRef.current;
      if (readyVideo && (readyVideo.videoWidth === 0 || readyVideo.videoHeight === 0)) {
        await new Promise<void>((resolve) => {
          const onLoaded = () => resolve();
          readyVideo.addEventListener('loadedmetadata', onLoaded, { once: true });
          window.setTimeout(resolve, 600);
        });
      }

      const rawW = readyVideo?.videoWidth || videoTrack.getSettings().width || currentPreset.maxWidth;
      const rawH = readyVideo?.videoHeight || videoTrack.getSettings().height || Math.round((currentPreset.maxWidth * 9) / 16);
      const scale = Math.min(1, currentPreset.maxWidth / rawW);
      // H.264/VP8 encoders require even dimensions
      const outW = Math.max(2, Math.floor((rawW * scale) / 2) * 2);
      const outH = Math.max(2, Math.floor((rawH * scale) / 2) * 2);

      const codec = await pickSupportedCodec(outW, outH, currentPreset.bitrate, currentPreset.fps);
      const ws = wsRef.current;

      captureLoopActiveRef.current = true;
      frameCounterRef.current = 0;
      lastFpsTickRef.current = performance.now();
      setIsBroadcasting(true);

      if (codec && supportsWebCodecsEncoder()) {
        setBroadcastEngine('webcodecs');
        let announced = false;
        let encodedCount = 0;
        let lastKeyAt = performance.now();

        const encoder = new VideoEncoder({
          output: (chunk, metadata) => {
            const socket = wsRef.current;
            if (!socket || socket.readyState !== WebSocket.OPEN) return;

            if (!announced) {
              announced = true;
              const desc = metadata?.decoderConfig?.description;
              socket.send(
                JSON.stringify({
                  type: 'stream:start',
                  mode: 'webcodecs',
                  codec,
                  description: desc ? encodeBase64(desc) : null,
                  width: outW,
                  height: outH,
                  fps: currentPreset.fps,
                })
              );
            }

            const isKey = chunk.type === 'key';
            if (!isKey && socket.bufferedAmount > 1.5 * 1024 * 1024) {
              return;
            }
            const rawBytes = new Uint8Array(chunk.byteLength);
            chunk.copyTo(rawBytes);
            socket.send(packEncodedChunk(isKey, chunk.timestamp, rawBytes));
            tickFps();
          },
          error: (err) => {
            stopBroadcast(true);
            setBroadcastError(`Video encoder error: ${err.message}`);
          },
        });

        encoder.configure({
          codec,
          width: outW,
          height: outH,
          bitrate: currentPreset.bitrate,
          framerate: currentPreset.fps,
          latencyMode: 'realtime',
          hardwareAcceleration: 'prefer-hardware',
          ...(codec.startsWith('avc1') ? { avc: { format: 'annexb' } } : {}),
        });
        encoderRef.current = encoder;
        forceKeyframeRef.current = true;

        const minFrameIntervalMs = 1000 / currentPreset.fps;
        let lastSentAt = 0;

        const processFrame = (nowMs: number) => {
          if (!captureLoopActiveRef.current) return;
          const vid = previewVideoRef.current;
          const enc = encoderRef.current;
          if (
            vid &&
            enc &&
            enc.state === 'configured' &&
            vid.readyState >= 2 &&
            nowMs - lastSentAt >= minFrameIntervalMs * 0.85 &&
            enc.encodeQueueSize < 4
          ) {
            lastSentAt = nowMs;
            const needKey =
              forceKeyframeRef.current ||
              encodedCount === 0 ||
              nowMs - lastKeyAt >= 2000;
            if (needKey) {
              forceKeyframeRef.current = false;
              lastKeyAt = nowMs;
            }
            encodedCount += 1;
            const frame = new VideoFrame(vid, {
              timestamp: Math.round(nowMs * 1000),
            });
            try {
              enc.encode(frame, { keyFrame: needKey });
            } finally {
              frame.close();
            }
          }
          scheduleNext();
        };

        const scheduleNext = () => {
          if (!captureLoopActiveRef.current) return;
          const v = previewVideoRef.current as VideoWithRVFC | null;
          if (v && typeof v.requestVideoFrameCallback === 'function') {
            rvfcHandleRef.current = v.requestVideoFrameCallback((now) => processFrame(now));
          } else {
            rafHandleRef.current = requestAnimationFrame((now) => processFrame(now));
          }
        };

        scheduleNext();
        return;
      }

      // Fallback: fast requestVideoFrameCallback / rAF canvas encoder
      setBroadcastEngine('image');
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'stream:start',
            mode: 'image',
            width: outW,
            height: outH,
            fps: currentPreset.fps,
          })
        );
      }

      const canvas = document.createElement('canvas');
      canvas.width = outW;
      canvas.height = outH;
      const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
      if (!ctx) {
        stopBroadcast(true);
        setBroadcastError('Could not initialize capture canvas.');
        return;
      }

      const minIntervalMs = 1000 / currentPreset.fps;
      let lastCaptureMs = 0;

      const processFallbackFrame = (nowMs: number) => {
        if (!captureLoopActiveRef.current) return;
        const vid = previewVideoRef.current;
        const socket = wsRef.current;
        if (
          vid &&
          socket &&
          socket.readyState === WebSocket.OPEN &&
          vid.readyState >= 2 &&
          !encodingImageRef.current &&
          nowMs - lastCaptureMs >= minIntervalMs * 0.85 &&
          socket.bufferedAmount < 1.5 * 1024 * 1024
        ) {
          lastCaptureMs = nowMs;
          ctx.drawImage(vid, 0, 0, outW, outH);
          encodingImageRef.current = true;
          canvas.toBlob(
            (blob) => {
              encodingImageRef.current = false;
              if (!blob || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
              blob.arrayBuffer().then((ab) => {
                if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
                  wsRef.current.send(packImageFrame(new Uint8Array(ab)));
                  tickFps();
                }
              });
            },
            'image/jpeg',
            currentPreset.jpegQuality
          );
        }
        scheduleFallback();
      };

      const scheduleFallback = () => {
        if (!captureLoopActiveRef.current) return;
        const v = previewVideoRef.current as VideoWithRVFC | null;
        if (v && typeof v.requestVideoFrameCallback === 'function') {
          rvfcHandleRef.current = v.requestVideoFrameCallback((now) => processFallbackFrame(now));
        } else {
          rafHandleRef.current = requestAnimationFrame((now) => processFallbackFrame(now));
        }
      };

      scheduleFallback();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.toLowerCase().includes('denied') || msg.toLowerCase().includes('cancel')) {
        return;
      }
      setBroadcastError(
        msg.toLowerCase().includes('permissions policy') || msg.toLowerCase().includes('disallowed')
          ? 'Screen capture is blocked inside this embedded frame. Open /broadcast directly in a new browser tab on the server machine.'
          : msg || 'Unable to start screen capture.'
      );
    }
  }

  async function handleSetupPassword(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    if (authPassword.length < 6) {
      setAuthError('Password must be at least 6 characters.');
      return;
    }
    if (authPassword !== authConfirm) {
      setAuthError('Passwords do not match.');
      return;
    }
    setAuthBusy(true);
    try {
      const res = await fetch('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: authPassword,
          settings: {
            port: Number(setupPort),
            host: setupHost.trim(),
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setAuthError(data?.error || 'Could not save setup.');
        return;
      }
      tokenRef.current = data.token;
      setPasswordConfigured(true);
      setRestartBanner(Boolean(data.restartRequired));
      setAuthPassword('');
      setAuthConfirm('');
      setUnlocked(true);
    } catch {
      setAuthError('Unable to reach server.');
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleUnlock(e: React.FormEvent) {
    e.preventDefault();
    setAuthError(null);
    setAuthBusy(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: authPassword }),
      });
      const data = await res.json();
      if (!res.ok) {
        setAuthError(data?.error || 'Incorrect password.');
        return;
      }
      tokenRef.current = data.token;
      setAuthPassword('');
      setUnlocked(true);
    } catch {
      setAuthError('Unable to reach server.');
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleLockNow() {
    stopBroadcast(true);
    resetDecoder();
    if (tokenRef.current) {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokenRef.current}` },
      }).catch(() => {});
    }
    tokenRef.current = null;
    setUnlocked(false);
    setShowSettings(false);
    setHasRenderedFrame(false);
    setLiveFps(0);
  }

  async function handleSaveServerSettings(e: React.FormEvent) {
    e.preventDefault();
    setEnvErr(null);
    setEnvMsg(null);
    setEnvSaving(true);
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenRef.current ?? ''}`,
        },
        body: JSON.stringify({
          port: Number(envPortDraft),
          host: envHostDraft.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setEnvErr(data?.error || 'Could not save settings.');
        return;
      }
      const info = data as HostInfo;
      setHostInfo(info);
      const needsRestart = Boolean(info.settings?.restartRequired);
      setRestartBanner(needsRestart);
      setEnvMsg(
        needsRestart
          ? 'Saved. Restart RelayDesk / relaydesk.exe for the new port or bind address to take effect.'
          : 'Server settings saved and applied.'
      );
    } catch {
      setEnvErr('Unable to reach server.');
    } finally {
      setEnvSaving(false);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    setSettingsErr(null);
    setSettingsMsg(null);
    if (newPassword.length < 6) {
      setSettingsErr('Password must be at least 6 characters.');
      return;
    }
    try {
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenRef.current ?? ''}`,
        },
        body: JSON.stringify({ password: newPassword }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSettingsErr(data?.error || 'Could not update password.');
        return;
      }
      tokenRef.current = data.token;
      setNewPassword('');
      setSettingsMsg('Password updated. Other viewers have been signed out.');
    } catch {
      setSettingsErr('Unable to reach server.');
    }
  }

  async function toggleFullscreen() {
    const el = viewerStageRef.current;
    if (!el) return;
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await el.requestFullscreen();
      }
    } catch {
      // ignore fullscreen rejection
    }
  }

  async function copyUrl(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUrl(url);
      window.setTimeout(() => setCopiedUrl((prev) => (prev === url ? null : prev)), 1500);
    } catch {
      // ignore clipboard errors
    }
  }

  if (!booted) {
    return (
      <main className="min-h-screen bg-slate-950 text-slate-400 flex items-center justify-center text-sm">
        Connecting...
      </main>
    );
  }

  if (passwordConfigured === false) {
    return (
      <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center px-4 py-8">
        <form
          onSubmit={handleSetupPassword}
          className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-5"
        >
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 text-xs font-medium text-slate-400">
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              <span>RelayDesk · First-run setup</span>
            </div>
            <h1 className="font-display text-xl font-semibold text-white">
              Set password &amp; server settings
            </h1>
            <p className="text-xs text-slate-400 leading-relaxed">
              Configure your access password and environment variables once. They are saved locally beside the app.
            </p>
          </div>

          <div className="space-y-2.5">
            <div className="text-xs font-medium text-slate-300">Access password</div>
            <input
              type="password"
              autoComplete="new-password"
              required
              autoFocus
              value={authPassword}
              onChange={(e) => setAuthPassword(e.target.value)}
              placeholder="Choose password (min 6 characters)"
              className="w-full h-10 px-3 rounded-lg border border-slate-700 bg-slate-950 text-sm text-white placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
            <input
              type="password"
              autoComplete="new-password"
              required
              value={authConfirm}
              onChange={(e) => setAuthConfirm(e.target.value)}
              placeholder="Confirm password"
              className="w-full h-10 px-3 rounded-lg border border-slate-700 bg-slate-950 text-sm text-white placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div className="pt-4 border-t border-slate-800 space-y-3">
            <div className="text-xs font-medium text-slate-300">Environment variables</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="setup-port" className="block text-[11px] font-mono text-slate-400 mb-1">
                  PORT
                </label>
                <input
                  id="setup-port"
                  type="number"
                  min={1}
                  max={65535}
                  required
                  value={setupPort}
                  onChange={(e) => setSetupPort(e.target.value)}
                  className="w-full h-9 px-3 rounded-lg border border-slate-700 bg-slate-950 text-xs font-mono text-white focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="setup-host" className="block text-[11px] font-mono text-slate-400 mb-1">
                  HOST
                </label>
                <input
                  id="setup-host"
                  type="text"
                  required
                  value={setupHost}
                  onChange={(e) => setSetupHost(e.target.value)}
                  placeholder="0.0.0.0"
                  className="w-full h-9 px-3 rounded-lg border border-slate-700 bg-slate-950 text-xs font-mono text-white focus:border-blue-500 focus:outline-none"
                />
              </div>
            </div>
            <div>
              <div className="block text-[11px] font-mono text-slate-400 mb-1">
                APP_URL <span className="font-sans text-slate-500">(automatic)</span>
              </div>
              <div className="w-full h-9 px-3 rounded-lg border border-slate-800 bg-slate-950/60 text-xs font-mono text-slate-300 flex items-center truncate">
                http://PUBLIC-IP:{setupPort.trim() || '3000'}
              </div>
            </div>
          </div>

          {authError && <p className="text-xs text-red-400">{authError}</p>}
          <button
            type="submit"
            disabled={authBusy}
            className="w-full h-10 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:bg-slate-700 text-white text-sm font-medium transition-colors"
          >
            {authBusy ? 'Saving...' : 'Save & start RelayDesk'}
          </button>
        </form>
      </main>
    );
  }

  if (!unlocked) {
    return (
      <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center px-4">
        <form
          onSubmit={handleUnlock}
          className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-xl p-6 space-y-4"
        >
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 text-xs font-medium text-slate-400">
              <Lock className="w-3.5 h-3.5" aria-hidden="true" />
              <span>RelayDesk</span>
            </div>
            <h1 className="font-display text-xl font-semibold text-white">
              Locked screen broadcast
            </h1>
            <p className="text-xs text-slate-400">
              Enter the access password to view or broadcast the screen.
            </p>
          </div>
          <input
            type="password"
            autoComplete="current-password"
            required
            autoFocus
            value={authPassword}
            onChange={(e) => setAuthPassword(e.target.value)}
            placeholder="Access password"
            className="w-full h-10 px-3 rounded-lg border border-slate-700 bg-slate-950 text-sm text-white placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
          />
          {authError && <p className="text-xs text-red-400">{authError}</p>}
          <button
            type="submit"
            disabled={authBusy}
            className="w-full h-10 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:bg-slate-700 text-white text-sm font-medium transition-colors"
          >
            {authBusy ? 'Verifying...' : 'Unlock'}
          </button>
        </form>
      </main>
    );
  }

  const displayFps = liveFps > 0 ? liveFps : streamMeta.fps;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      <header className="h-14 border-b border-slate-800/90 bg-slate-950 px-4 sm:px-6 flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <span className="font-display text-base font-semibold tracking-tight text-white">
            RelayDesk
          </span>
          <div
            className="flex items-center gap-1 p-0.5 bg-slate-900 border border-slate-800 rounded-lg"
            role="tablist"
            aria-label="Mode"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'view'}
              onClick={() => navigate('view')}
              className={`px-3 h-7 text-xs font-medium rounded-md flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
                mode === 'view' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Monitor className="w-3.5 h-3.5" aria-hidden="true" />
              View
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'broadcast'}
              onClick={() => navigate('broadcast')}
              className={`px-3 h-7 text-xs font-medium rounded-md flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors ${
                mode === 'broadcast' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Radio className="w-3.5 h-3.5" aria-hidden="true" />
              Broadcast
            </button>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <span className="hidden sm:inline text-xs font-mono tabular-nums text-slate-400">
            {viewerCount} {viewerCount === 1 ? 'viewer' : 'viewers'}
            {(isBroadcasting || streamMeta.active) && streamMeta.width > 0
              ? ` · ${streamMeta.width}×${streamMeta.height} · ${displayFps} fps`
              : ''}
          </span>
          <button
            type="button"
            onClick={() => {
              setSettingsMsg(null);
              setSettingsErr(null);
              setEnvMsg(null);
              setEnvErr(null);
              setShowSettings(true);
            }}
            aria-label="Password and port forwarding settings"
            className="h-8 px-2.5 rounded-lg border border-slate-800 bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs font-medium inline-flex items-center gap-1.5"
          >
            <Settings className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Settings</span>
          </button>
          <button
            type="button"
            onClick={handleLockNow}
            className="h-8 px-2.5 rounded-lg border border-slate-800 bg-slate-900 hover:bg-slate-800 text-slate-300 text-xs font-medium inline-flex items-center gap-1.5"
          >
            <Lock className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Lock</span>
          </button>
        </div>
      </header>

      {restartBanner && (
        <div className="bg-amber-950/60 border-b border-amber-500/40 px-4 py-2 text-center text-xs text-amber-200">
          Restart RelayDesk / relaydesk.exe for the updated <span className="font-mono">PORT</span> or <span className="font-mono">HOST</span> to take effect.
        </div>
      )}

      {mode === 'view' ? (
        <main
          ref={viewerStageRef}
          className="flex-1 relative bg-black flex items-center justify-center overflow-hidden min-h-[calc(100vh-3.5rem)]"
        >
          <div
            className={`w-full h-full flex items-center justify-center ${
              fitMode === 'actual' ? 'overflow-auto' : 'overflow-hidden'
            } ${streamMeta.active && hasRenderedFrame ? 'flex' : 'hidden'}`}
          >
            <canvas
              ref={viewerCanvasRef}
              tabIndex={0}
              onContextMenu={(e) => {
                if (controlEnabled && streamMeta.remoteControl) e.preventDefault();
              }}
              onMouseMove={(e) => {
                if (!controlEnabled || !streamMeta.remoteControl) return;
                const ws = wsRef.current;
                if (!ws || ws.readyState !== WebSocket.OPEN) return;
                const now = performance.now();
                if (now - lastMoveSentRef.current < 16) return;
                lastMoveSentRef.current = now;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return;
                const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
                ws.send(JSON.stringify({ type: 'input:mouse', action: 'move', x, y }));
              }}
              onMouseDown={(e) => {
                if (!controlEnabled || !streamMeta.remoteControl) return;
                e.preventDefault();
                e.currentTarget.focus();
                const ws = wsRef.current;
                if (!ws || ws.readyState !== WebSocket.OPEN) return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return;
                const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
                ws.send(
                  JSON.stringify({
                    type: 'input:mouse',
                    action: 'down',
                    button: e.button,
                    x,
                    y,
                  })
                );
              }}
              onMouseUp={(e) => {
                if (!controlEnabled || !streamMeta.remoteControl) return;
                e.preventDefault();
                const ws = wsRef.current;
                if (!ws || ws.readyState !== WebSocket.OPEN) return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return;
                const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
                ws.send(
                  JSON.stringify({
                    type: 'input:mouse',
                    action: 'up',
                    button: e.button,
                    x,
                    y,
                  })
                );
              }}
              onWheel={(e) => {
                if (!controlEnabled || !streamMeta.remoteControl) return;
                e.preventDefault();
                const ws = wsRef.current;
                if (!ws || ws.readyState !== WebSocket.OPEN) return;
                const deltaY = e.deltaMode === 1 ? e.deltaY * 40 : e.deltaY * 1.2;
                ws.send(JSON.stringify({ type: 'input:wheel', deltaY }));
              }}
              onKeyDown={(e) => {
                if (!controlEnabled || !streamMeta.remoteControl) return;
                if (e.code === 'F11' || e.code === 'F12') return;
                e.preventDefault();
                const ws = wsRef.current;
                if (!ws || ws.readyState !== WebSocket.OPEN) return;
                ws.send(JSON.stringify({ type: 'input:key', action: 'down', code: e.code }));
              }}
              onKeyUp={(e) => {
                if (!controlEnabled || !streamMeta.remoteControl) return;
                if (e.code === 'F11' || e.code === 'F12') return;
                e.preventDefault();
                const ws = wsRef.current;
                if (!ws || ws.readyState !== WebSocket.OPEN) return;
                ws.send(JSON.stringify({ type: 'input:key', action: 'up', code: e.code }));
              }}
              onBlur={() => {
                if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN && streamMeta.remoteControl) {
                  wsRef.current.send(JSON.stringify({ type: 'input:release' }));
                }
              }}
              className={`${
                fitMode === 'contain'
                  ? 'max-w-full max-h-[calc(100vh-3.5rem)] w-auto h-auto object-contain select-none'
                  : 'max-w-none w-auto h-auto select-none'
              } outline-none ${controlEnabled && streamMeta.remoteControl ? 'cursor-default' : ''}`}
            />
          </div>

          {streamMeta.active && hasRenderedFrame ? (
            <div className="fixed bottom-4 right-4 flex items-center gap-1.5 bg-slate-900/90 border border-slate-700/80 rounded-lg p-1">
              {streamMeta.remoteControl && (
                <>
                  <select
                    aria-label="Capture speed preset"
                    value={capturePreset}
                    onChange={(e) => {
                      const next = e.target.value as 'fast' | 'smooth' | 'sharp';
                      setCapturePreset(next);
                      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
                        wsRef.current.send(JSON.stringify({ type: 'input:preset', preset: next }));
                      }
                    }}
                    className="h-7 px-2 rounded-md border border-slate-700 bg-slate-950 text-xs text-slate-200 focus:outline-none focus:border-blue-500"
                  >
                    <option value="fast">Fast</option>
                    <option value="smooth">Smooth</option>
                    <option value="sharp">Sharp</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => {
                      setControlEnabled((prev) => {
                        const next = !prev;
                        if (!next && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
                          wsRef.current.send(JSON.stringify({ type: 'input:release' }));
                        }
                        return next;
                      });
                    }}
                    className={`h-7 px-2.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 ${
                      controlEnabled
                        ? 'bg-blue-600/20 text-blue-300 border border-blue-500/40'
                        : 'text-slate-300 hover:bg-slate-800'
                    }`}
                  >
                    <MousePointer2 className="w-3 h-3" aria-hidden="true" />
                    {controlEnabled ? 'Control on' : 'View only'}
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setFitMode((m) => (m === 'contain' ? 'actual' : 'contain'))}
                className="h-7 px-2.5 rounded-md text-xs font-medium text-slate-200 hover:bg-slate-800"
              >
                {fitMode === 'contain' ? '100%' : 'Fit'}
              </button>
              <button
                type="button"
                onClick={toggleFullscreen}
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
                className="h-7 w-7 rounded-md text-slate-200 hover:bg-slate-800 flex items-center justify-center"
              >
                {isFullscreen ? (
                  <Minimize2 className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
                )}
              </button>
            </div>
          ) : (
            <div className="text-center px-6 space-y-3 max-w-sm">
              <div className="mx-auto w-11 h-11 rounded-xl border border-slate-800 bg-slate-900 flex items-center justify-center text-slate-500">
                <MonitorOff className="w-5 h-5" aria-hidden="true" />
              </div>
              <div className="space-y-1">
                <h1 className="font-display text-lg font-semibold text-white">
                  {streamMeta.active ? 'Connecting to stream...' : 'Waiting for screen broadcast'}
                </h1>
                <p className="text-xs text-slate-400 leading-relaxed">
                  {wsConnected
                    ? streamMeta.active
                      ? 'Waiting for the next frame from the host...'
                      : 'Connected and unlocked. On Windows, relaydesk.exe starts capturing automatically; or start sharing manually from the host.'
                    : 'Reconnecting to the RelayDesk server...'}
                </p>
                {captureError && !streamMeta.active && (
                  <p className="text-[11px] font-mono text-amber-300 bg-amber-950/50 border border-amber-500/30 rounded-lg px-3 py-2 text-left break-words">
                    {captureError}
                  </p>
                )}
              </div>
              {!streamMeta.active && (
                <button
                  type="button"
                  onClick={() => navigate('broadcast')}
                  className="h-9 px-4 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5"
                >
                  <Radio className="w-3.5 h-3.5" aria-hidden="true" />
                  Broadcast this screen
                </button>
              )}
            </div>
          )}
        </main>
      ) : (
        <main className="flex-1 max-w-4xl w-full mx-auto px-4 py-8 sm:px-6 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
            <div className="space-y-1">
              <h1 className="font-display text-2xl font-semibold text-white">
                Broadcast this screen
              </h1>
              <p className="text-xs text-slate-400">
                Up to 60 fps view-only screen sharing over port{' '}
                <span className="font-mono text-slate-300">{hostInfo?.port ?? 3000}</span>
                {broadcastEngine
                  ? ` · ${broadcastEngine === 'webcodecs' ? 'Hardware video' : 'Canvas fallback'}`
                  : ''}
                {isBroadcasting && liveFps > 0 ? ` · ${liveFps} fps live` : ''}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <select
                aria-label="Broadcast quality"
                disabled={isBroadcasting}
                value={presetId}
                onChange={(e) => setPresetId(e.target.value as QualityPreset['id'])}
                className="h-9 px-3 rounded-lg border border-slate-700 bg-slate-900 disabled:opacity-50 text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
              >
                {QUALITY_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
              </select>
              {isBroadcasting ? (
                <button
                  type="button"
                  onClick={() => stopBroadcast(true)}
                  className="h-9 px-4 rounded-lg bg-red-600 hover:bg-red-500 text-white text-xs font-medium inline-flex items-center gap-1.5"
                >
                  <MonitorOff className="w-3.5 h-3.5" aria-hidden="true" />
                  Stop broadcasting
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!wsConnected}
                  onClick={startBroadcast}
                  className="h-9 px-4 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:bg-slate-700 text-white text-xs font-medium inline-flex items-center gap-1.5"
                >
                  <Radio className="w-3.5 h-3.5" aria-hidden="true" />
                  Start broadcasting
                </button>
              )}
            </div>
          </div>

          {broadcastError && (
            <div className="rounded-lg border border-amber-500/40 bg-amber-950/40 px-4 py-3 text-xs text-amber-200">
              {broadcastError}
            </div>
          )}

          <div className="aspect-video w-full rounded-xl border border-slate-800 bg-black overflow-hidden relative flex items-center justify-center">
            <video
              ref={previewVideoRef}
              muted
              playsInline
              className={`w-full h-full object-contain ${isBroadcasting ? 'block' : 'hidden'}`}
            />
            {!isBroadcasting && (
              <div className="text-center px-6 space-y-1.5">
                <p className="text-sm font-medium text-slate-300">Not broadcasting</p>
                <p className="text-xs text-slate-500">
                  Click Start broadcasting and pick a screen or window to share at {currentPreset.fps} fps.
                </p>
              </div>
            )}
          </div>

          {hostInfo && (
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
              <div className="text-xs font-medium text-slate-300">
                Forward TCP port <span className="font-mono text-white">{hostInfo.port}</span>
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] text-slate-400">
                  Remote URL format
                </div>
                <div className="px-3.5 py-2 rounded-lg border border-slate-700 bg-slate-950 flex items-center justify-between gap-2 text-xs">
                  <span className="font-mono text-white truncate">{hostInfo.publicUrl}</span>
                  <button
                    type="button"
                    onClick={() => copyUrl(hostInfo.publicUrl)}
                    className="h-7 px-2.5 rounded border border-slate-700 hover:bg-slate-800 text-slate-300 inline-flex items-center gap-1 shrink-0"
                  >
                    {copiedUrl === hostInfo.publicUrl ? (
                      <Check className="w-3 h-3 text-emerald-400" />
                    ) : (
                      <Copy className="w-3 h-3" />
                    )}
                    {copiedUrl === hostInfo.publicUrl ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>

              {hostInfo.lanUrls.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] text-slate-400">
                    Router forward target (LAN)
                  </div>
                  <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg overflow-hidden">
                    {hostInfo.lanUrls.map((url) => (
                      <div key={url} className="px-3.5 py-2 bg-slate-950/60 flex items-center justify-between gap-2 text-xs">
                        <span className="font-mono text-slate-300 truncate">{url}</span>
                        <button
                          type="button"
                          onClick={() => copyUrl(url)}
                          className="h-7 px-2.5 rounded border border-slate-700 hover:bg-slate-800 text-slate-300 inline-flex items-center gap-1 shrink-0"
                        >
                          {copiedUrl === url ? (
                            <Check className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                          {copiedUrl === url ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </main>
      )}

      {showSettings && (
        <div
          className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Password and port forwarding settings"
        >
          <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-xl border border-slate-800 bg-slate-900 p-5 space-y-5">
            <div className="flex items-center justify-between">
              <h2 className="font-display text-base font-semibold text-white">
                Password &amp; port forwarding
              </h2>
              <button
                type="button"
                onClick={() => setShowSettings(false)}
                aria-label="Close settings"
                className="h-8 w-8 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5">
              <div className="text-xs font-medium text-slate-300">Change access password</div>
              {managedByEnv ? (
                <p className="text-xs text-slate-400">
                  Password is set by the <code className="font-mono text-slate-200">RELAY_PASSWORD</code> environment variable.
                </p>
              ) : (
                <form onSubmit={handleChangePassword} className="flex gap-2">
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="New password (min 6 chars)"
                    className="flex-1 h-9 px-3 rounded-lg border border-slate-700 bg-slate-950 text-xs text-white placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                  />
                  <button
                    type="submit"
                    className="h-9 px-3.5 rounded-lg bg-blue-600 hover:bg-blue-500 text-white text-xs font-medium whitespace-nowrap"
                  >
                    Update
                  </button>
                </form>
              )}
              {settingsErr && <p className="text-xs text-red-400">{settingsErr}</p>}
              {settingsMsg && <p className="text-xs text-emerald-400">{settingsMsg}</p>}
            </div>

            {hostInfo && (
              <div className="pt-4 border-t border-slate-800 space-y-3">
                <div className="text-xs font-medium text-slate-300">
                  Forward TCP port <span className="font-mono text-white">{hostInfo.port}</span>
                </div>

                <div className="space-y-1">
                  <div className="text-[11px] text-slate-400">Remote URL format</div>
                  <div className="px-3 py-2 rounded-lg border border-slate-700 bg-slate-950 flex items-center justify-between gap-2 text-xs">
                    <span className="font-mono text-white truncate">{hostInfo.publicUrl}</span>
                    <button
                      type="button"
                      onClick={() => copyUrl(hostInfo.publicUrl)}
                      className="text-slate-300 hover:text-white inline-flex items-center gap-1 shrink-0"
                    >
                      {copiedUrl === hostInfo.publicUrl ? (
                        <Check className="w-3 h-3 text-emerald-400" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      {copiedUrl === hostInfo.publicUrl ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                </div>

                {hostInfo.lanUrls.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[11px] text-slate-400">LAN forward target</div>
                    {hostInfo.lanUrls.map((url) => (
                      <div
                        key={url}
                        className="px-3 py-2 rounded-lg border border-slate-800 bg-slate-950 flex items-center justify-between gap-2 text-xs"
                      >
                        <span className="font-mono text-slate-300 truncate">{url}</span>
                        <button
                          type="button"
                          onClick={() => copyUrl(url)}
                          className="text-slate-300 hover:text-white inline-flex items-center gap-1 shrink-0"
                        >
                          {copiedUrl === url ? (
                            <Check className="w-3 h-3 text-emerald-400" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                          {copiedUrl === url ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            <form onSubmit={handleSaveServerSettings} className="pt-4 border-t border-slate-800 space-y-3">
              <div className="text-xs font-medium text-slate-300">Environment variables</div>
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor="env-port" className="block text-[11px] font-mono text-slate-400 mb-1">
                    PORT
                  </label>
                  <input
                    id="env-port"
                    type="number"
                    min={1}
                    max={65535}
                    required
                    value={envPortDraft}
                    onChange={(e) => setEnvPortDraft(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-lg border border-slate-700 bg-slate-950 text-xs font-mono text-white focus:border-blue-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="env-host" className="block text-[11px] font-mono text-slate-400 mb-1">
                    HOST
                  </label>
                  <input
                    id="env-host"
                    type="text"
                    required
                    value={envHostDraft}
                    onChange={(e) => setEnvHostDraft(e.target.value)}
                    className="w-full h-9 px-2.5 rounded-lg border border-slate-700 bg-slate-950 text-xs font-mono text-white focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>
              <div className="flex items-end gap-2">
                <div className="flex-1 min-w-0">
                  <div className="block text-[11px] font-mono text-slate-400 mb-1">
                    APP_URL <span className="font-sans text-slate-500">(port-based)</span>
                  </div>
                  <div className="w-full h-9 px-2.5 rounded-lg border border-slate-800 bg-slate-950/60 text-xs font-mono text-slate-300 flex items-center truncate">
                    {`http://PUBLIC-IP:${hostInfo?.port ?? (envPortDraft.trim() || '3000')}`}
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={envSaving}
                  className="h-9 px-3.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-xs font-medium text-white whitespace-nowrap"
                >
                  {envSaving ? 'Saving...' : 'Save settings'}
                </button>
              </div>
              {hostInfo && Number(envPortDraft) >= 1 && Number(envPortDraft) <= 65535 && Number(envPortDraft) !== hostInfo.port && (
                <p className="text-[11px] text-amber-300/80">
                  Updates to http://PUBLIC-IP:{Number(envPortDraft)} after restart.
                </p>
              )}
              {envErr && <p className="text-xs text-red-400">{envErr}</p>}
              {envMsg && <p className="text-xs text-emerald-400">{envMsg}</p>}
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
