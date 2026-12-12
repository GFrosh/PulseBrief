import { collection, deleteDoc, doc, getDocs, query, setDoc, where } from 'firebase/firestore';
import { auth, db, ensureSignedIn, firebaseConfig, firebaseMeta, isFirebaseConfigured } from '../config/firebase';
import type { PostCallBrief, SyncStatus } from '../types/session';

/**
 * Session persistence.
 *
 * Firestore is the source of truth when configured, with IndexedDB persistence
 * enabled in `config/firebase.ts` — so a brief captured while offline is written
 * to the local cache, appears immediately, and is flushed by the SDK on reconnect.
 *
 * `localStorage` is the always-available fallback so the demo never loses work,
 * even with no Firebase project, or in private-browsing modes where IndexedDB
 * multi-tab locking is unavailable.
 */

const LS_KEY = 'pulsebrief.sessions.v1';
const COLLECTION = 'sessions';

export interface StoredSession {
  id: string;
  savedAt: string;
  ownerUid?: string;
  brief: PostCallBrief;
}

function readLocal(): StoredSession[] {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as StoredSession[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocal(sessions: StoredSession[]): void {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(sessions.slice(0, 24)));
  } catch (error) {
    console.warn('[PulseBrief] localStorage write failed (quota or private mode).', error);
  }
}

export function listLocalSessions(ownerUid?: string): StoredSession[] {
  const all = readLocal();
  if (!ownerUid) return all;
  return all.filter((entry) => entry.ownerUid === ownerUid);
}

/**
 * Persist a brief. Returns the sync status the UI shows in the telemetry receipt.
 * Offline writes still land in the local cache and are queued by the SDK.
 */
export async function saveSession(brief: PostCallBrief, ownerUid?: string): Promise<SyncStatus> {
  const id = `session_${typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}_${Math.random().toString(36).slice(2)}`}`;
  const signedInUid = await ensureSignedIn().catch(() => null);
  const authenticatedUid = signedInUid && auth?.currentUser?.uid === signedInUid ? signedInUid : null;
  const resolvedUid = authenticatedUid ?? ownerUid ?? signedInUid ?? undefined;
  // Raw text stays in the active in-memory brief; history stores sanitized text only.
  const savedBrief: PostCallBrief = { ...brief, rawTranscript: '', syncStatus: 'SAVING' };
  const record: StoredSession = {
    id,
    savedAt: new Date().toISOString(),
    ownerUid: resolvedUid,
    brief: savedBrief,
  };

  writeLocal([record, ...readLocal()]);

  const finishLocalSave = (status: SyncStatus) => {
    writeLocal(readLocal().map((entry) => entry.id === id
      ? { ...entry, brief: { ...entry.brief, syncStatus: status } }
      : entry));
    return status;
  };

  if (!isFirebaseConfigured || !db) return finishLocalSave('LOCAL_ONLY');

  // Extension/offline fallback IDs are local identities, not Firebase Auth users.
  if (!authenticatedUid) {
    return finishLocalSave('LOCAL_ONLY');
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine && firebaseMeta.firestore !== 'persistent-local-cache') {
    return finishLocalSave('LOCAL_ONLY');
  }

  try {
    const uid = signedInUid;
    const write = setDoc(doc(db, COLLECTION, id), {
      ownerUid: uid,
      savedAt: record.savedAt,
      title: savedBrief.title,
      brief: { ...savedBrief, syncStatus: 'SYNCED' },
    });
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      // Firestore's persistent cache queues this write; don't keep the UI waiting
      // for its promise to resolve after the browser reconnects.
      void write.catch((error) => console.warn('[PulseBrief] Queued Firestore write failed.', error));
      return finishLocalSave('QUEUED_OFFLINE');
    }
    await write;
    return finishLocalSave('SYNCED');
  } catch (error) {
    console.warn('[PulseBrief] Firestore write queued locally — will retry when online.', error);
    return finishLocalSave('QUEUED_OFFLINE');
  }
}

/** Save a brief to this browser only, without attempting Firebase Auth or Firestore. */
export function saveSessionLocally(brief: PostCallBrief, ownerUid?: string): SyncStatus {
  const id = `session_${typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}_${Math.random().toString(36).slice(2)}`}`;
  const savedBrief: PostCallBrief = { ...brief, rawTranscript: '', syncStatus: 'LOCAL_ONLY' };
  writeLocal([{
    id,
    savedAt: new Date().toISOString(),
    ownerUid,
    brief: savedBrief,
  }, ...readLocal()]);
  return 'LOCAL_ONLY';
}

/** Recent briefs for the current identity (best-effort; local cache always works). */
export async function listSessions(ownerUid?: string): Promise<StoredSession[]> {
  if (!isFirebaseConfigured || !db) {
    return listLocalSessions(ownerUid);
  }
  try {
    const uid = await ensureSignedIn();
    if (!uid || auth?.currentUser?.uid !== uid) return listLocalSessions(ownerUid ?? uid ?? undefined);
    if (typeof navigator !== 'undefined' && !navigator.onLine) return listLocalSessions(ownerUid ?? uid);
    const snapshot = await getDocs(
      query(collection(db, COLLECTION), where('ownerUid', '==', uid)),
    );
    const remote = snapshot.docs
      .map((entry) => {
        const data = entry.data() as { savedAt?: string; brief?: PostCallBrief; ownerUid?: string };
        if (!data.brief) return null;
        if (ownerUid && data.ownerUid && data.ownerUid !== ownerUid) return null;
        const session: StoredSession = {
          id: entry.id,
          savedAt: data.savedAt ?? data.brief.createdAt,
          ownerUid: data.ownerUid,
          brief: data.brief,
        };
        return session;
      })
      .filter((entry): entry is StoredSession => entry !== null)
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt))
      .slice(0, 20);

    const sessionsById = new Map<string, StoredSession>();
    listLocalSessions(ownerUid).forEach((entry) => sessionsById.set(entry.id, entry));
    remote.forEach((entry) => sessionsById.set(entry.id, entry));
    return [...sessionsById.values()]
      .sort((a, b) => b.savedAt.localeCompare(a.savedAt))
      .slice(0, 20);
  } catch (error) {
    const code = (error as { code?: string })?.code ?? 'unknown';
    console.warn(
      `[PulseBrief] Firestore read failed (${code}) in project ${firebaseConfig.projectId || '(unconfigured)'} — check the deployed sessions/ownerUid rule and Firestore App Check enforcement. Showing local sessions.`,
      error,
    );
    return listLocalSessions(ownerUid);
  }
}

export async function deleteSession(sessionId: string): Promise<void> {
  writeLocal(readLocal().filter((entry) => entry.id !== sessionId));
  if (!isFirebaseConfigured || !db) {
    return;
  }
  try {
    const uid = await ensureSignedIn();
    if (!uid || auth?.currentUser?.uid !== uid) return;
    await deleteDoc(doc(db, COLLECTION, sessionId));
  } catch (error) {
    console.warn('[PulseBrief] Firestore delete failed — removed from local cache.', error);
  }
}

export const syncStatusLabel: Record<SyncStatus, string> = {
  SYNCED: 'Synced to Cloud Firestore',
  QUEUED_OFFLINE: 'Queued offline in IndexedDB',
  LOCAL_ONLY: 'Stored locally in this browser',
  SAVING: 'Writing session…',
};
