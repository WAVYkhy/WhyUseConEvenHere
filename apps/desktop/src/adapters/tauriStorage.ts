import {
    type AppSettings,
    dedupeKeys,
    DEFAULT_APP_SETTINGS,
    type EmoticonMetadata,
    type EmoticonPack,
    type MetadataStorage,
} from "@discordcon/core";
import { load, type Store } from "@tauri-apps/plugin-store";
import { isTauriRuntime } from "./tauriBridge";

const STORE_FILE = "store.json";
const PACKS_KEY = "packs";
const RECENT_KEY = "recent";
const FAVORITES_KEY = "favorites";
const SETTINGS_KEY = "settings";
const WINDOW_SIZE_KEY = "windowSize";
const MAX_RECENT = 40;

let storePromise: Promise<Store> | null = null;
let writeQueue: Promise<void> = Promise.resolve();

function getStore(): Promise<Store> {
    if (!storePromise) {
        storePromise = load(STORE_FILE);
    }
    return storePromise;
}

function enqueueWrite(task: (store: Store) => Promise<void>): Promise<void> {
    const next = writeQueue.then(async () => {
        const store = await getStore();
        await task(store);
        await store.save();
    });
    writeQueue = next.catch(() => {});
    return next;
}

function dedupePacks(packs: EmoticonPack[]): EmoticonPack[] {
    const seenPackIds = new Set<string>();
    const result: EmoticonPack[] = [];
    for (const pack of packs) {
        if (!pack || typeof pack.id !== "string" || seenPackIds.has(pack.id)) continue;
        seenPackIds.add(pack.id);
        const seenItemKeys = new Set<string>();
        const items = Array.isArray(pack.items)
            ? pack.items.filter(item => {
                  if (!item || typeof item.key !== "string" || seenItemKeys.has(item.key)) {
                      return false;
                  }
                  seenItemKeys.add(item.key);
                  return true;
              })
            : [];
        result.push(items.length === pack.items?.length ? pack : { ...pack, items });
    }
    return result;
}

function readBrowserJson<T>(key: string): T | null {
    try {
        const raw = localStorage.getItem(`discordcon:${key}`);
        return raw ? (JSON.parse(raw) as T) : null;
    } catch {
        return null;
    }
}

function writeBrowserJson(key: string, value: unknown): void {
    try {
        localStorage.setItem(`discordcon:${key}`, JSON.stringify(value));
    } catch {
        // Ignore storage errors in preview mode.
    }
}

export const tauriStorage: MetadataStorage = {
    async loadMetadata(): Promise<EmoticonMetadata> {
        if (!isTauriRuntime()) {
            const packs = readBrowserJson<EmoticonPack[]>(PACKS_KEY);
            const recent = readBrowserJson<string[]>(RECENT_KEY);
            const favorites = readBrowserJson<string[]>(FAVORITES_KEY);
            return {
                packs: Array.isArray(packs) ? dedupePacks(packs) : [],
                recent: Array.isArray(recent) ? dedupeKeys(recent).slice(0, MAX_RECENT) : [],
                favorites: Array.isArray(favorites) ? dedupeKeys(favorites) : [],
            };
        }
        const store = await getStore();
        const [packs, recent, favorites] = await Promise.all([
            store.get<EmoticonPack[]>(PACKS_KEY),
            store.get<string[]>(RECENT_KEY),
            store.get<string[]>(FAVORITES_KEY),
        ]);

        return {
            packs: Array.isArray(packs) ? dedupePacks(packs) : [],
            recent: Array.isArray(recent) ? dedupeKeys(recent).slice(0, MAX_RECENT) : [],
            favorites: Array.isArray(favorites) ? dedupeKeys(favorites) : [],
        };
    },

    async savePacks(packs: EmoticonPack[]): Promise<void> {
        const cleaned = dedupePacks(packs);
        if (!isTauriRuntime()) {
            writeBrowserJson(PACKS_KEY, cleaned);
            return;
        }
        await enqueueWrite(store => store.set(PACKS_KEY, cleaned));
    },

    async saveRecent(recent: string[]): Promise<void> {
        const cleaned = dedupeKeys(recent).slice(0, MAX_RECENT);
        if (!isTauriRuntime()) {
            writeBrowserJson(RECENT_KEY, cleaned);
            return;
        }
        await enqueueWrite(store => store.set(RECENT_KEY, cleaned));
    },

    async saveFavorites(favorites: string[]): Promise<void> {
        const cleaned = dedupeKeys(favorites);
        if (!isTauriRuntime()) {
            writeBrowserJson(FAVORITES_KEY, cleaned);
            return;
        }
        await enqueueWrite(store => store.set(FAVORITES_KEY, cleaned));
    },

    async loadSettings(): Promise<AppSettings> {
        if (!isTauriRuntime()) {
            const saved = readBrowserJson<Partial<AppSettings>>(SETTINGS_KEY);
            return {
                ...DEFAULT_APP_SETTINGS,
                ...(saved ?? {}),
            };
        }
        const store = await getStore();
        const saved = await store.get<Partial<AppSettings>>(SETTINGS_KEY);
        return {
            ...DEFAULT_APP_SETTINGS,
            ...(saved ?? {}),
        };
    },

    async saveSettings(settings: AppSettings): Promise<void> {
        if (!isTauriRuntime()) {
            writeBrowserJson(SETTINGS_KEY, settings);
            return;
        }
        await enqueueWrite(store => store.set(SETTINGS_KEY, settings));
    },
};

export interface WindowSizePreference {
    width: number;
    height: number;
}

export async function loadWindowSize(): Promise<WindowSizePreference | null> {
    if (!isTauriRuntime()) return null;
    const store = await getStore();
    const saved = await store.get<Partial<WindowSizePreference>>(WINDOW_SIZE_KEY);
    if (!saved || typeof saved.width !== "number" || typeof saved.height !== "number") {
        return null;
    }
    return { width: saved.width, height: saved.height };
}

export async function saveWindowSize(size: WindowSizePreference): Promise<void> {
    if (!isTauriRuntime()) return;
    await enqueueWrite(store => store.set(WINDOW_SIZE_KEY, size));
}

export interface MetadataState {
    packs: EmoticonPack[];
    recent: string[];
    favorites: string[];
}

export interface FullState extends MetadataState {
    settings: AppSettings;
}

export async function saveMetadataState(state: MetadataState): Promise<void> {
    const packs = dedupePacks(state.packs);
    const recent = dedupeKeys(state.recent).slice(0, MAX_RECENT);
    const favorites = dedupeKeys(state.favorites);
    if (!isTauriRuntime()) {
        writeBrowserJson(PACKS_KEY, packs);
        writeBrowserJson(RECENT_KEY, recent);
        writeBrowserJson(FAVORITES_KEY, favorites);
        return;
    }
    await enqueueWrite(async store => {
        await store.set(PACKS_KEY, packs);
        await store.set(RECENT_KEY, recent);
        await store.set(FAVORITES_KEY, favorites);
    });
}

export async function saveAllState(state: FullState): Promise<void> {
    const packs = dedupePacks(state.packs);
    const recent = dedupeKeys(state.recent).slice(0, MAX_RECENT);
    const favorites = dedupeKeys(state.favorites);
    if (!isTauriRuntime()) {
        writeBrowserJson(PACKS_KEY, packs);
        writeBrowserJson(RECENT_KEY, recent);
        writeBrowserJson(FAVORITES_KEY, favorites);
        writeBrowserJson(SETTINGS_KEY, state.settings);
        return;
    }
    await enqueueWrite(async store => {
        await store.set(PACKS_KEY, packs);
        await store.set(RECENT_KEY, recent);
        await store.set(FAVORITES_KEY, favorites);
        await store.set(SETTINGS_KEY, state.settings);
    });
}
