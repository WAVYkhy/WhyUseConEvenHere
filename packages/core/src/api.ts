import type { NativeBridge } from "./bridges.js";
import { deleteCachedBlob, getCachedBlob, putCachedBlob } from "./cache.js";
import type { EmoticonItem, EmoticonPack, EmoticonSource } from "./types.js";

const EXPIRY_BUFFER_MS = 10 * 60 * 1000;
const FALLBACK_EXPIRY_MS = 24 * 60 * 60 * 1000;
const AUTO_REFRESH_FAILURE_COOLDOWN_MS = 60 * 1000;
const BUSY_COOLDOWN_MS = 15 * 1000;
const MAX_CONCURRENT_MEDIA_FETCHES = 6;
const RETRY_DELAY_MS = 350;

const inflightRefreshes = new Map<string, Promise<EmoticonPack>>();
const inflightBlobs = new Map<string, Promise<Blob>>();
const refreshFailureAt = new Map<string, number>();
const refreshBusyAt = new Map<string, number>();

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
}

/** Matches the rate-limit message produced by the Rust side (`ARCA_RATE_LIMIT_MESSAGE`). */
export function isArcaRateLimitedError(err: unknown): boolean {
    return errorMessage(err).includes("일시적으로 제한");
}

/** Matches the queue-busy message produced by the Rust side (`ARCA_BUSY_MESSAGE`). */
export function isArcaBusyError(err: unknown): boolean {
    return errorMessage(err).includes("대기 중");
}

/** Matches the login-required/hint messages produced by the Rust side. */
export function isArcaLoginRequiredError(err: unknown): boolean {
    return errorMessage(err).includes("로그인이 필요");
}

let activeMediaFetches = 0;
const mediaFetchQueue: Array<() => void> = [];

function runWithMediaConcurrency<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const execute = () => {
            activeMediaFetches += 1;
            task()
                .then(resolve, reject)
                .finally(() => {
                    activeMediaFetches -= 1;
                    const next = mediaFetchQueue.shift();
                    if (next) next();
                });
        };

        if (activeMediaFetches < MAX_CONCURRENT_MEDIA_FETCHES) {
            execute();
        } else {
            mediaFetchQueue.push(execute);
        }
    });
}

function isValidMediaContentType(contentType: string): boolean {
    const clean = contentType.split(";")[0].trim().toLowerCase();
    if (!clean || clean === "application/octet-stream" || clean === "binary/octet-stream") {
        return true;
    }
    return clean.startsWith("image/") || clean.startsWith("video/");
}

function looksLikeTextOrHtml(bytes: Uint8Array): boolean {
    if (bytes.byteLength < 5) return false;
    // Skip leading ASCII whitespace
    let i = 0;
    while (i < bytes.byteLength && i < 32 && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) {
        i++;
    }
    if (i >= bytes.byteLength) return false;
    // '<' (HTML/XML) or '{' (JSON error)
    return bytes[i] === 0x3c || bytes[i] === 0x7b;
}

function dedupeItems(items: EmoticonItem[]): EmoticonItem[] {
    const seen = new Set<string>();
    const result: EmoticonItem[] = [];
    for (const item of items) {
        if (!seen.has(item.key)) {
            seen.add(item.key);
            result.push(item);
        }
    }
    return result;
}

export function parsePackInput(input: string): { source: EmoticonSource; packId: string } | null {
    const trimmed = input.trim();
    if (!trimmed) return null;

    const shortMatch = trimmed.match(/^(arca|dc):(\d+)$/i);
    if (shortMatch) {
        return {
            source: shortMatch[1].toLowerCase() as EmoticonSource,
            packId: shortMatch[2],
        };
    }

    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
        const url = new URL(withScheme);
        const host = url.hostname.toLowerCase();

        if (host === "arca.live" || host.endsWith(".arca.live")) {
            const m = url.pathname.match(/\/e\/(\d+)(?:\/|$)/);
            if (m) return { source: "arca", packId: m[1] };
        }

        if (host === "dccon.dcinside.com" || host.endsWith(".dcinside.com")) {
            const idxParam = url.searchParams.get("package_idx");
            if (idxParam && /^\d+$/.test(idxParam)) {
                return { source: "dc", packId: idxParam };
            }

            // Explicit pack detail shapes first: /hot/1/175404, /package_detail/175404.
            const hotPath = url.pathname.match(/\/hot\/\d+\/(\d+)(?:\/|$)/);
            if (hotPath) return { source: "dc", packId: hotPath[1] };
            const detailPath = url.pathname.match(
                /\/(?:package_detail|package|detail)\/(\d+)(?:\/|$)/
            );
            if (detailPath) return { source: "dc", packId: detailPath[1] };

            const hashMatch = url.hash.match(/#(\d+)/);
            if (hashMatch) return { source: "dc", packId: hashMatch[1] };

            // Fallback: last numeric path segment (e.g. /hot/1 → 1, /dccon/175404 → 175404).
            const numericSegments = url.pathname.split("/").filter(seg => /^\d+$/.test(seg));
            if (numericSegments.length > 0) {
                return { source: "dc", packId: numericSegments[numericSegments.length - 1] };
            }
        }
    } catch {
        return null;
    }

    return null;
}

export function normalizeUrl(url?: string): string {
    if (!url) return "";
    if (url.startsWith("//")) return `https:${url}`;
    if (url.startsWith("http://")) return `https://${url.slice(7)}`;
    return url;
}

function extractExtFromUrl(url: string): string | undefined {
    try {
        const pathname = new URL(url).pathname;
        const match = pathname.match(/\.([a-z0-9]+)$/i);
        return match ? match[1].toLowerCase() : undefined;
    } catch {
        return undefined;
    }
}

function extractExpiresMs(url: string): number | undefined {
    try {
        const expires = new URL(url).searchParams.get("expires");
        if (!expires) return undefined;
        const num = Number(expires);
        if (!Number.isFinite(num) || num <= 0) return undefined;
        return num < 1e12 ? num * 1000 : num;
    } catch {
        return undefined;
    }
}

function resolvePackTitle(
    source: EmoticonSource,
    packId: string,
    existingTitle?: string,
    fetchedTitle?: string | null
): string {
    const fallbackTitle = source === "arca" ? `아카콘 #${packId}` : `디시콘 #${packId}`;
    const trimmedExisting = existingTitle?.trim();
    const trimmedFetched = fetchedTitle?.trim();
    const defaultRegex =
        source === "arca" ? /^아카콘\s*#\s*0*(\d+)$/ : /^디시콘\s*#\s*0*(\d+)$/;
    const defaultMatch = trimmedExisting?.match(defaultRegex);
    const isDefaultTitle =
        !trimmedExisting ||
        trimmedExisting === fallbackTitle ||
        defaultMatch != null;

    if (!isDefaultTitle && trimmedExisting !== undefined) {
        return trimmedExisting;
    }
    return trimmedFetched || fallbackTitle;
}

export async function fetchPackMetadata(
    bridge: NativeBridge,
    source: EmoticonSource,
    packId: string,
    existingTitle?: string,
    addedAt?: number
): Promise<EmoticonPack> {
    const now = Date.now();
    const id = `${source}:${packId}`;

    if (source === "arca") {
        const rawResponse = await bridge.fetchArcaPack(packId);
        const rawList = rawResponse.items;
        const fetchedTitle = rawResponse.title;
        let minExpiresAt: number | undefined;

        const items = dedupeItems(
            rawList.map(raw => {
                const mediaUrl = normalizeUrl(raw.imageUrl);
                const posterUrl = normalizeUrl(raw.poster || raw.imageUrl);
                const origUrl = raw.orig ? normalizeUrl(raw.orig) : undefined;
                const itemId = String(raw.id);

                const exp = extractExpiresMs(mediaUrl) ?? extractExpiresMs(posterUrl);
                if (exp !== undefined && (minExpiresAt === undefined || exp < minExpiresAt)) {
                    minExpiresAt = exp;
                }

                const ext = extractExtFromUrl(origUrl || mediaUrl);
                const isVideo = raw.type === "video" || ext === "mp4" || ext === "webm";

                return {
                    id: itemId,
                    key: `${id}:${itemId}`,
                    source: "arca" as const,
                    packId,
                    mediaUrl,
                    posterUrl,
                    origUrl,
                    type: isVideo ? ("video" as const) : ("image" as const),
                    ext,
                };
            })
        );

        return {
            id,
            source: "arca",
            packId,
            title: resolvePackTitle("arca", packId, existingTitle, fetchedTitle),
            thumbnailUrl: items[0]?.posterUrl || items[0]?.mediaUrl,
            items,
            addedAt: addedAt ?? now,
            lastRefreshedAt: now,
            // Scraped pages may carry unsigned URLs; keep a refresh deadline either way.
            // A deadline that is already inside the expiry buffer would loop refreshed packs.
            expiresAt:
                minExpiresAt !== undefined && minExpiresAt > now + EXPIRY_BUFFER_MS
                    ? minExpiresAt
                    : now + FALLBACK_EXPIRY_MS,
        };
    }

    const rawDc = await bridge.fetchDcPack(packId);
    const infoTitle = rawDc.info?.title?.trim();
    const detailList = rawDc.detail ?? [];

    const items = dedupeItems(
        detailList.map(d => {
            const itemId = String(d.idx);
            const mediaUrl = `https://dcimg5.dcinside.com/dccon.php?no=${encodeURIComponent(d.path)}`;
            const ext = d.ext?.toLowerCase();
            return {
                id: itemId,
                key: `${id}:${itemId}`,
                source: "dc" as const,
                packId,
                title: d.title?.trim() || undefined,
                mediaUrl,
                posterUrl: mediaUrl,
                type: ext === "mp4" ? ("video" as const) : ("image" as const),
                ext,
            };
        })
    );

    const mainImgPath = rawDc.info?.main_img_path;
    const thumbnailUrl = mainImgPath
        ? `https://dcimg5.dcinside.com/dccon.php?no=${encodeURIComponent(mainImgPath)}`
        : items[0]?.posterUrl;

    return {
        id,
        source: "dc",
        packId,
        title: resolvePackTitle("dc", packId, existingTitle, infoTitle),
        thumbnailUrl,
        items,
        addedAt: addedAt ?? now,
        lastRefreshedAt: now,
    };
}

export function isPackExpired(pack: EmoticonPack): boolean {
    if (pack.source !== "arca") return false;
    if (pack.items.length === 0) return true;
    if (!pack.expiresAt) return false;
    return Date.now() + EXPIRY_BUFFER_MS >= pack.expiresAt;
}

export async function refreshPack(
    bridge: NativeBridge,
    pack: EmoticonPack,
    onPackUpdated?: (updated: EmoticonPack) => void
): Promise<EmoticonPack> {
    const existing = inflightRefreshes.get(pack.id);
    if (existing) return existing;

    const promise = fetchPackMetadata(bridge, pack.source, pack.packId, pack.title, pack.addedAt)
        .then(updated => {
            // Never replace a populated pack with an empty result (e.g. a transient Arca
            // scrape failure or API returning []). Intentionally source-agnostic.
            if (updated.items.length === 0 && pack.items.length > 0) {
                refreshFailureAt.set(pack.id, Date.now());
                throw new Error("콘 목록을 새로 불러오지 못했습니다. 잠시 후 다시 시도해주세요.");
            }
            refreshFailureAt.delete(pack.id);
            refreshBusyAt.delete(pack.id);
            onPackUpdated?.(updated);
            return updated;
        })
        .catch((err: unknown) => {
            if (isArcaBusyError(err)) {
                // Queue-busy rejections get a short cooldown so tile fetches don't
                // immediately re-enter the lock queue, but no 60s failure penalty.
                refreshBusyAt.set(pack.id, Date.now());
            } else {
                refreshFailureAt.set(pack.id, Date.now());
            }
            throw err;
        })
        .finally(() => {
            inflightRefreshes.delete(pack.id);
        });

    inflightRefreshes.set(pack.id, promise);
    return promise;
}

async function fetchMediaWithRetry(
    bridge: NativeBridge,
    url: string,
    source: EmoticonSource
) {
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const res = await runWithMediaConcurrency(() => bridge.fetchMedia(url, source));
            if (attempt === 0 && (res.status === 429 || res.status >= 500)) {
                await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
                continue;
            }
            return res;
        } catch (err) {
            lastError = err;
            if (attempt === 0) {
                await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
            }
        }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError ?? "미디어 다운로드 실패"));
}

export async function fetchMediaBlob(
    bridge: NativeBridge,
    item: EmoticonItem,
    pack: EmoticonPack,
    kind: "poster" | "media" | "orig",
    onPackUpdated?: (updated: EmoticonPack) => void
): Promise<{ blob: Blob; contentType: string; pack: EmoticonPack }> {
    let activePack = pack;
    let activeItem = item;

    let refreshTried = false;
    const tryRefresh = async (force: boolean): Promise<boolean> => {
        if (refreshTried) return false;
        if (activePack.source !== "arca") return false;
        if (!force && !isPackExpired(activePack)) return false;
        const failedAt = refreshFailureAt.get(activePack.id);
        if (failedAt !== undefined && Date.now() - failedAt < AUTO_REFRESH_FAILURE_COOLDOWN_MS) {
            return false;
        }
        const busyAt = refreshBusyAt.get(activePack.id);
        if (busyAt !== undefined && Date.now() - busyAt < BUSY_COOLDOWN_MS) {
            return false;
        }
        refreshTried = true;
        try {
            activePack = await refreshPack(bridge, activePack, onPackUpdated);
            activeItem = activePack.items.find(i => i.id === item.id) ?? activeItem;
            return true;
        } catch {
            // Refresh failed; keep using the existing (possibly still valid) URL.
            return false;
        }
    };

    await tryRefresh(false);

    const pickUrl = (it: EmoticonItem): string => {
        if (kind === "poster") return it.posterUrl || it.mediaUrl;
        if (kind === "orig") return it.origUrl || it.mediaUrl;
        return it.mediaUrl;
    };

    let targetUrl = pickUrl(activeItem);
    let res = await fetchMediaWithRetry(bridge, targetUrl, activeItem.source);

    if ((res.status === 403 || res.status === 410) && activePack.source === "arca") {
        // Force one refresh even when expiresAt has not elapsed (CDN signature revoked, etc.).
        const refreshed = await tryRefresh(true);
        if (refreshed) {
            targetUrl = pickUrl(activeItem);
            res = await fetchMediaWithRetry(bridge, targetUrl, activeItem.source);
            if (res.status === 403 || res.status === 410) {
                // Refreshing did not fix the CDN rejection; cool down further refreshes.
                refreshFailureAt.set(activePack.id, Date.now());
            }
        }
    }

    if (res.status < 200 || res.status >= 300 || res.data.byteLength === 0) {
        throw new Error(`미디어 다운로드 실패 (HTTP ${res.status})`);
    }

    const contentType = res.contentType || "application/octet-stream";
    const bytes = new Uint8Array(res.data);
    if (!isValidMediaContentType(contentType) || looksLikeTextOrHtml(bytes)) {
        throw new Error(`유효하지 않은 미디어 응답 (${contentType})`);
    }

    const blob = new Blob([bytes], { type: contentType });
    return { blob, contentType, pack: activePack };
}

export async function invalidateCachedThumbnail(itemKey: string): Promise<void> {
    await deleteCachedBlob(`thumb:${itemKey}`);
}

export async function getOrFetchThumbnailBlob(
    bridge: NativeBridge,
    item: EmoticonItem,
    pack: EmoticonPack,
    onPackUpdated?: (updated: EmoticonPack) => void
): Promise<Blob> {
    const cacheKey = `thumb:${item.key}`;
    const existing = inflightBlobs.get(cacheKey);
    if (existing) return existing;

    const promise = (async () => {
        const cached = await getCachedBlob(cacheKey);
        if (cached && cached.size > 0 && isValidMediaContentType(cached.type)) {
            return cached;
        }
        if (cached) {
            await deleteCachedBlob(cacheKey);
        }

        const { blob } = await fetchMediaBlob(bridge, item, pack, "poster", onPackUpdated);
        await putCachedBlob(cacheKey, blob);
        return blob;
    })().finally(() => {
        inflightBlobs.delete(cacheKey);
    });

    inflightBlobs.set(cacheKey, promise);
    return promise;
}

export async function getOrFetchPreviewBlob(
    bridge: NativeBridge,
    item: EmoticonItem,
    pack: EmoticonPack,
    onPackUpdated?: (updated: EmoticonPack) => void
): Promise<Blob> {
    const kind = item.origUrl ? "orig" : "media";
    const cacheKey = `preview:${item.key}:${kind}`;
    const existing = inflightBlobs.get(cacheKey);
    if (existing) return existing;

    const promise = (async () => {
        const cached = await getCachedBlob(cacheKey);
        if (cached && cached.size > 0 && isValidMediaContentType(cached.type)) {
            return cached;
        }
        if (cached) {
            await deleteCachedBlob(cacheKey);
        }

        const { blob } = await fetchMediaBlob(bridge, item, pack, kind, onPackUpdated);
        await putCachedBlob(cacheKey, blob);
        return blob;
    })().finally(() => {
        inflightBlobs.delete(cacheKey);
    });

    inflightBlobs.set(cacheKey, promise);
    return promise;
}
