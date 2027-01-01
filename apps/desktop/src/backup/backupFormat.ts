import {
    type AppSettings,
    DEFAULT_APP_SETTINGS,
    dedupeKeys,
    type EmoticonItem,
    type EmoticonPack,
    type EmoticonSource,
    type ResizeOption,
    type ThemeMode,
} from "@discordcon/core";

export const BACKUP_SCHEMA_VERSION = 1;
export const MAX_RECENT_BACKUP = 40;

const THEMES: readonly ThemeMode[] = ["system", "light", "dark"];
const RESIZE_OPTIONS: readonly ResizeOption[] = [120, 160, 0];

export interface BackupData {
    packs: EmoticonPack[];
    recent: string[];
    favorites: string[];
    settings: AppSettings;
}

export interface BackupFile {
    app: "discordcon";
    kind: "backup";
    schemaVersion: 1;
    exportedAt: string;
    appVersion: string | null;
    data: BackupData;
}

export interface BackupCounts {
    packs: number;
    items: number;
    favorites: number;
    recent: number;
}

export interface MergeStats {
    addedPacks: number;
    addedItems: number;
    addedFavorites: number;
}

export type BackupImportMode = "merge" | "overwrite";

export interface BackupImportPreview {
    backup: BackupFile;
    counts: BackupCounts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEmoticonSource(value: unknown): value is EmoticonSource {
    return value === "arca" || value === "dc";
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function sanitizeKeyList(raw: unknown, limit?: number): string[] {
    if (!Array.isArray(raw)) return [];
    const strings = raw.filter((value): value is string => typeof value === "string" && value.length > 0);
    const deduped = dedupeKeys(strings);
    return limit === undefined ? deduped : deduped.slice(0, limit);
}

export function sanitizeBackupSettings(raw: unknown): AppSettings {
    const settings: AppSettings = { ...DEFAULT_APP_SETTINGS };
    if (!isRecord(raw)) return settings;

    const resize = raw.resizeOption;
    if (RESIZE_OPTIONS.includes(resize as ResizeOption)) {
        settings.resizeOption = resize as ResizeOption;
    }
    if (typeof raw.shortcut === "string" && raw.shortcut.trim().length > 0) {
        settings.shortcut = raw.shortcut;
    }
    if (typeof raw.autoStart === "boolean") {
        settings.autoStart = raw.autoStart;
    }
    if (THEMES.includes(raw.theme as ThemeMode)) {
        settings.theme = raw.theme as ThemeMode;
    }
    return settings;
}

export function sanitizeBackupPacks(raw: unknown): EmoticonPack[] {
    if (!Array.isArray(raw)) return [];

    const seenPackIds = new Set<string>();
    const packs: EmoticonPack[] = [];

    for (const rawPack of raw) {
        if (!isRecord(rawPack)) continue;
        const source = rawPack.source;
        const packId = rawPack.packId;
        if (!isEmoticonSource(source)) continue;
        if (typeof packId !== "string" || packId.trim().length === 0 || /[\r\n]/.test(packId)) {
            continue;
        }
        const id = `${source}:${packId}`;
        if (rawPack.id !== id || seenPackIds.has(id)) continue;
        if (typeof rawPack.title !== "string" || !Array.isArray(rawPack.items)) continue;

        const seenItemKeys = new Set<string>();
        const items: EmoticonItem[] = [];
        for (const rawItem of rawPack.items) {
            if (!isRecord(rawItem)) continue;
            if (typeof rawItem.id !== "string" || rawItem.id.length === 0) continue;
            const key = `${id}:${rawItem.id}`;
            if (rawItem.key !== key) continue;
            if (rawItem.source !== source || rawItem.packId !== packId) continue;
            if (typeof rawItem.mediaUrl !== "string" || rawItem.mediaUrl.length === 0) continue;
            if (rawItem.type !== "image" && rawItem.type !== "video") continue;
            if (seenItemKeys.has(key)) continue;

            seenItemKeys.add(key);
            const item: EmoticonItem = {
                id: rawItem.id,
                key,
                source,
                packId,
                mediaUrl: rawItem.mediaUrl,
                type: rawItem.type,
            };
            if (typeof rawItem.title === "string") item.title = rawItem.title;
            if (typeof rawItem.posterUrl === "string") item.posterUrl = rawItem.posterUrl;
            if (typeof rawItem.origUrl === "string") item.origUrl = rawItem.origUrl;
            if (typeof rawItem.ext === "string") item.ext = rawItem.ext;
            items.push(item);
        }
        if (items.length === 0) continue;

        seenPackIds.add(id);
        const pack: EmoticonPack = {
            id,
            source,
            packId,
            title: rawPack.title,
            items,
            addedAt: isFiniteNumber(rawPack.addedAt) ? rawPack.addedAt : 0,
        };
        if (typeof rawPack.thumbnailUrl === "string") pack.thumbnailUrl = rawPack.thumbnailUrl;
        if (isFiniteNumber(rawPack.lastRefreshedAt)) pack.lastRefreshedAt = rawPack.lastRefreshedAt;
        if (isFiniteNumber(rawPack.expiresAt)) pack.expiresAt = rawPack.expiresAt;
        packs.push(pack);
    }

    return packs;
}

export function createBackupFile(
    data: {
        packs: EmoticonPack[];
        recent: string[];
        favorites: string[];
        settings: AppSettings;
    },
    appVersion: string | null,
    now: Date = new Date()
): BackupFile {
    return {
        app: "discordcon",
        kind: "backup",
        schemaVersion: BACKUP_SCHEMA_VERSION,
        exportedAt: now.toISOString(),
        appVersion,
        data: {
            packs: sanitizeBackupPacks(data.packs),
            recent: sanitizeKeyList(data.recent, MAX_RECENT_BACKUP),
            favorites: sanitizeKeyList(data.favorites),
            settings: sanitizeBackupSettings(data.settings),
        },
    };
}

export function parseBackupFile(
    text: string
): { ok: true; backup: BackupFile } | { ok: false; error: string } {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch {
        return { ok: false, error: "백업 파일이 올바른 JSON 형식이 아닙니다." };
    }

    if (!isRecord(raw) || raw.app !== "discordcon" || raw.kind !== "backup") {
        return { ok: false, error: "이 앱의 백업 파일이 아닙니다." };
    }
    if (raw.schemaVersion !== BACKUP_SCHEMA_VERSION) {
        return { ok: false, error: "지원하지 않는 백업 파일 버전입니다." };
    }
    if (!isRecord(raw.data) || !Array.isArray(raw.data.packs)) {
        return { ok: false, error: "백업 파일 형식이 손상되었습니다." };
    }

    const packs = sanitizeBackupPacks(raw.data.packs);
    if (raw.data.packs.length > 0 && packs.length === 0) {
        return { ok: false, error: "백업 파일에 유효한 팩이 없습니다." };
    }

    return {
        ok: true,
        backup: {
            app: "discordcon",
            kind: "backup",
            schemaVersion: BACKUP_SCHEMA_VERSION,
            exportedAt: typeof raw.exportedAt === "string" ? raw.exportedAt : "",
            appVersion: typeof raw.appVersion === "string" ? raw.appVersion : null,
            data: {
                packs,
                recent: sanitizeKeyList(raw.data.recent, MAX_RECENT_BACKUP),
                favorites: sanitizeKeyList(raw.data.favorites),
                settings: sanitizeBackupSettings(raw.data.settings),
            },
        },
    };
}

export function countBackupItems(data: BackupData): BackupCounts {
    return {
        packs: data.packs.length,
        items: data.packs.reduce((total, pack) => total + pack.items.length, 0),
        favorites: data.favorites.length,
        recent: data.recent.length,
    };
}

export function mergeBackupData(
    current: { packs: EmoticonPack[]; recent: string[]; favorites: string[] },
    backup: BackupData
): {
    packs: EmoticonPack[];
    recent: string[];
    favorites: string[];
    stats: MergeStats;
} {
    const packs = current.packs.map(pack => ({ ...pack, items: [...pack.items] }));
    const packIndex = new Map<string, number>(packs.map((pack, index) => [pack.id, index]));

    let addedPacks = 0;
    let addedItems = 0;
    for (const backupPack of backup.packs) {
        const existingIndex = packIndex.get(backupPack.id);
        if (existingIndex === undefined) {
            packIndex.set(backupPack.id, packs.length);
            packs.push({ ...backupPack, items: [...backupPack.items] });
            addedPacks += 1;
            addedItems += backupPack.items.length;
            continue;
        }
        const existing = packs[existingIndex];
        const existingKeys = new Set(existing.items.map(item => item.key));
        const newItems = backupPack.items.filter(item => !existingKeys.has(item.key));
        if (newItems.length > 0) {
            packs[existingIndex] = { ...existing, items: [...existing.items, ...newItems] };
            addedItems += newItems.length;
        }
    }

    const currentFavorites = new Set(current.favorites);
    const addedFavorites = new Set(
        backup.favorites.filter(key => !currentFavorites.has(key))
    ).size;

    return {
        packs,
        recent: dedupeKeys([...current.recent, ...backup.recent]).slice(0, MAX_RECENT_BACKUP),
        favorites: dedupeKeys([...current.favorites, ...backup.favorites]),
        stats: { addedPacks, addedItems, addedFavorites },
    };
}

export function makeBackupFileName(now: Date): string {
    const pad = (value: number) => String(value).padStart(2, "0");
    const stamp =
        `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
        `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `discordcon-backup-${stamp}.json`;
}

export function withShortcutRollbackNote(message: string, restored: boolean): string {
    return restored
        ? `${message} (단축키는 기존 값으로 되돌렸습니다.)`
        : `${message} 기존 단축키 복원에도 실패했습니다. 앱을 재시작하거나 설정에서 다시 지정해주세요.`;
}
