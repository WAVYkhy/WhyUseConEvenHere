import {
    addRecentKey,
    type AppSettings,
    clearBinaryCache,
    DEFAULT_APP_SETTINGS,
    deleteCachedBlobsByPrefix,
    type EmoticonItem,
    type EmoticonPack,
    fetchPackMetadata,
    getOrFetchPreviewBlob,
    getOrFetchThumbnailBlob,
    invalidateCachedThumbnail,
    isArcaBusyError,
    isArcaLoginRequiredError,
    isArcaRateLimitedError,
    parsePackInput,
    prepareEmoticonForUpload,
    refreshPack,
    type ResizeOption,
    toggleFavoriteKey,
} from "@discordcon/core";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
    type BackupFile,
    type BackupImportMode,
    type BackupImportPreview,
    countBackupItems,
    createBackupFile,
    makeBackupFileName,
    mergeBackupData,
    parseBackupFile,
    withShortcutRollbackNote,
} from "../backup/backupFormat";
import { openBackupFile, saveBackupFile } from "../adapters/backupFile";
import {
    copyMediaToClipboard,
    hideOverlayWindow,
    isTauriRuntime,
    registerOverlayShortcut,
    setAutostartEnabled,
    tauriBridge,
} from "../adapters/tauriBridge";
import {
    saveAllState,
    saveMetadataState,
    tauriStorage,
} from "../adapters/tauriStorage";
import { checkAndAutoInstallUpdate } from "../adapters/updater";
import { beginResizeDrag, startWindowSizeTracking } from "../adapters/windowSize";
import { AddPackPanel, PackBar } from "./PackManager";
import { SettingsModal } from "./SettingsModal";

type ActiveTab = "recent" | "favorites" | "add" | string;

interface ToastState {
    text: string;
    variant: "success" | "error" | "info";
}

function getErrorMessage(err: unknown, fallback: string): string {
    if (err instanceof Error && err.message) return err.message;
    if (typeof err === "string" && err.trim().length > 0) return err;
    return fallback;
}

async function tryRestoreShortcut(shortcut: string): Promise<boolean> {
    try {
        await registerOverlayShortcut(shortcut);
        return true;
    } catch {
        return false;
    }
}

function PackTabThumb({
    pack,
    onPackUpdated,
}: {
    pack: EmoticonPack;
    onPackUpdated: (updated: EmoticonPack) => void;
}) {
    const [src, setSrc] = useState<string | null>(null);
    const firstItem = pack.items[0];

    useEffect(() => {
        if (!firstItem) return;
        let cancelled = false;
        let objectUrl: string | null = null;

        getOrFetchThumbnailBlob(tauriBridge, firstItem, pack, onPackUpdated)
            .then(blob => {
                if (cancelled) return;
                objectUrl = URL.createObjectURL(blob);
                setSrc(objectUrl);
            })
            .catch(() => {});

        return () => {
            cancelled = true;
            setSrc(null);
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [pack.id, pack.lastRefreshedAt, firstItem?.key, onPackUpdated]);

    if (src) {
        return <img className="dc-ke-tab-thumb" src={src} alt={pack.title} />;
    }
    return <span style={{ fontSize: 12, fontWeight: 700 }}>{pack.title.slice(0, 2)}</span>;
}

const EmoticonTile = React.memo(function EmoticonTile({
    item,
    pack,
    isFavorite,
    isBusy,
    onSelect,
    onToggleFavorite,
    onPackUpdated,
}: {
    item: EmoticonItem;
    pack: EmoticonPack;
    isFavorite: boolean;
    isBusy: boolean;
    onSelect: (item: EmoticonItem, pack: EmoticonPack) => void;
    onToggleFavorite: (key: string) => void;
    onPackUpdated: (updated: EmoticonPack) => void;
}) {
    const tileRef = useRef<HTMLDivElement | null>(null);
    const [visible, setVisible] = useState(false);
    const [hovered, setHovered] = useState(false);
    const [posterSrc, setPosterSrc] = useState<string | null>(null);
    const [posterIsVideo, setPosterIsVideo] = useState(false);
    const [previewSrc, setPreviewSrc] = useState<string | null>(null);
    const [isVideoPreview, setIsVideoPreview] = useState(false);
    const [failed, setFailed] = useState(false);
    const [retryCount, setRetryCount] = useState(0);
    const autoRetriedRef = useRef(false);
    const isAnimated = item.type === "video" || item.ext === "gif" || item.ext === "webp";

    useEffect(() => {
        autoRetriedRef.current = false;
        setRetryCount(0);
    }, [item.key, pack.lastRefreshedAt]);

    useEffect(() => {
        const el = tileRef.current;
        if (!el) return;

        let active = true;
        const markVisibleIfInView = () => {
            if (!active) return;
            const rect = el.getBoundingClientRect();
            if (
                rect.width > 0 &&
                rect.height > 0 &&
                rect.bottom >= -120 &&
                rect.top <= window.innerHeight + 120
            ) {
                setVisible(true);
            }
        };

        const observer = new IntersectionObserver(
            entries => {
                if (entries.some(e => e.isIntersecting)) {
                    setVisible(true);
                    observer.disconnect();
                }
            },
            { rootMargin: "120px" }
        );
        observer.observe(el);
        markVisibleIfInView();

        // Re-check when the hidden Tauri overlay window becomes visible/focused.
        const onWindowReveal = () => markVisibleIfInView();
        window.addEventListener("focus", onWindowReveal);
        document.addEventListener("visibilitychange", onWindowReveal);

        return () => {
            active = false;
            observer.disconnect();
            window.removeEventListener("focus", onWindowReveal);
            document.removeEventListener("visibilitychange", onWindowReveal);
        };
    }, [item.key]);

    useEffect(() => {
        if (!visible) return;
        let cancelled = false;
        let objectUrl: string | null = null;

        setFailed(false);
        getOrFetchThumbnailBlob(tauriBridge, item, pack, onPackUpdated)
            .then(blob => {
                if (cancelled) return;
                objectUrl = URL.createObjectURL(blob);
                setPosterIsVideo(blob.type.startsWith("video/"));
                setPosterSrc(objectUrl);
            })
            .catch(() => {
                if (!cancelled) setFailed(true);
            });

        return () => {
            cancelled = true;
            setPosterSrc(null);
            setPosterIsVideo(false);
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [visible, item.key, item.posterUrl, item.mediaUrl, pack.lastRefreshedAt, retryCount, onPackUpdated]);

    useEffect(() => {
        if (!hovered || !isAnimated) return;
        let cancelled = false;
        let objectUrl: string | null = null;

        getOrFetchPreviewBlob(tauriBridge, item, pack, onPackUpdated)
            .then(blob => {
                if (cancelled) return;
                objectUrl = URL.createObjectURL(blob);
                setIsVideoPreview(blob.type.startsWith("video/"));
                setPreviewSrc(objectUrl);
            })
            .catch(() => {});

        return () => {
            cancelled = true;
            setPreviewSrc(null);
            setIsVideoPreview(false);
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [hovered, isAnimated, item.key, item.mediaUrl, item.origUrl, pack.lastRefreshedAt, onPackUpdated]);

    const handlePosterError = () => {
        if (hovered && previewSrc) {
            setPreviewSrc(null);
            setIsVideoPreview(false);
            return;
        }
        if (!autoRetriedRef.current) {
            autoRetriedRef.current = true;
            setPosterSrc(null);
            setPosterIsVideo(false);
            void invalidateCachedThumbnail(item.key).finally(() => {
                setRetryCount(c => c + 1);
            });
            return;
        }
        setPosterSrc(null);
        setPosterIsVideo(false);
        setFailed(true);
    };

    const showingPreview = Boolean(hovered && previewSrc);
    const activeSrc = showingPreview ? previewSrc : posterSrc;
    const renderAsVideo = showingPreview ? isVideoPreview : posterIsVideo;

    return (
        <div
            ref={tileRef}
            className={`dc-ke-item${isBusy ? " busy" : ""}`}
            title={item.title || `${pack.title} #${item.id}`}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onClick={() => {
                if (failed) {
                    setRetryCount(c => c + 1);
                }
                onSelect(item, pack);
            }}
        >
            {activeSrc ? (
                renderAsVideo ? (
                    <video
                        className="dc-ke-item-img"
                        src={activeSrc}
                        autoPlay={showingPreview}
                        loop
                        muted
                        playsInline
                        onError={handlePosterError}
                    />
                ) : (
                    <img
                        className="dc-ke-item-img"
                        src={activeSrc}
                        alt={item.title || item.id}
                        draggable={false}
                        onError={handlePosterError}
                    />
                )
            ) : (
                <span className="dc-ke-item-placeholder">{failed ? "실패" : "..."}</span>
            )}
            {isAnimated ? (
                <span className="dc-ke-badge">
                    {item.type === "video" ? "움짤" : item.ext?.toUpperCase()}
                </span>
            ) : null}
            <button
                type="button"
                className={`dc-ke-fav-btn${isFavorite ? " is-fav" : ""}`}
                title={isFavorite ? "즐겨찾기 해제" : "즐겨찾기 추가"}
                onClick={e => {
                    e.stopPropagation();
                    onToggleFavorite(item.key);
                }}
            >
                {isFavorite ? "★" : "☆"}
            </button>
        </div>
    );
});

export function EmoticonPicker() {
    const [packs, setPacks] = useState<EmoticonPack[]>([]);
    const [recent, setRecent] = useState<string[]>([]);
    const [favorites, setFavorites] = useState<string[]>([]);
    const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
    const [loaded, setLoaded] = useState(false);

    const [activeTab, setActiveTab] = useState<ActiveTab>("recent");
    const [search, setSearch] = useState("");
    const [resizeSize, setResizeSize] = useState<ResizeOption>(120);
    const [busyKey, setBusyKey] = useState<string | null>(null);
    const busyKeyRef = useRef<string | null>(null);
    const resizeSizeRef = useRef<ResizeOption>(120);
    resizeSizeRef.current = resizeSize;

    const [packUrlInput, setPackUrlInput] = useState("");
    const [addingPack, setAddingPack] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [addError, setAddError] = useState<string | null>(null);

    const [settingsOpen, setSettingsOpen] = useState(
        () => typeof window !== "undefined" && new URLSearchParams(window.location.search).get("settings") === "1"
    );
    const [toast, setToast] = useState<ToastState | null>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const toastTimerRef = useRef<number | null>(null);

    const notify = useCallback((text: string, variant: "success" | "error" | "info" = "info") => {
        setToast({ text, variant });
        if (toastTimerRef.current) {
            window.clearTimeout(toastTimerRef.current);
        }
        toastTimerRef.current = window.setTimeout(() => {
            setToast(null);
        }, 2500);
    }, []);

    useEffect(() => {
        const root = document.documentElement;
        if (settings.theme === "light" || settings.theme === "dark") {
            root.dataset.theme = settings.theme;
            return;
        }

        const media = window.matchMedia("(prefers-color-scheme: dark)");
        const applySystemTheme = () => {
            root.dataset.theme = media.matches ? "dark" : "light";
        };
        applySystemTheme();

        media.addEventListener("change", applySystemTheme);
        return () => media.removeEventListener("change", applySystemTheme);
    }, [settings.theme]);

    useEffect(() => startWindowSizeTracking(), []);

    useEffect(() => {
        Promise.all([tauriStorage.loadMetadata(), tauriStorage.loadSettings()]).then(
            ([meta, loadedSettings]) => {
                setPacks(meta.packs);
                setRecent(meta.recent);
                setFavorites(meta.favorites);
                setSettings(loadedSettings);
                setResizeSize(loadedSettings.resizeOption);

                if (loadedSettings.shortcut && loadedSettings.shortcut !== "Alt+E") {
                    void registerOverlayShortcut(loadedSettings.shortcut).catch(err => {
                        notify(err instanceof Error ? err.message : String(err), "error");
                    });
                }

                if (meta.packs.length === 0) {
                    setActiveTab("add");
                } else if (meta.recent.length === 0) {
                    setActiveTab(meta.packs[0].id);
                }
                setLoaded(true);

                // Heal arca packs that were persisted with 0 items by the old empty-API bug.
                const brokenArcaPacks = meta.packs.filter(
                    pack => pack.source === "arca" && pack.items.length === 0
                );
                if (brokenArcaPacks.length > 0) {
                    void (async () => {
                        const HEAL_BACKOFF_KEY = "discordcon.arcaHealFailedAt";
                        const HEAL_BACKOFF_MS = 24 * 60 * 60 * 1000;
                        let healFailedAt: Record<string, number> = {};
                        try {
                            healFailedAt = JSON.parse(localStorage.getItem(HEAL_BACKOFF_KEY) || "{}");
                        } catch {
                            healFailedAt = {};
                        }
                        const saveHealBackoff = () => {
                            try {
                                localStorage.setItem(HEAL_BACKOFF_KEY, JSON.stringify(healFailedAt));
                            } catch {
                                // Backoff is best-effort only.
                            }
                        };
                        const now = Date.now();
                        for (const pack of brokenArcaPacks) {
                            if (now - (healFailedAt[pack.id] ?? 0) < HEAL_BACKOFF_MS) continue;
                            try {
                                const updated = await refreshPack(tauriBridge, pack);
                                if (updated.items.length === 0) {
                                    healFailedAt[pack.id] = Date.now();
                                    saveHealBackoff();
                                    continue;
                                }
                                delete healFailedAt[pack.id];
                                saveHealBackoff();
                                await deleteCachedBlobsByPrefix(`${updated.id}:`);
                                setPacks(prev => {
                                    const next = prev.map(p => (p.id === updated.id ? updated : p));
                                    void tauriStorage.savePacks(next);
                                    return next;
                                });
                            } catch (err) {
                                // Busy is transient; login-required means stop until the user
                                // logs in. Neither should burn a 24h backoff entry.
                                if (isArcaBusyError(err)) continue;
                                if (isArcaRateLimitedError(err) || isArcaLoginRequiredError(err)) {
                                    break;
                                }
                                healFailedAt[pack.id] = Date.now();
                                saveHealBackoff();
                            }
                        }
                    })();
                }

                void checkAndAutoInstallUpdate({
                    silent: true,
                    onStatus: (msg, variant) => notify(msg, variant ?? "info"),
                });
            }
        );
    }, [notify]);

    useEffect(() => {
        const onWindowFocus = () => {
            searchInputRef.current?.focus();
        };
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                if (settingsOpen) {
                    return;
                }
                void hideOverlayWindow();
            }
        };
        window.addEventListener("focus", onWindowFocus);
        window.addEventListener("keydown", onKeyDown);

        const unlistenSettings = isTauriRuntime()
            ? listen("open-settings", () => {
                  setSettingsOpen(true);
              })
            : null;
        const unlistenShortcutErr = isTauriRuntime()
            ? listen<string>("shortcut-error", event => {
                  notify(event.payload, "error");
              })
            : null;

        return () => {
            window.removeEventListener("focus", onWindowFocus);
            window.removeEventListener("keydown", onKeyDown);
            void unlistenSettings?.then(fn => fn());
            void unlistenShortcutErr?.then(fn => fn());
        };
    }, [settingsOpen, notify]);

    const itemLookup = useMemo(() => {
        const map = new Map<string, { item: EmoticonItem; pack: EmoticonPack }>();
        for (const pack of packs) {
            for (const item of pack.items) {
                map.set(item.key, { item, pack });
            }
        }
        return map;
    }, [packs]);

    const handlePackUpdated = useCallback((updated: EmoticonPack) => {
        setPacks(prev => {
            const next = prev.map(p => (p.id === updated.id ? updated : p));
            void tauriStorage.savePacks(next);
            return next;
        });
    }, []);

    const handleAddPack = async (e?: React.FormEvent) => {
        e?.preventDefault();
        setAddError(null);

        const parsed = parsePackInput(packUrlInput);
        if (!parsed) {
            setAddError("올바른 아카라이브(/e/번호) 또는 디시콘 URL을 입력하세요.");
            return;
        }

        const targetId = `${parsed.source}:${parsed.packId}`;
        if (packs.some(p => p.id === targetId)) {
            setActiveTab(targetId);
            setPackUrlInput("");
            return;
        }

        setAddingPack(true);
        try {
            const newPack = await fetchPackMetadata(tauriBridge, parsed.source, parsed.packId);
            if (newPack.items.length === 0) {
                throw new Error("등록할 콘이 없습니다.");
            }
            const next = [...packs, newPack];
            setPacks(next);
            await tauriStorage.savePacks(next);
            setPackUrlInput("");
            setActiveTab(newPack.id);
            notify(`"${newPack.title}" 팩이 등록되었습니다.`, "success");
        } catch (err) {
            setAddError(getErrorMessage(err, "팩을 불러오지 못했습니다."));
        } finally {
            setAddingPack(false);
        }
    };

    const handleSelectEmoticon = useCallback(
        async (item: EmoticonItem, pack: EmoticonPack) => {
            if (busyKeyRef.current) return;
            busyKeyRef.current = item.key;
            setBusyKey(item.key);
            try {
                const currentResize = resizeSizeRef.current;
                const { blob, ext } = await prepareEmoticonForUpload(
                    tauriBridge,
                    item,
                    pack,
                    currentResize,
                    handlePackUpdated
                );

                await copyMediaToClipboard(
                    {
                        source: item.source,
                        packId: item.packId,
                        itemId: item.id,
                        resize: currentResize,
                        ext,
                    },
                    blob
                );

                setRecent(prev => {
                    const nextRecent = addRecentKey(prev, item.key);
                    void tauriStorage.saveRecent(nextRecent);
                    return nextRecent;
                });

                notify("붙여넣기 완료!", "success");
            } catch (err) {
                notify(getErrorMessage(err, "붙여넣기 실패"), "error");
            } finally {
                busyKeyRef.current = null;
                setBusyKey(null);
            }
        },
        [handlePackUpdated, notify]
    );

    const handleToggleFavorite = useCallback((key: string) => {
        setFavorites(prev => {
            const next = toggleFavoriteKey(prev, key);
            void tauriStorage.saveFavorites(next);
            return next;
        });
    }, []);

    const activePack = packs.find(p => p.id === activeTab) ?? null;

    const handleMovePack = async (delta: -1 | 1) => {
        if (!activePack) return;
        const idx = packs.findIndex(p => p.id === activePack.id);
        const nextIdx = idx + delta;
        if (idx < 0 || nextIdx < 0 || nextIdx >= packs.length) return;
        const next = [...packs];
        [next[idx], next[nextIdx]] = [next[nextIdx], next[idx]];
        setPacks(next);
        await tauriStorage.savePacks(next);
    };

    const handleDeletePack = async () => {
        if (!activePack) return;
        const prefix = `${activePack.id}:`;
        const next = packs.filter(p => p.id !== activePack.id);
        setPacks(next);
        await tauriStorage.savePacks(next);
        setFavorites(prev => {
            const cleaned = prev.filter(k => !k.startsWith(prefix));
            if (cleaned.length !== prev.length) {
                void tauriStorage.saveFavorites(cleaned);
            }
            return cleaned;
        });
        setRecent(prev => {
            const cleaned = prev.filter(k => !k.startsWith(prefix));
            if (cleaned.length !== prev.length) {
                void tauriStorage.saveRecent(cleaned);
            }
            return cleaned;
        });
        await deleteCachedBlobsByPrefix(prefix);
        setActiveTab(next[0]?.id ?? "add");
        notify(`"${activePack.title}" 팩을 삭제했습니다.`, "info");
    };

    const handleRefreshPack = async () => {
        if (!activePack || refreshing) return;
        setRefreshing(true);
        try {
            const updated = await refreshPack(tauriBridge, activePack);
            await deleteCachedBlobsByPrefix(`${activePack.id}:`);
            handlePackUpdated(updated);
            notify(`"${updated.title}" 콘을 다시 불러왔습니다.`, "success");
        } catch (err) {
            notify(getErrorMessage(err, "새로고침 실패"), "error");
        } finally {
            setRefreshing(false);
        }
    };

    const handleRefreshAllPacks = async () => {
        if (refreshing || packs.length === 0) return;
        setRefreshing(true);
        try {
            // Refresh sequentially: Arca page loads are serialized server-side anyway,
            // and parallel bursts overflow the queue and trip rate limits.
            const updatedById = new Map<string, EmoticonPack>();
            let failCount = 0;

            for (const [index, pack] of packs.entries()) {
                try {
                    const updated = await refreshPack(tauriBridge, pack);
                    updatedById.set(updated.id, updated);
                    await deleteCachedBlobsByPrefix(`${updated.id}:`);
                } catch (err) {
                    failCount += packs.length - index;
                    // Stop the whole pass when Arca is rate-limiting or login expired.
                    if (isArcaRateLimitedError(err) || isArcaLoginRequiredError(err)) break;
                }
            }

            if (updatedById.size > 0) {
                setPacks(prev => {
                    const next = prev.map(p => updatedById.get(p.id) ?? p);
                    void tauriStorage.savePacks(next);
                    return next;
                });
            }

            if (failCount === 0) {
                notify("모든 콘 팩을 다시 불러왔습니다.", "success");
            } else if (updatedById.size > 0) {
                notify(
                    `${updatedById.size}개 팩 새로고침 완료 (${failCount}개 실패)`,
                    "info"
                );
            } else {
                notify("새로고침 실패", "error");
            }
        } finally {
            setRefreshing(false);
        }
    };

    const handleRenamePack = (pack: EmoticonPack, newTitle: string) => {
        handlePackUpdated({ ...pack, title: newTitle });
    };

    const handleResizeSelect = (value: string) => {
        const parsed = Number(value) as ResizeOption;
        setResizeSize(parsed);
        const nextSettings = { ...settings, resizeOption: parsed };
        setSettings(nextSettings);
        void tauriStorage.saveSettings(nextSettings);
    };

    const handleSaveSettings = async (next: AppSettings) => {
        setSettings(next);
        setResizeSize(next.resizeOption);
        await tauriStorage.saveSettings(next);
    };

    const handleExportBackup = useCallback(async () => {
        try {
            const appVersion = isTauriRuntime() ? await getVersion().catch(() => null) : null;
            const file = createBackupFile({ packs, recent, favorites, settings }, appVersion);
            const text = JSON.stringify(file, null, 2);
            const result = await saveBackupFile(makeBackupFileName(new Date()), text);
            if (result === "saved") {
                notify("백업 파일을 저장했습니다.", "success");
            }
        } catch (err) {
            notify(getErrorMessage(err, "백업 내보내기 실패"), "error");
        }
    }, [packs, recent, favorites, settings, notify]);

    const handlePickBackupFile = useCallback(async (): Promise<BackupImportPreview | null> => {
        const picked = await openBackupFile();
        if (picked.status === "cancelled") return null;
        const parsed = parseBackupFile(picked.text);
        if (!parsed.ok) {
            throw new Error(parsed.error);
        }
        return { backup: parsed.backup, counts: countBackupItems(parsed.backup.data) };
    }, []);

    const handleApplyBackupImport = useCallback(
        async (backup: BackupFile, mode: BackupImportMode) => {
            if (mode === "merge") {
                const merged = mergeBackupData({ packs, recent, favorites }, backup.data);
                const recentChanged =
                    merged.recent.length !== recent.length ||
                    merged.recent.some((key, index) => key !== recent[index]);
                const changed =
                    merged.stats.addedPacks > 0 ||
                    merged.stats.addedItems > 0 ||
                    merged.stats.addedFavorites > 0 ||
                    recentChanged;
                await saveMetadataState({
                    packs: merged.packs,
                    recent: merged.recent,
                    favorites: merged.favorites,
                });
                setPacks(merged.packs);
                setRecent(merged.recent);
                setFavorites(merged.favorites);
                if (!changed) {
                    notify("병합할 새 항목이 없습니다.", "info");
                } else {
                    notify(
                        `백업을 병합했습니다. (새 팩 ${merged.stats.addedPacks}개, 새 콘 ${merged.stats.addedItems}개, 즐겨찾기 ${merged.stats.addedFavorites}개 추가)`,
                        "success"
                    );
                }
                return;
            }

            const next = backup.data;
            const shortcutChanged = next.settings.shortcut !== settings.shortcut;
            if (shortcutChanged) {
                try {
                    await registerOverlayShortcut(next.settings.shortcut);
                } catch (err) {
                    const restored = await tryRestoreShortcut(settings.shortcut);
                    throw new Error(
                        withShortcutRollbackNote(getErrorMessage(err, "단축키 등록 실패"), restored)
                    );
                }
            }

            const autoStartChanged = next.settings.autoStart !== settings.autoStart;
            let autoStartFailed = false;
            if (autoStartChanged) {
                try {
                    await setAutostartEnabled(next.settings.autoStart);
                } catch {
                    autoStartFailed = true;
                }
            }
            const effective: BackupFile["data"] = autoStartFailed
                ? { ...next, settings: { ...next.settings, autoStart: settings.autoStart } }
                : next;

            try {
                await saveAllState(effective);
            } catch (err) {
                const shortcutRestored = shortcutChanged
                    ? await tryRestoreShortcut(settings.shortcut)
                    : true;
                let autoStartRestored = true;
                if (autoStartChanged && !autoStartFailed) {
                    try {
                        await setAutostartEnabled(settings.autoStart);
                    } catch {
                        autoStartRestored = false;
                    }
                }
                const baseMessage = getErrorMessage(err, "백업 저장 실패");
                let message = shortcutChanged
                    ? withShortcutRollbackNote(baseMessage, shortcutRestored)
                    : baseMessage;
                if (autoStartChanged && !autoStartFailed && !autoStartRestored) {
                    message +=
                        " 자동 실행 설정 복원에도 실패했습니다. Windows 시작 프로그램 설정을 확인해주세요.";
                }
                throw new Error(message);
            }

            setPacks(effective.packs);
            setRecent(effective.recent);
            setFavorites(effective.favorites);
            setSettings(effective.settings);
            setResizeSize(effective.settings.resizeOption);
            setActiveTab(prev =>
                prev === "recent" || prev === "favorites" || prev === "add"
                    ? prev
                    : effective.packs.some(p => p.id === prev)
                      ? prev
                      : (effective.packs[0]?.id ?? "add")
            );
            try {
                await clearBinaryCache();
            } catch {
                // Cache invalidation is best-effort; restored metadata stays applied.
            }
            const itemCount = effective.packs.reduce((total, pack) => total + pack.items.length, 0);
            const base = `백업으로 복원했습니다. (팩 ${effective.packs.length}개, 콘 ${itemCount}개, 즐겨찾기 ${effective.favorites.length}개)`;
            notify(
                autoStartChanged && autoStartFailed
                    ? `${base} 자동 실행 설정은 적용되지 않았습니다.`
                    : base,
                "success"
            );
        },
        [packs, recent, favorites, settings, notify]
    );

    const favoriteSet = useMemo(() => new Set(favorites), [favorites]);

    const visibleEntries = useMemo(() => {
        const q = search.trim().toLowerCase();
        let list: Array<{ item: EmoticonItem; pack: EmoticonPack }> = [];

        if (activeTab === "recent") {
            list = recent
                .map(k => itemLookup.get(k))
                .filter((v): v is { item: EmoticonItem; pack: EmoticonPack } => Boolean(v));
        } else if (activeTab === "favorites") {
            list = favorites
                .map(k => itemLookup.get(k))
                .filter((v): v is { item: EmoticonItem; pack: EmoticonPack } => Boolean(v));
        } else if (activePack) {
            list = activePack.items.map(item => ({ item, pack: activePack }));
        }

        const seen = new Set<string>();
        const deduped: Array<{ item: EmoticonItem; pack: EmoticonPack }> = [];
        for (const entry of list) {
            if (!seen.has(entry.item.key)) {
                seen.add(entry.item.key);
                deduped.push(entry);
            }
        }

        if (!q) return deduped;
        return deduped.filter(
            ({ item, pack }) =>
                (item.title?.toLowerCase().includes(q) ?? false) ||
                pack.title.toLowerCase().includes(q) ||
                item.id.toLowerCase().includes(q)
        );
    }, [activeTab, activePack, recent, favorites, itemLookup, search]);

    if (!loaded) {
        return (
            <div className="dc-ke-shell">
                <div className="dc-ke-empty" style={{ width: "100%" }}>
                    불러오는 중...
                </div>
            </div>
        );
    }

    return (
        <div className="dc-ke-shell">
            <div className="dc-ke-titlebar" data-tauri-drag-region>
                <div className="dc-ke-titlebar-left" data-tauri-drag-region>
                    <span className="dc-ke-app-name" data-tauri-drag-region>
                        여기서까지콘을써야겠냐
                    </span>
                    <span className="dc-ke-shortcut-pill">{settings.shortcut}</span>
                </div>
                <div className="dc-ke-titlebar-actions">
                    <button
                        type="button"
                        className="dc-ke-icon-btn"
                        title="설정"
                        onClick={() => setSettingsOpen(true)}
                    >
                        ⚙
                    </button>
                    <button
                        type="button"
                        className="dc-ke-icon-btn"
                        title="닫기 (Esc)"
                        onClick={() => void hideOverlayWindow()}
                    >
                        ✕
                    </button>
                </div>
            </div>

            <div className="dc-ke-body">
                <div className="dc-ke-sidebar">
                    <button
                        type="button"
                        className={`dc-ke-tab-btn${activeTab === "recent" ? " active" : ""}`}
                        title="최근 사용"
                        onClick={() => setActiveTab("recent")}
                    >
                        🕒
                    </button>
                    <button
                        type="button"
                        className={`dc-ke-tab-btn${activeTab === "favorites" ? " active" : ""}`}
                        title="즐겨찾기"
                        onClick={() => setActiveTab("favorites")}
                    >
                        ★
                    </button>
                    <div className="dc-ke-tab-divider" />
                    {packs.map(pack => (
                        <button
                            key={pack.id}
                            type="button"
                            className={`dc-ke-tab-btn${activeTab === pack.id ? " active" : ""}`}
                            title={pack.title}
                            onClick={() => setActiveTab(pack.id)}
                        >
                            <PackTabThumb pack={pack} onPackUpdated={handlePackUpdated} />
                        </button>
                    ))}
                    <div className="dc-ke-tab-divider" />
                    <button
                        type="button"
                        className={`dc-ke-tab-btn${activeTab === "add" ? " active" : ""}`}
                        title="팩 등록"
                        onClick={() => setActiveTab("add")}
                    >
                        ＋
                    </button>
                </div>

                <div className="dc-ke-main">
                    <div className="dc-ke-header">
                        <div className="dc-ke-search-row">
                            <input
                                ref={searchInputRef}
                                className="dc-ke-input"
                                type="text"
                                placeholder="콘 검색..."
                                value={search}
                                onChange={e => setSearch(e.target.value)}
                            />
                            <select
                                className="dc-ke-select"
                                title="전송 크기"
                                value={String(resizeSize)}
                                onChange={e => handleResizeSelect(e.target.value)}
                            >
                                <option value="120">120px</option>
                                <option value="160">160px</option>
                                <option value="0">원본</option>
                            </select>
                        </div>

                        <PackBar
                            activePack={activePack}
                            activeTab={activeTab}
                            hasPacks={packs.length > 0}
                            refreshing={refreshing}
                            onRenamePack={handleRenamePack}
                            onMovePack={delta => void handleMovePack(delta)}
                            onRefreshPack={() => void handleRefreshPack()}
                            onRefreshAll={() => void handleRefreshAllPacks()}
                            onDeletePack={() => void handleDeletePack()}
                        />
                    </div>

                    <div className="dc-ke-content">
                        {activeTab === "add" ? (
                            <AddPackPanel
                                packUrlInput={packUrlInput}
                                addingPack={addingPack}
                                addError={addError}
                                onChangeInput={setPackUrlInput}
                                onSubmit={handleAddPack}
                            />
                        ) : visibleEntries.length === 0 ? (
                            <div className="dc-ke-empty">
                                <span>
                                    {activeTab === "recent"
                                        ? "최근 사용한 콘이 없습니다."
                                        : activeTab === "favorites"
                                          ? "즐겨찾기한 콘이 없습니다."
                                          : "일치하는 콘이 없습니다."}
                                </span>
                                {packs.length === 0 && (
                                    <button
                                        type="button"
                                        className="dc-ke-btn"
                                        onClick={() => setActiveTab("add")}
                                    >
                                        팩 등록하기
                                    </button>
                                )}
                            </div>
                        ) : (
                            <div className="dc-ke-grid">
                                {visibleEntries.map(({ item, pack }) => (
                                    <EmoticonTile
                                        key={item.key}
                                        item={item}
                                        pack={pack}
                                        isFavorite={favoriteSet.has(item.key)}
                                        isBusy={busyKey === item.key}
                                        onSelect={handleSelectEmoticon}
                                        onToggleFavorite={handleToggleFavorite}
                                        onPackUpdated={handlePackUpdated}
                                    />
                                ))}
                            </div>
                        )}
                    </div>
                </div>
            </div>

            {toast && <div className={`dc-ke-toast ${toast.variant}`}>{toast.text}</div>}

            <div
                className="dc-ke-resize-grip"
                title="드래그해서 창 크기 조절"
                onPointerDown={e => {
                    if (e.button !== 0) return;
                    e.preventDefault();
                    e.stopPropagation();
                    void beginResizeDrag();
                }}
            />

            {settingsOpen && (
                <SettingsModal
                    settings={settings}
                    onSaveSettings={handleSaveSettings}
                    onExportBackup={handleExportBackup}
                    onPickBackupFile={handlePickBackupFile}
                    onApplyBackupImport={handleApplyBackupImport}
                    onClose={() => setSettingsOpen(false)}
                    onNotify={notify}
                />
            )}
        </div>
    );
}
