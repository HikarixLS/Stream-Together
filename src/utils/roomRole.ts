import { MAPPED_PORT_STORAGE_KEY } from './mappedPortCandidate.ts';

const CLIENT_ID_STORAGE_KEY = 'st-client-id';
const CLIENT_ID_RE = /^[a-z0-9]{6,20}$/;
const ROOM_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export type RoomEntryRole = 'broadcaster' | 'viewer';

export const LEGACY_ROLE_STORAGE_KEYS: readonly string[] = [
  'st-host-flag',
  'st-role',
  'st-is-host',
  'st-host-id',
  'st-client-id',
  'isHost',
  'isStreamer',
  'role',
];

function randomClientId(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) {
    out += ROOM_ALPHABET[b % ROOM_ALPHABET.length];
  }
  return out;
}

function readStoredClientId(): string | null {
  try {
    const existing = sessionStorage.getItem(CLIENT_ID_STORAGE_KEY);
    if (existing && CLIENT_ID_RE.test(existing)) {
      return existing;
    }
  } catch {
    // Ignore storage access errors
  }
  return null;
}

export function getHostRoomFlagKey(roomId: string): string {
  return `st-host-${roomId.trim().toLowerCase()}`;
}

export function getOrCreateClientId(): string {
  const existing = readStoredClientId();
  if (existing) return existing;
  const created = randomClientId(10);
  try {
    sessionStorage.setItem(CLIENT_ID_STORAGE_KEY, created);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
  return created;
}

export function setHostRoomFlag(roomId: string): void {
  const cleanId = roomId.trim().toLowerCase();
  if (!cleanId) return;
  try {
    const token = `${getOrCreateClientId()}:${cleanId}`;
    sessionStorage.setItem(getHostRoomFlagKey(cleanId), token);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function clearHostRoomFlag(roomId?: string): void {
  try {
    if (roomId) {
      sessionStorage.removeItem(getHostRoomFlagKey(roomId));
    } else {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const key = sessionStorage.key(i);
        if (key && key.startsWith('st-host-')) {
          sessionStorage.removeItem(key);
        }
      }
    }
  } catch {
    // Ignore storage access errors
  }

  // Clear any legacy shared role keys from localStorage while strictly preserving st_mapped_port_fix
  try {
    if (typeof localStorage !== 'undefined') {
      for (const key of LEGACY_ROLE_STORAGE_KEYS) {
        if (key !== MAPPED_PORT_STORAGE_KEY) {
          localStorage.removeItem(key);
        }
      }
      if (roomId) {
        localStorage.removeItem(getHostRoomFlagKey(roomId));
      }
    }
  } catch {
    // Ignore storage access errors
  }
}

/**
 * Valid host token format: `${clientId}:${cleanRoomId}` where clientId belongs
 * to this exact tab's sessionStorage. Legacy shared values ("1") are ignored
 * so a viewer can never inherit broadcaster role from stale stored keys.
 */
export function isHostRoomFlag(roomId: string): boolean {
  const cleanId = roomId.trim().toLowerCase();
  if (!cleanId) return false;
  const clientId = readStoredClientId();
  if (!clientId) return false;
  try {
    const raw = sessionStorage.getItem(getHostRoomFlagKey(cleanId));
    return raw === `${clientId}:${cleanId}`;
  } catch {
    return false;
  }
}

export function resolveRoomEntryRole(roomId: string): RoomEntryRole {
  return isHostRoomFlag(roomId) ? 'broadcaster' : 'viewer';
}
