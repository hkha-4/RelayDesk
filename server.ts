import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';

dotenv.config();

interface PasswordRecord {
  salt: string;
  hash: string;
  updatedAt: string;
}

interface ServerSettings {
  port: number;
  host: string;
}

interface AuthStore {
  passwordHash: PasswordRecord | null;
  settings: ServerSettings;
}

interface SessionEntry {
  tokenHash: string;
  createdAt: number;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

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

interface AuthedSocket extends WebSocket {
  authenticated?: boolean;
  role?: 'host' | 'viewer';
  tokenHash?: string;
}

const IS_PACKAGED = (() => {
  const exeName = path.basename(process.execPath).toLowerCase();
  if (exeName === 'relaydesk.exe' || exeName === 'relaydesk') return true;
  try {
    return Boolean((process.getBuiltinModule?.('node:sea') as { isSea?: () => boolean } | undefined)?.isSea?.());
  } catch {
    return false;
  }
})();
const BASE_DIR = IS_PACKAGED ? path.dirname(process.execPath) : process.cwd();

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = '0.0.0.0';
const DATA_DIR = path.resolve(BASE_DIR, '.data');
const STORE_PATH = path.resolve(DATA_DIR, 'auth.json');
const SESSION_TTL_MS = 1000 * 60 * 60 * 12;
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_VIEWER_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_CACHED_DELTAS = 90;
const MAX_FAILED_LOGINS = 8;
const RATE_WINDOW_MS = 1000 * 60 * 5;
const BOOT_TIME = Date.now();

const PKT_KEYFRAME = 0x01;
const PKT_DELTA = 0x02;
const PKT_IMAGE = 0x03;

function hashToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function hashPassword(plain: string): PasswordRecord {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(plain, salt, 64).toString('hex');
  return { salt, hash, updatedAt: new Date().toISOString() };
}

function verifyPasswordHash(plain: string, record: PasswordRecord): boolean {
  try {
    const expected = Buffer.from(record.hash, 'hex');
    const actual = crypto.scryptSync(plain, record.salt, expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function verifySecretString(input: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function getEnvPassword(): string | null {
  const val = process.env.RELAY_PASSWORD?.trim();
  return val && val.length > 0 ? val : null;
}

function defaultSettings(): ServerSettings {
  return {
    port: DEFAULT_PORT,
    host: DEFAULT_HOST,
  };
}

function sanitizeHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  if (!cleaned) return DEFAULT_HOST;
  if (!/^[a-zA-Z0-9._:-]{1,120}$/.test(cleaned)) return null;
  return cleaned;
}

function parseSettingsPatch(
  raw: Record<string, unknown>,
  base: ServerSettings
): { settings?: ServerSettings; error?: string } {
  const next: ServerSettings = { ...base };

  if (raw.port !== undefined && raw.port !== '') {
    const parsedPort = Number(raw.port);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      return { error: 'Port must be a whole number between 1 and 65535.' };
    }
    next.port = parsedPort;
  }

  if (raw.host !== undefined) {
    const host = sanitizeHost(raw.host);
    if (!host) {
      return { error: 'Bind address must be a valid IP or hostname (e.g. 0.0.0.0 or 127.0.0.1).' };
    }
    next.host = host;
  }

  return { settings: next };
}

function loadStore(): AuthStore {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const base = defaultSettings();
  if (!fs.existsSync(STORE_PATH)) {
    return { passwordHash: null, settings: base };
  }
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as { passwordHash?: PasswordRecord | null; settings?: unknown };
    const rawSettings =
      parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)
        ? (parsed.settings as Record<string, unknown>)
        : {};
    const checked = parseSettingsPatch(rawSettings, base);
    return {
      passwordHash: parsed.passwordHash ?? null,
      settings: checked.settings ?? base,
    };
  } catch {
    return { passwordHash: null, settings: base };
  }
}

function saveStore(next: AuthStore): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const tmpPath = path.resolve(DATA_DIR, `auth.${process.pid}.${Date.now()}.tmp`);
  if (!tmpPath.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid write path');
  }
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), 'utf-8');
  fs.renameSync(tmpPath, STORE_PATH);
}

function getLanUrls(port: number): string[] {
  const interfaces = os.networkInterfaces();
  const urls: string[] = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        urls.push(`http://${entry.address}:${port}`);
      }
    }
  }
  return Array.from(new Set(urls));
}

function formatPublicUrl(port: number): string {
  return `http://PUBLIC-IP:${port}`;
}

function getClientIp(req: Request): string {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function getBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const val = header.slice(7).trim();
  return val.length > 0 ? val : null;
}

function emptyStreamMeta(): StreamMeta {
  return {
    active: false,
    mode: 'webcodecs',
    codec: null,
    description: null,
    width: 0,
    height: 0,
    fps: 0,
    startedAt: null,
    remoteControl: false,
  };
}

const store = loadStore();
const envPort = Number(process.env.PORT);
const PORT =
  Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535
    ? envPort
    : store.settings.port || DEFAULT_PORT;
const HOST = sanitizeHost(process.env.HOST) || store.settings.host || DEFAULT_HOST;
function buildHostInfoPayload() {
  const publicUrl = formatPublicUrl(PORT);
  return {
    port: PORT,
    host: HOST,
    publicUrl,
    lanUrls: getLanUrls(PORT),
    managedByEnv: Boolean(getEnvPassword()),
    settings: {
      port: store.settings.port,
      host: store.settings.host,
      restartRequired: store.settings.port !== PORT || store.settings.host !== HOST,
    },
    stream: streamMeta,
    viewers: getViewerCount(),
  };
}

const sessions = new Map<string, SessionEntry>();
const rateLimits = new Map<string, RateBucket>();

let hostSocket: AuthedSocket | null = null;
let latestImageFrame: Buffer | null = null;
let latestKeyframe: Buffer | null = null;
let deltasSinceKeyframe: Buffer[] = [];
let streamMeta: StreamMeta = emptyStreamMeta();

function clearFrameCache(): void {
  latestImageFrame = null;
  latestKeyframe = null;
  deltasSinceKeyframe = [];
}

function isPasswordConfigured(): boolean {
  return Boolean(getEnvPassword() || store.passwordHash);
}

function createSession(): string {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(rawToken);
  sessions.set(tokenHash, { tokenHash, createdAt: Date.now() });
  return rawToken;
}

function isValidSessionToken(token: string | null): SessionEntry | null {
  if (!token) return null;
  const entry = sessions.get(hashToken(token));
  if (!entry) return null;
  if (Date.now() - entry.createdAt > SESSION_TTL_MS) {
    sessions.delete(entry.tokenHash);
    return null;
  }
  return entry;
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isPasswordConfigured()) {
    res.status(403).json({ error: 'Set an access password first.' });
    return;
  }
  const session = isValidSessionToken(getBearerToken(req));
  if (!session) {
    res.status(401).json({ error: 'Password required.' });
    return;
  }
  next();
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '64kb' }));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: MAX_FRAME_BYTES,
  perMessageDeflate: false, // avoid zlib CPU overhead on real-time 60 fps video
});

function getViewerCount(): number {
  let count = 0;
  for (const rawClient of wss.clients) {
    const client = rawClient as AuthedSocket;
    if (client.readyState === WebSocket.OPEN && client.authenticated && client.role === 'viewer') {
      count += 1;
    }
  }
  return count;
}

function broadcastJson(payload: Record<string, unknown>, target?: 'viewer' | 'host'): void {
  const msg = JSON.stringify(payload);
  for (const rawClient of wss.clients) {
    const client = rawClient as AuthedSocket;
    if (client.readyState !== WebSocket.OPEN || !client.authenticated) continue;
    if (target && client.role !== target) continue;
    client.send(msg);
  }
}

const AUTO_BROADCAST_ENABLED =
  process.platform === 'win32' &&
  (process.env.AUTO_BROADCAST || '').trim().toLowerCase() !== 'false';
const NATIVE_FRAME_MAGIC = Buffer.from('RIMG', 'ascii');
const MAX_NATIVE_BUFFER_BYTES = MAX_FRAME_BYTES + 64;
const AGENT_SCRIPT_PATH = path.resolve(DATA_DIR, 'relaydesk-agent.ps1');
const CAPTURE_LOG_PATH = path.resolve(DATA_DIR, 'capture.log');
const MAX_LOG_BYTES = 64 * 1024;

const KEY_TO_VK: Record<string, { vk: number; ext?: boolean }> = {
  Backspace: { vk: 0x08 },
  Tab: { vk: 0x09 },
  Enter: { vk: 0x0d },
  NumpadEnter: { vk: 0x0d, ext: true },
  ShiftLeft: { vk: 0xa0 },
  ShiftRight: { vk: 0xa1 },
  ControlLeft: { vk: 0xa2 },
  ControlRight: { vk: 0xa3, ext: true },
  AltLeft: { vk: 0xa4 },
  AltRight: { vk: 0xa5, ext: true },
  Pause: { vk: 0x13 },
  CapsLock: { vk: 0x14 },
  Escape: { vk: 0x1b },
  Space: { vk: 0x20 },
  PageUp: { vk: 0x21, ext: true },
  PageDown: { vk: 0x22, ext: true },
  End: { vk: 0x23, ext: true },
  Home: { vk: 0x24, ext: true },
  ArrowLeft: { vk: 0x25, ext: true },
  ArrowUp: { vk: 0x26, ext: true },
  ArrowRight: { vk: 0x27, ext: true },
  ArrowDown: { vk: 0x28, ext: true },
  PrintScreen: { vk: 0x2c, ext: true },
  Insert: { vk: 0x2d, ext: true },
  Delete: { vk: 0x2e, ext: true },
  MetaLeft: { vk: 0x5b, ext: true },
  MetaRight: { vk: 0x5c, ext: true },
  ContextMenu: { vk: 0x5d, ext: true },
  NumLock: { vk: 0x90, ext: true },
  ScrollLock: { vk: 0x91 },
  Semicolon: { vk: 0xba },
  Equal: { vk: 0xbb },
  Comma: { vk: 0xbc },
  Minus: { vk: 0xbd },
  Period: { vk: 0xbe },
  Slash: { vk: 0xbf },
  Backquote: { vk: 0xc0 },
  BracketLeft: { vk: 0xdb },
  Backslash: { vk: 0xdc },
  BracketRight: { vk: 0xdd },
  Quote: { vk: 0xde },
  NumpadMultiply: { vk: 0x6a },
  NumpadAdd: { vk: 0x6b },
  NumpadSubtract: { vk: 0x6d },
  NumpadDecimal: { vk: 0x6e },
  NumpadDivide: { vk: 0x6f, ext: true },
};
for (let i = 0; i < 26; i++) {
  KEY_TO_VK[`Key${String.fromCharCode(65 + i)}`] = { vk: 0x41 + i };
}
for (let i = 0; i <= 9; i++) {
  KEY_TO_VK[`Digit${i}`] = { vk: 0x30 + i };
  KEY_TO_VK[`Numpad${i}`] = { vk: 0x60 + i };
}
for (let i = 1; i <= 12; i++) {
  KEY_TO_VK[`F${i}`] = { vk: 0x6f + i };
}

const WIN_AGENT_SCRIPT = `$ErrorActionPreference = 'Stop'
$source = @"
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public static class RelayHostAgent {
  [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] private static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] private static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] private static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] private static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] private static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
  [DllImport("gdi32.dll")] private static extern bool BitBlt(IntPtr hdcDest, int xDest, int yDest, int w, int h, IntPtr hdcSrc, int xSrc, int ySrc, int rop);
  [DllImport("winmm.dll")] private static extern uint timeBeginPeriod(uint uPeriod);
  [DllImport("winmm.dll")] private static extern uint timeEndPeriod(uint uPeriod);

  private const int SRCCOPY = 0x00CC0020;
  private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  private const uint MOUSEEVENTF_LEFTUP = 0x0004;
  private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  private const uint MOUSEEVENTF_WHEEL = 0x0800;
  private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  private const uint KEYEVENTF_KEYUP = 0x0002;

  private static volatile bool _running = true;
  private static int _left = 0;
  private static int _top = 0;
  private static int _width = 1920;
  private static int _height = 1080;
  private static volatile int _targetMs = 16;
  private static volatile int _maxWidth = 1280;
  private static volatile int _jpegQuality = 54;

  private static void ReleaseAll() {
    mouse_event(MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
    mouse_event(MOUSEEVENTF_RIGHTUP, 0, 0, 0, UIntPtr.Zero);
    mouse_event(MOUSEEVENTF_MIDDLEUP, 0, 0, 0, UIntPtr.Zero);
    byte[] mods = new byte[] { 0xA0, 0xA1, 0xA2, 0xA3, 0xA4, 0xA5, 0x5B, 0x5C };
    for (int i = 0; i < mods.Length; i++) {
      keybd_event(mods[i], 0, KEYEVENTF_KEYUP, UIntPtr.Zero);
    }
  }

  private static void MoveNormalized(double nx, double ny) {
    if (nx < 0) nx = 0; if (nx > 1) nx = 1;
    if (ny < 0) ny = 0; if (ny > 1) ny = 1;
    int w = _width > 1 ? _width - 1 : 0;
    int h = _height > 1 ? _height - 1 : 0;
    int x = _left + (int)Math.Round(nx * w);
    int y = _top + (int)Math.Round(ny * h);
    SetCursorPos(x, y);
  }

  private static void MouseButton(int btn, bool down) {
    uint flag = 0;
    if (btn == 0) flag = down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
    else if (btn == 1) flag = down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
    else if (btn == 2) flag = down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
    if (flag != 0) mouse_event(flag, 0, 0, 0, UIntPtr.Zero);
  }

  private static void InputLoop() {
    try {
      string line;
      while (_running && (line = Console.In.ReadLine()) != null) {
        if (line.Length == 0) continue;
        string[] parts = line.Split(' ');
        string cmd = parts[0];
        if (cmd == "M" && parts.Length == 3) {
          double nx, ny;
          if (double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out nx) &&
              double.TryParse(parts[2], NumberStyles.Float, CultureInfo.InvariantCulture, out ny)) {
            MoveNormalized(nx, ny);
          }
        } else if ((cmd == "MD" || cmd == "MU") && parts.Length == 2) {
          int btn;
          if (int.TryParse(parts[1], out btn)) {
            MouseButton(btn, cmd == "MD");
          }
        } else if (cmd == "MW" && parts.Length == 2) {
          int delta;
          if (int.TryParse(parts[1], out delta)) {
            if (delta < -1200) delta = -1200;
            if (delta > 1200) delta = 1200;
            mouse_event(MOUSEEVENTF_WHEEL, 0, 0, delta, UIntPtr.Zero);
          }
        } else if ((cmd == "KD" || cmd == "KU") && parts.Length >= 2) {
          int vk;
          if (int.TryParse(parts[1], out vk) && vk >= 1 && vk <= 254) {
            uint flags = cmd == "KU" ? KEYEVENTF_KEYUP : 0;
            if (parts.Length >= 3 && parts[2] == "1") flags |= KEYEVENTF_EXTENDEDKEY;
            keybd_event((byte)vk, 0, flags, UIntPtr.Zero);
          }
        } else if (cmd == "CFG" && parts.Length == 4) {
          int mw, q, tm;
          if (int.TryParse(parts[1], out mw) && int.TryParse(parts[2], out q) && int.TryParse(parts[3], out tm)) {
            if (mw >= 640 && mw <= 3840) _maxWidth = mw;
            if (q >= 30 && q <= 90) _jpegQuality = q;
            if (tm >= 12 && tm <= 100) _targetMs = tm;
          }
        } else if (cmd == "REL") {
          ReleaseAll();
        }
      }
    } catch {
    } finally {
      ReleaseAll();
      _running = false;
    }
  }

  private static ImageCodecInfo GetJpegEncoder() {
    ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
    for (int i = 0; i < codecs.Length; i++) {
      if (codecs[i].MimeType == "image/jpeg") return codecs[i];
    }
    return null;
  }

  public static void Run() {
    try { SetProcessDPIAware(); } catch {}
    bool highResTimer = false;
    try { timeBeginPeriod(1); highResTimer = true; } catch {}

    ImageCodecInfo jpegCodec = GetJpegEncoder();
    if (jpegCodec == null) throw new Exception("JPEG encoder unavailable.");

    int activeQuality = _jpegQuality;
    EncoderParameters encParams = new EncoderParameters(1);
    encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)activeQuality);

    Thread inputThread = new Thread(new ThreadStart(InputLoop));
    inputThread.IsBackground = true;
    inputThread.Start();

    BufferedStream stdout = new BufferedStream(Console.OpenStandardOutput(), 512 * 1024);
    MemoryStream ms = new MemoryStream(512 * 1024);
    byte[] header = new byte[12];
    header[0] = 0x52; header[1] = 0x49; header[2] = 0x4D; header[3] = 0x47;

    System.Diagnostics.Stopwatch sw = new System.Diagnostics.Stopwatch();
    Bitmap srcBmp = null; Graphics srcGfx = null;
    Bitmap outBmp = null; Graphics outGfx = null;
    int lastSrcW = 0, lastSrcH = 0, lastOutW = 0, lastOutH = 0;

    try {
      while (_running) {
        sw.Restart();
        int curQuality = _jpegQuality;
        if (curQuality != activeQuality) {
          encParams.Dispose();
          encParams = new EncoderParameters(1);
          encParams.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)curQuality);
          activeQuality = curQuality;
        }

        Rectangle b = SystemInformation.VirtualScreen;
        _left = b.Left; _top = b.Top; _width = b.Width; _height = b.Height;
        if (b.Width <= 0 || b.Height <= 0) { Thread.Sleep(150); continue; }

        int maxWidth = _maxWidth;
        int outW = b.Width;
        int outH = b.Height;
        if (outW > maxWidth) {
          outH = (int)Math.Round(outH * (maxWidth / (double)outW));
          outW = maxWidth;
        }

        if (b.Width != lastSrcW || b.Height != lastSrcH || outW != lastOutW || outH != lastOutH) {
          if (srcGfx != null) srcGfx.Dispose();
          if (srcBmp != null) srcBmp.Dispose();
          if (outGfx != null) outGfx.Dispose();
          if (outBmp != null) outBmp.Dispose();
          srcBmp = new Bitmap(b.Width, b.Height, PixelFormat.Format32bppRgb);
          srcGfx = Graphics.FromImage(srcBmp);
          if (outW != b.Width || outH != b.Height) {
            outBmp = new Bitmap(outW, outH, PixelFormat.Format32bppRgb);
            outGfx = Graphics.FromImage(outBmp);
            outGfx.CompositingMode = CompositingMode.SourceCopy;
            outGfx.CompositingQuality = CompositingQuality.HighSpeed;
            outGfx.SmoothingMode = SmoothingMode.None;
            outGfx.PixelOffsetMode = PixelOffsetMode.HighSpeed;
            outGfx.InterpolationMode = InterpolationMode.Low;
          } else {
            outBmp = null; outGfx = null;
          }
          lastSrcW = b.Width; lastSrcH = b.Height;
          lastOutW = outW; lastOutH = outH;
        }

        IntPtr deskDc = GetDC(IntPtr.Zero);
        if (deskDc != IntPtr.Zero) {
          IntPtr dstDc = IntPtr.Zero;
          try {
            dstDc = srcGfx.GetHdc();
            BitBlt(dstDc, 0, 0, b.Width, b.Height, deskDc, b.Left, b.Top, SRCCOPY);
          } finally {
            if (dstDc != IntPtr.Zero) srcGfx.ReleaseHdc(dstDc);
            ReleaseDC(IntPtr.Zero, deskDc);
          }
        }

        ms.SetLength(0);
        if (outBmp != null) {
          outGfx.DrawImage(srcBmp, 0, 0, outW, outH);
          outBmp.Save(ms, jpegCodec, encParams);
        } else {
          srcBmp.Save(ms, jpegCodec, encParams);
        }

        int len = (int)ms.Length;
        if (len > 0 && len < 4194300) {
          header[4] = (byte)(outW & 0xFF);
          header[5] = (byte)((outW >> 8) & 0xFF);
          header[6] = (byte)(outH & 0xFF);
          header[7] = (byte)((outH >> 8) & 0xFF);
          header[8] = (byte)(len & 0xFF);
          header[9] = (byte)((len >> 8) & 0xFF);
          header[10] = (byte)((len >> 16) & 0xFF);
          header[11] = (byte)((len >> 24) & 0xFF);
          stdout.Write(header, 0, 12);
          stdout.Write(ms.GetBuffer(), 0, len);
          stdout.Flush();
        }

        int wait = _targetMs - (int)sw.ElapsedMilliseconds;
        if (wait > 1) Thread.Sleep(wait);
      }
    } finally {
      ReleaseAll();
      if (highResTimer) { try { timeEndPeriod(1); } catch {} }
      if (srcGfx != null) srcGfx.Dispose();
      if (srcBmp != null) srcBmp.Dispose();
      if (outGfx != null) outGfx.Dispose();
      if (outBmp != null) outBmp.Dispose();
      ms.Dispose();
      encParams.Dispose();
    }
  }
}
"@
Add-Type -TypeDefinition $source -ReferencedAssemblies @('System.Drawing', 'System.Windows.Forms')
[RelayHostAgent]::Run()
`;

function appendCaptureLog(line: string): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const existingSize = fs.existsSync(CAPTURE_LOG_PATH) ? fs.statSync(CAPTURE_LOG_PATH).size : 0;
    const entry = `[${new Date().toISOString()}] ${line}\n`;
    if (existingSize > MAX_LOG_BYTES) {
      fs.writeFileSync(CAPTURE_LOG_PATH, entry, 'utf-8');
    } else {
      fs.appendFileSync(CAPTURE_LOG_PATH, entry, 'utf-8');
    }
  } catch {
    // ignore logging failure
  }
}

function getPowerShellPath(): string {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const full = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(full) ? full : 'powershell.exe';
}

let nativeCaptureProc: ChildProcess | null = null;
let nativeCaptureRestartTimer: ReturnType<typeof setTimeout> | null = null;
let nativeCaptureActive = false;
let nativeCaptureError: string | null = null;
let nativeFrameCount = 0;
let nativeFpsWindowStart = 0;

function sendNativeInput(cmd: string): void {
  const stdin = nativeCaptureProc?.stdin;
  if (!nativeCaptureActive || !stdin || !stdin.writable || stdin.destroyed) return;
  try {
    stdin.write(`${cmd}\n`);
  } catch {
    // ignore closed pipe race
  }
}

function isBrowserHostBroadcasting(): boolean {
  return Boolean(
    hostSocket &&
      hostSocket.readyState === WebSocket.OPEN &&
      streamMeta.active &&
      !nativeCaptureActive
  );
}

function shouldRunAutoCapture(): boolean {
  return AUTO_BROADCAST_ENABLED && getViewerCount() > 0 && !isBrowserHostBroadcasting();
}

function stopNativeCapture(clearStream = true): void {
  if (nativeCaptureRestartTimer) {
    clearTimeout(nativeCaptureRestartTimer);
    nativeCaptureRestartTimer = null;
  }
  const proc = nativeCaptureProc;
  nativeCaptureProc = null;
  if (proc) {
    try {
      proc.stdin?.end('REL\n');
    } catch {
      // ignore closed pipe
    }
    try {
      proc.kill();
    } catch {
      // ignore already exited
    }
  }
  if (nativeCaptureActive) {
    nativeCaptureActive = false;
    nativeFrameCount = 0;
    if (clearStream && !isBrowserHostBroadcasting()) {
      clearFrameCache();
      streamMeta = emptyStreamMeta();
      broadcastStatus();
    }
  }
}

function broadcastBinaryFrameToViewers(buf: Buffer, pktType: number): void {
  for (const rawClient of wss.clients) {
    const client = rawClient as AuthedSocket;
    if (
      client.readyState !== WebSocket.OPEN ||
      !client.authenticated ||
      client.role !== 'viewer'
    ) {
      continue;
    }
    // Always prioritize keyframes even if a slow viewer has buffered frames
    if (pktType !== PKT_KEYFRAME && client.bufferedAmount >= MAX_VIEWER_BUFFER_BYTES) {
      continue;
    }
    client.send(buf, { binary: true, compress: false });
  }
}

function startNativeCapture(): void {
  if (nativeCaptureProc || !shouldRunAutoCapture()) return;
  if (nativeCaptureRestartTimer) {
    clearTimeout(nativeCaptureRestartTimer);
    nativeCaptureRestartTimer = null;
  }

  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(AGENT_SCRIPT_PATH, WIN_AGENT_SCRIPT, 'utf-8');
  } catch (err) {
    nativeCaptureError = `Failed to write agent script: ${err instanceof Error ? err.message : String(err)}`;
    appendCaptureLog(nativeCaptureError);
    broadcastStatus();
    return;
  }

  const psExe = getPowerShellPath();
  let proc: ChildProcess;
  try {
    proc = spawn(
      psExe,
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        AGENT_SCRIPT_PATH,
      ],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );
    proc.stdin?.on('error', () => {});
  } catch (err) {
    nativeCaptureError = `Failed to launch PowerShell: ${err instanceof Error ? err.message : String(err)}`;
    appendCaptureLog(nativeCaptureError);
    broadcastStatus();
    return;
  }

  nativeCaptureProc = proc;
  nativeCaptureActive = true;
  nativeCaptureError = null;
  nativeFrameCount = 0;
  nativeFpsWindowStart = Date.now();
  clearFrameCache();
  appendCaptureLog(`Started Windows host agent (${psExe})`);

  let rxBuf: Buffer = Buffer.alloc(0);
  let stderrTail = '';

  proc.stdout?.on('data', (chunk: Buffer) => {
    if (proc !== nativeCaptureProc || !nativeCaptureActive) return;
    if (rxBuf.length + chunk.length > MAX_NATIVE_BUFFER_BYTES) {
      rxBuf = Buffer.alloc(0);
    }
    rxBuf = rxBuf.length === 0 ? chunk : Buffer.concat([rxBuf, chunk]);

    while (rxBuf.length >= 12) {
      const magicIdx = rxBuf.indexOf(NATIVE_FRAME_MAGIC);
      if (magicIdx === -1) {
        rxBuf = rxBuf.length > 3 ? rxBuf.subarray(rxBuf.length - 3) : rxBuf;
        return;
      }
      if (magicIdx > 0) {
        rxBuf = rxBuf.subarray(magicIdx);
      }
      if (rxBuf.length < 12) return;

      const width = rxBuf.readUInt16LE(4);
      const height = rxBuf.readUInt16LE(6);
      const length = rxBuf.readUInt32LE(8);
      if (length === 0 || length >= MAX_FRAME_BYTES) {
        rxBuf = rxBuf.subarray(4);
        continue;
      }
      if (rxBuf.length < 12 + length) return;

      const pkt = Buffer.allocUnsafe(1 + length);
      pkt[0] = PKT_IMAGE;
      rxBuf.copy(pkt, 1, 12, 12 + length);
      rxBuf = rxBuf.subarray(12 + length);

      if (!nativeCaptureActive || isBrowserHostBroadcasting()) return;

      latestImageFrame = pkt;
      nativeCaptureError = null;
      nativeFrameCount += 1;
      const now = Date.now();
      const elapsed = now - nativeFpsWindowStart;
      const wasActive = streamMeta.active;
      const dimsChanged = streamMeta.width !== width || streamMeta.height !== height;
      let shouldNotify =
        !wasActive || dimsChanged || streamMeta.mode !== 'image' || !streamMeta.remoteControl;

      if (elapsed >= 1000) {
        const measuredFps = Math.max(1, Math.round((nativeFrameCount * 1000) / elapsed));
        if (Math.abs(measuredFps - streamMeta.fps) >= 2) {
          shouldNotify = true;
        }
        streamMeta = {
          active: true,
          mode: 'image',
          codec: null,
          description: null,
          width,
          height,
          fps: measuredFps,
          startedAt: streamMeta.startedAt || new Date().toISOString(),
          remoteControl: true,
        };
        nativeFrameCount = 0;
        nativeFpsWindowStart = now;
      } else if (shouldNotify) {
        streamMeta = {
          active: true,
          mode: 'image',
          codec: null,
          description: null,
          width,
          height,
          fps: streamMeta.fps || 20,
          startedAt: streamMeta.startedAt || new Date().toISOString(),
          remoteControl: true,
        };
      }

      if (shouldNotify) {
        broadcastStatus();
      }
      broadcastBinaryFrameToViewers(pkt, PKT_IMAGE);
    }
  });

  proc.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf-8').trim();
    if (!text) return;
    stderrTail = `${stderrTail}\n${text}`.trim().slice(-1200);
    appendCaptureLog(`stderr: ${text}`);
  });

  proc.on('error', (err) => {
    nativeCaptureError = err.message;
    appendCaptureLog(`process error: ${err.message}`);
    broadcastStatus();
  });

  proc.on('close', (code) => {
    if (proc === nativeCaptureProc) {
      nativeCaptureProc = null;
      const wasActive = nativeCaptureActive;
      nativeCaptureActive = false;
      if (code !== 0 && code !== null) {
        const detail = stderrTail || `Host agent exited with code ${code}`;
        nativeCaptureError = detail.split('\n')[0].slice(0, 260);
        appendCaptureLog(`exited code=${code}: ${detail}`);
      }
      if (wasActive && !isBrowserHostBroadcasting()) {
        clearFrameCache();
        streamMeta = emptyStreamMeta();
        broadcastStatus();
      }
      if (shouldRunAutoCapture()) {
        nativeCaptureRestartTimer = setTimeout(() => {
          nativeCaptureRestartTimer = null;
          startNativeCapture();
        }, 2500);
        nativeCaptureRestartTimer.unref();
      }
    }
  });
}

function syncAutoCapture(): void {
  if (shouldRunAutoCapture()) {
    startNativeCapture();
  } else {
    stopNativeCapture(!isBrowserHostBroadcasting());
  }
}

process.on('exit', () => stopNativeCapture(false));
process.on('SIGINT', () => {
  stopNativeCapture(false);
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopNativeCapture(false);
  process.exit(0);
});

function broadcastStatus(): void {
  broadcastJson({
    type: 'status',
    stream: streamMeta,
    viewers: getViewerCount(),
    hasHost: Boolean(
      nativeCaptureActive || (hostSocket && hostSocket.readyState === WebSocket.OPEN)
    ),
    captureError: nativeCaptureError,
  });
}

function disconnectAllSockets(reason: string): void {
  stopNativeCapture(false);
  for (const rawClient of wss.clients) {
    const client = rawClient as AuthedSocket;
    try {
      if (client.readyState === WebSocket.OPEN) {
        client.send(JSON.stringify({ type: 'auth:required' }));
      }
      client.close(4001, reason);
    } catch {
      // ignore close race
    }
  }
  hostSocket = null;
  clearFrameCache();
  streamMeta = emptyStreamMeta();
}

wss.on('connection', (rawWs, req) => {
  // Disable Nagle's algorithm so 60 fps frames flush immediately over TCP
  req.socket.setNoDelay(true);

  const ws = rawWs as AuthedSocket;
  ws.authenticated = false;

  const authTimeout = setTimeout(() => {
    if (!ws.authenticated) {
      ws.close(4001, 'Authentication timeout');
    }
  }, 5000);

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      if (!ws.authenticated || ws.role !== 'host' || ws !== hostSocket) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (buf.length < 2 || buf.length > MAX_FRAME_BYTES) return;

      const pktType = buf[0];
      if (pktType === PKT_KEYFRAME) {
        latestKeyframe = buf;
        deltasSinceKeyframe = [];
      } else if (pktType === PKT_DELTA) {
        if (latestKeyframe && deltasSinceKeyframe.length < MAX_CACHED_DELTAS) {
          deltasSinceKeyframe.push(buf);
        }
      } else if (pktType === PKT_IMAGE) {
        latestImageFrame = buf;
      } else {
        return;
      }

      broadcastBinaryFrameToViewers(buf, pktType);
      return;
    }

    let msg: {
      type?: string;
      token?: string;
      role?: string;
      mode?: string;
      codec?: string;
      description?: string | null;
      width?: number;
      height?: number;
      fps?: number;
      action?: string;
      x?: number;
      y?: number;
      button?: number;
      deltaY?: number;
      code?: string;
      preset?: string;
    };
    try {
      msg = JSON.parse(data.toString()) as typeof msg;
    } catch {
      return;
    }

    if (msg.type === 'auth') {
      const token = typeof msg.token === 'string' ? msg.token.trim() : '';
      const session = isValidSessionToken(token);
      if (!session || !isPasswordConfigured()) {
        ws.send(JSON.stringify({ type: 'auth:error', message: 'Invalid or expired session.' }));
        ws.close(4001, 'Unauthorized');
        return;
      }

      clearTimeout(authTimeout);
      ws.authenticated = true;
      ws.tokenHash = session.tokenHash;
      ws.role = msg.role === 'host' ? 'host' : 'viewer';

      if (ws.role === 'host') {
        if (hostSocket && hostSocket !== ws && hostSocket.readyState === WebSocket.OPEN) {
          hostSocket.send(JSON.stringify({ type: 'host:replaced' }));
          hostSocket.close(4002, 'Replaced by another broadcaster');
        }
        hostSocket = ws;
      }

      ws.send(
        JSON.stringify({
          type: 'auth:ok',
          role: ws.role,
          stream: streamMeta,
          viewers: getViewerCount(),
          captureError: nativeCaptureError,
        })
      );

      if (ws.role === 'viewer' && streamMeta.active) {
        if (streamMeta.mode === 'webcodecs') {
          if (latestKeyframe && deltasSinceKeyframe.length < MAX_CACHED_DELTAS) {
            ws.send(latestKeyframe, { binary: true, compress: false });
            for (const delta of deltasSinceKeyframe) {
              ws.send(delta, { binary: true, compress: false });
            }
          }
          if (hostSocket && hostSocket.readyState === WebSocket.OPEN) {
            hostSocket.send(JSON.stringify({ type: 'request:keyframe' }));
          }
        } else if (latestImageFrame) {
          ws.send(latestImageFrame, { binary: true, compress: false });
        }
      }

      broadcastStatus();
      syncAutoCapture();
      return;
    }

    if (!ws.authenticated) return;

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }

    if (ws.role === 'viewer' && msg.type === 'request:keyframe') {
      if (hostSocket && hostSocket.readyState === WebSocket.OPEN) {
        hostSocket.send(JSON.stringify({ type: 'request:keyframe' }));
      }
      return;
    }

    if (ws.role === 'viewer' && nativeCaptureActive) {
      if (msg.type === 'input:mouse') {
        const x = Number(msg.x);
        const y = Number(msg.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          const nx = Math.max(0, Math.min(1, x)).toFixed(4);
          const ny = Math.max(0, Math.min(1, y)).toFixed(4);
          sendNativeInput(`M ${nx} ${ny}`);
        }
        if (msg.action === 'down' || msg.action === 'up') {
          const btn = Number(msg.button);
          if (btn === 0 || btn === 1 || btn === 2) {
            sendNativeInput(`${msg.action === 'down' ? 'MD' : 'MU'} ${btn}`);
          }
        }
        return;
      }

      if (msg.type === 'input:wheel') {
        const rawDelta = Number(msg.deltaY);
        if (Number.isFinite(rawDelta) && rawDelta !== 0) {
          const wheel = Math.max(-1200, Math.min(1200, Math.round(-rawDelta)));
          sendNativeInput(`MW ${wheel}`);
        }
        return;
      }

      if (msg.type === 'input:key') {
        if ((msg.action === 'down' || msg.action === 'up') && typeof msg.code === 'string') {
          const mapped = KEY_TO_VK[msg.code];
          if (mapped) {
            sendNativeInput(
              `${msg.action === 'down' ? 'KD' : 'KU'} ${mapped.vk} ${mapped.ext ? 1 : 0}`
            );
          }
        }
        return;
      }

      if (msg.type === 'input:release') {
        sendNativeInput('REL');
        return;
      }

      if (msg.type === 'input:preset' && typeof msg.preset === 'string') {
        if (msg.preset === 'fast') {
          sendNativeInput('CFG 960 45 16');
        } else if (msg.preset === 'smooth') {
          sendNativeInput('CFG 1280 54 16');
        } else if (msg.preset === 'sharp') {
          sendNativeInput('CFG 1920 68 16');
        }
        return;
      }
    }

    if (ws.role === 'host' && ws === hostSocket) {
      if (msg.type === 'stream:start' || msg.type === 'stream:meta') {
        if (nativeCaptureActive) {
          stopNativeCapture(false);
        }
        if (msg.type === 'stream:start') {
          clearFrameCache();
        }
        const mode: StreamMeta['mode'] =
          msg.mode === 'image' ? 'image' : msg.mode === 'webcodecs' ? 'webcodecs' : streamMeta.mode;
        const codec =
          typeof msg.codec === 'string' && msg.codec.length <= 64
            ? msg.codec
            : streamMeta.codec;
        const description =
          msg.description === null
            ? null
            : typeof msg.description === 'string' && msg.description.length <= 4096
              ? msg.description
              : streamMeta.description;
        const width = Number.isFinite(msg.width)
          ? Math.max(0, Math.min(7680, Math.round(msg.width!)))
          : streamMeta.width;
        const height = Number.isFinite(msg.height)
          ? Math.max(0, Math.min(4320, Math.round(msg.height!)))
          : streamMeta.height;
        const fps = Number.isFinite(msg.fps)
          ? Math.max(0, Math.min(120, Math.round(msg.fps!)))
          : streamMeta.fps;
        streamMeta = {
          active: true,
          mode,
          codec: mode === 'webcodecs' ? codec : null,
          description: mode === 'webcodecs' ? description : null,
          width,
          height,
          fps,
          startedAt:
            streamMeta.active && streamMeta.startedAt
              ? streamMeta.startedAt
              : new Date().toISOString(),
          remoteControl: false,
        };
        broadcastStatus();
        return;
      }

      if (msg.type === 'stream:stop') {
        clearFrameCache();
        streamMeta = emptyStreamMeta();
        broadcastStatus();
        syncAutoCapture();
      }
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimeout);
    if (ws.role === 'viewer' && nativeCaptureActive) {
      sendNativeInput('REL');
    }
    if (ws === hostSocket) {
      hostSocket = null;
      if (!nativeCaptureActive) {
        clearFrameCache();
        streamMeta = emptyStreamMeta();
      }
    }
    broadcastStatus();
    syncAutoCapture();
  });
});

// ---- API Routes ----

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    uptimeSeconds: Math.floor((Date.now() - BOOT_TIME) / 1000),
    broadcasting: streamMeta.active,
    fps: streamMeta.fps,
    mode: streamMeta.mode,
    remoteControl: Boolean(streamMeta.remoteControl),
    viewers: getViewerCount(),
    autoBroadcast: {
      enabled: AUTO_BROADCAST_ENABLED,
      active: nativeCaptureActive,
      error: nativeCaptureError,
    },
  });
});

app.get('/api/auth/status', (_req, res) => {
  const configured = isPasswordConfigured();
  res.json({
    passwordConfigured: configured,
    managedByEnv: Boolean(getEnvPassword()),
    ...(!configured
      ? {
          defaults: {
            port: PORT,
            host: HOST,
          },
        }
      : {}),
  });
});

app.post('/api/auth/setup', (req, res) => {
  if (isPasswordConfigured()) {
    res.status(409).json({ error: 'Password is already set.' });
    return;
  }
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (password.length < 6 || password.length > 128) {
    res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
    return;
  }
  const parsed = parseSettingsPatch(
    (req.body?.settings && typeof req.body.settings === 'object' ? req.body.settings : {}) as Record<string, unknown>,
    store.settings
  );
  if (parsed.error || !parsed.settings) {
    res.status(400).json({ error: parsed.error || 'Invalid settings.' });
    return;
  }
  store.passwordHash = hashPassword(password);
  store.settings = parsed.settings;
  saveStore(store);
  const token = createSession();
  res.status(201).json({
    token,
    passwordConfigured: true,
    restartRequired: store.settings.port !== PORT || store.settings.host !== HOST,
  });
});

app.post('/api/auth/login', (req, res) => {
  if (!isPasswordConfigured()) {
    res.status(403).json({ error: 'Set an access password first.' });
    return;
  }

  const ip = getClientIp(req);
  const now = Date.now();
  const bucket = rateLimits.get(ip);
  if (bucket && bucket.resetAt > now && bucket.count >= MAX_FAILED_LOGINS) {
    res.status(429).json({ error: 'Too many failed attempts. Wait a few minutes and try again.' });
    return;
  }

  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const envPass = getEnvPassword();
  const valid = envPass
    ? verifySecretString(password, envPass)
    : Boolean(store.passwordHash && verifyPasswordHash(password, store.passwordHash));

  if (!valid) {
    if (!bucket || bucket.resetAt <= now) {
      rateLimits.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    } else {
      bucket.count += 1;
    }
    res.status(401).json({ error: 'Incorrect password.' });
    return;
  }

  rateLimits.delete(ip);
  const token = createSession();
  res.json({ token });
});

app.post('/api/auth/logout', (req, res) => {
  const token = getBearerToken(req);
  if (token) {
    const hash = hashToken(token);
    sessions.delete(hash);
    for (const rawClient of wss.clients) {
      const client = rawClient as AuthedSocket;
      if (client.tokenHash === hash) {
        client.close(4001, 'Signed out');
      }
    }
  }
  res.json({ ok: true });
});

app.post('/api/auth/change-password', requireAuth, (req, res) => {
  if (getEnvPassword()) {
    res.status(400).json({ error: 'Password is managed by the RELAY_PASSWORD environment variable.' });
    return;
  }
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (password.length < 6 || password.length > 128) {
    res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
    return;
  }
  store.passwordHash = hashPassword(password);
  saveStore(store);
  sessions.clear();
  disconnectAllSockets('Password updated');
  const token = createSession();
  res.json({ ok: true, token });
});

app.get('/api/host-info', requireAuth, (_req, res) => {
  res.json(buildHostInfoPayload());
});

app.post('/api/settings', requireAuth, (req, res) => {
  const parsed = parseSettingsPatch(
    (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>,
    store.settings
  );
  if (parsed.error || !parsed.settings) {
    res.status(400).json({ error: parsed.error || 'Invalid settings.' });
    return;
  }
  store.settings = parsed.settings;
  saveStore(store);
  res.json(buildHostInfoPayload());
});

app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
  if (err && 'status' in err && (err as { status?: number }).status === 400) {
    res.status(400).json({ error: 'Invalid JSON payload.' });
    return;
  }
  next(err);
});

async function startServer() {
  if (!IS_PACKAGED && process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(BASE_DIR, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  if (IS_PACKAGED) {
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
  }

  server.on('error', (err) => {
    console.error('Server error:', err);
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    console.log(`RelayDesk listening on http://${HOST}:${PORT}`);
    for (const url of getLanUrls(PORT)) {
      console.log(`  LAN URL: ${url}`);
    }
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
