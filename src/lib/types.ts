/** Shared client/server types for the web viewer. */

export interface ApiChannel {
  id: string;
  name: string;
  group: string;
  logo?: string;
  tvgId?: string;
  resolver: string;
  /** 'embed' channels play through their upstream player page (framed). */
  playback?: 'proxy' | 'embed';
  /** Upstream player page for embed-mode channels. */
  embedUrl?: string;
}

export interface DirectInfo {
  url: string;
  expiresAt?: number;
  headers: Record<string, string>;
}

export interface SharePayload {
  channel: string;
  name: string;
  live: string;
  m3u8: string;
  playlist: string;
  direct?: DirectInfo | null;
  resolveError?: string;
  vlc: Record<string, string>;
  mpv: Record<string, string>;
}

export interface StatusInfo {
  version: string;
  node: string;
  uptimeSec: number;
  channels: number;
  memory: { rssMb: number; heapMb: number };
  cache: {
    playlists: { entries: number; max: number };
    segments: { entries: number; bytes: number };
    resolutions: { entries: number };
    headers: number;
  };
  config: {
    authRequired: boolean;
    shareTokenRequired: boolean;
    allowPrivateUpstreams: boolean;
    segCacheMb: number;
    segCacheTtlMs: number;
  };
}

export type OsChoice = 'posix' | 'powershell' | 'cmd';

export const OS_LABELS: Array<[OsChoice, string]> = [
  ['posix', 'Linux / macOS (sh)'],
  ['powershell', 'Windows (PowerShell)'],
  ['cmd', 'Windows (cmd.exe)'],
];
