import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '../db';
import { providerKeys, type ProviderConfig } from './providers';

export { providerKeys };

/**
 * Beberapa API key per penyedia: key pertama di `apiKey`, sisanya di `moreKeys`.
 * Kalau key ditolak karena saldo/kuota habis, tidak berlaku, atau kena batas permintaan, permintaan diulang
 * dengan key berikutnya. Key yang bermasalah ditandai dan dipakai paling akhir sampai masa tandanya lewat
 * (habis/ditolak: 24 jam, batas permintaan: 1 menit), atau sampai "Cek ulang" berhasil.
 */

export type KeyProblem = 'spent' | 'bad' | 'rate';

export interface KeyMark {
  problem: KeyProblem;
  at: number;
  /** pesan dari penyedia (dipotong) */
  detail?: string;
}

type KeyState = Record<string, KeyMark>;

const STATE_KEY = 'keyState';
const DAY = 24 * 60 * 60 * 1000;
export const MARK_TTL: Record<KeyProblem, number> = { spent: DAY, bad: DAY, rate: 60 * 1000 };

/** Sidik key (FNV-1a) supaya key yang sama tidak disimpan dua kali di HP. */
export function keyId(providerId: string, key: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${providerId}:${(h >>> 0).toString(36)}:${key.length}`;
}

async function readState(): Promise<KeyState> {
  const row = await db.kv.get(STATE_KEY);
  return (row?.value as KeyState) ?? {};
}

/** Tanda yang masih berlaku untuk key ini (null = siap dipakai). */
export function activeMark(state: KeyState, providerId: string, key: string, now = Date.now()): KeyMark | null {
  const m = state[keyId(providerId, key)];
  return m && now - m.at < MARK_TTL[m.problem] ? m : null;
}

/** Urutan percobaan: key tanpa tanda (urut Pengaturan), lalu key bertanda (yang paling lama ditandai dulu). */
export async function orderedKeys(p: ProviderConfig): Promise<{ key: string; index: number; mark: KeyMark | null; stored: boolean }[]> {
  const state = await readState();
  const list = providerKeys(p).map((key, index) => ({ key, index, mark: activeMark(state, p.id, key), stored: keyId(p.id, key) in state }));
  return [...list.filter((x) => !x.mark), ...list.filter((x) => x.mark).sort((a, b) => a.mark!.at - b.mark!.at)];
}

export async function markKey(providerId: string, key: string, problem: KeyProblem, detail?: string): Promise<void> {
  const id = keyId(providerId, key);
  await db.transaction('rw', db.kv, async () => {
    const state = await readState();
    state[id] = { problem, at: Date.now(), detail: detail?.slice(0, 200) };
    await db.kv.put({ key: STATE_KEY, value: state });
  });
}

export async function clearKey(providerId: string, key: string): Promise<void> {
  const id = keyId(providerId, key);
  await db.transaction('rw', db.kv, async () => {
    const state = await readState();
    if (!(id in state)) return;
    delete state[id];
    await db.kv.put({ key: STATE_KEY, value: state });
  });
}

/** Status key untuk layar Pengaturan (ikut berubah saat key ditandai); undefined = masih dimuat. */
export function useKeyState(): KeyState | undefined {
  return useLiveQuery(readState, []);
}

export const PROBLEM_LABEL: Record<KeyProblem, string> = {
  spent: 'habis',
  bad: 'ditolak',
  rate: 'kena batas permintaan',
};

/* ---------- Pemberitahuan pindah key ---------- */

let notify: (text: string) => void = () => {};

/** Dipasang sekali oleh App (toast). */
export function setKeyNotifier(fn: (text: string) => void) {
  notify = fn;
}

export function notifySwitch(providerName: string, fromIndex: number, problem: KeyProblem, toIndex: number) {
  notify(`Key ${fromIndex + 1} ${providerName} ${PROBLEM_LABEL[problem]}, pindah ke key ${toIndex + 1}.`);
}

/* ---------- Jenis penolakan ---------- */

const QUOTA_RE = /quota|insufficient|balance|credit|billing|exceeded your current|out of (?:funds|tokens)|额度|余额|saldo|limit reached for (?:the )?(?:day|month)/i;

/** Penolakan yang disebabkan key (bukan isi permintaan); null = jangan ganti key. */
export function keyProblemOf(status: number, detail: string): KeyProblem | null {
  const quota = QUOTA_RE.test(detail);
  if (status === 402) return 'spent';
  if (status === 401 || status === 403) return quota ? 'spent' : 'bad';
  if (status === 429) return quota ? 'spent' : 'rate';
  if ((status === 400 || status === 422) && quota) return 'spent';
  return null;
}
