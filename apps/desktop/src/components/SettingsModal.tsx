import {
    type AppSettings,
    clearBinaryCache,
    getCacheStats,
    type ResizeOption,
    type ThemeMode,
} from "@discordcon/core";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import React, { useEffect, useRef, useState } from "react";

import {
    getArcaLoginStatus,
    isAutostartEnabled,
    isTauriRuntime,
    logoutArca,
    openArcaLogin,
    registerOverlayShortcut,
    setAutostartEnabled,
    setBlurSuppressed,
} from "../adapters/tauriBridge";
import { checkAndAutoInstallUpdate } from "../adapters/updater";

interface SettingsModalProps {
    settings: AppSettings;
    onSaveSettings: (next: AppSettings) => Promise<void>;
    onClose: () => void;
    onNotify: (msg: string, variant?: "success" | "error" | "info") => void;
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function keyEventToShortcut(e: React.KeyboardEvent): string | null {
    const parts: string[] = [];
    if (e.ctrlKey) parts.push("Ctrl");
    if (e.altKey) parts.push("Alt");
    if (e.shiftKey) parts.push("Shift");
    if (e.metaKey) parts.push("Super");

    const key = e.key;
    if (["Control", "Alt", "Shift", "Meta"].includes(key)) {
        return null;
    }
    if (parts.length === 0) return null;

    const normalized = key.length === 1 ? key.toUpperCase() : key;
    parts.push(normalized);
    return parts.join("+");
}

export function SettingsModal({
    settings,
    onSaveSettings,
    onClose,
    onNotify,
}: SettingsModalProps) {
    const [shortcut, setShortcut] = useState(settings.shortcut);
    const [recording, setRecording] = useState(false);
    const [resizeOption, setResizeOption] = useState<ResizeOption>(settings.resizeOption);
    const [theme, setTheme] = useState<ThemeMode>(settings.theme);
    const [autoStart, setAutoStart] = useState(settings.autoStart);
    const [cacheStats, setCacheStats] = useState<{ count: number; bytes: number }>({ count: 0, bytes: 0 });
    const [saving, setSaving] = useState(false);
    const [checkingUpdate, setCheckingUpdate] = useState(false);
    const [appVersion, setAppVersion] = useState<string | null>(null);
    const [arcaLoggedIn, setArcaLoggedIn] = useState(false);
    const [arcaOpening, setArcaOpening] = useState(false);
    const modalRef = useRef<HTMLDivElement | null>(null);
    const shortcutInputRef = useRef<HTMLInputElement | null>(null);
    const onNotifyRef = useRef(onNotify);
    onNotifyRef.current = onNotify;
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;
    const recordingRef = useRef(recording);
    recordingRef.current = recording;

    useEffect(() => {
        if (recording) {
            shortcutInputRef.current?.focus();
        }
    }, [recording]);

    useEffect(() => {
        void setBlurSuppressed(true);
        void getCacheStats().then(setCacheStats);
        if (isTauriRuntime()) {
            void getVersion()
                .then(setAppVersion)
                .catch(() => {});
        }
        void isAutostartEnabled()
            .then(setAutoStart)
            .catch(() => {});
        void getArcaLoginStatus()
            .then(res => setArcaLoggedIn(res.loggedIn))
            .catch(() => {});

        let disposed = false;
        const unlistenFns: Array<() => void> = [];
        if (isTauriRuntime()) {
            const register = (p: Promise<() => void>) => {
                void p.then(fn => {
                    if (disposed) {
                        fn();
                    } else {
                        unlistenFns.push(fn);
                    }
                });
            };
            register(
                listen<boolean>("arca-login-changed", event => {
                    if (disposed) return;
                    const loggedIn = Boolean(event.payload);
                    setArcaLoggedIn(loggedIn);
                    setArcaOpening(false);
                    onNotifyRef.current(
                        loggedIn
                            ? "아카라이브 로그인 완료! 이제 아카콘 이름을 자동으로 불러옵니다."
                            : "아카라이브 로그아웃되었습니다.",
                        loggedIn ? "success" : "info"
                    );
                })
            );
            register(
                listen("arca-login-cancelled", () => {
                    if (disposed) return;
                    setArcaOpening(false);
                })
            );
            register(
                listen<string>("arca-login-error", event => {
                    if (disposed) return;
                    setArcaOpening(false);
                    onNotifyRef.current(
                        event.payload || "아카라이브 로그인 저장 중 오류가 발생했습니다.",
                        "error"
                    );
                })
            );
        }

        const modalEl = modalRef.current;
        const focusablesSelector =
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
        if (shortcutInputRef.current) {
            shortcutInputRef.current.focus();
        } else if (modalEl) {
            const first = modalEl.querySelector<HTMLElement>(focusablesSelector);
            first?.focus();
        }

        const handleKeyDown = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                if (recordingRef.current) {
                    setRecording(false);
                } else {
                    onCloseRef.current();
                }
                return;
            }
            if (e.key === "Tab" && modalEl) {
                const focusables = Array.from(
                    modalEl.querySelectorAll<HTMLElement>(focusablesSelector)
                );
                if (focusables.length === 0) return;
                const first = focusables[0];
                const last = focusables[focusables.length - 1];
                if (e.shiftKey && document.activeElement === first) {
                    e.preventDefault();
                    last.focus();
                } else if (!e.shiftKey && document.activeElement === last) {
                    e.preventDefault();
                    first.focus();
                }
            }
        };
        window.addEventListener("keydown", handleKeyDown, true);

        return () => {
            disposed = true;
            for (const fn of unlistenFns) {
                fn();
            }
            window.removeEventListener("keydown", handleKeyDown, true);
            void setBlurSuppressed(false);
        };
    }, []);

    const handleSave = async () => {
        setSaving(true);
        try {
            if (shortcut !== settings.shortcut) {
                await registerOverlayShortcut(shortcut);
            }
            await setAutostartEnabled(autoStart).catch(() => {});
            await onSaveSettings({
                shortcut,
                resizeOption,
                autoStart,
                theme,
            });
            onNotify("설정이 저장되었습니다.", "success");
            onClose();
        } catch (err) {
            const message =
                err instanceof Error && err.message
                    ? err.message
                    : typeof err === "string" && err.trim().length > 0
                      ? err
                      : "설정 저장 실패";
            onNotify(message, "error");
        } finally {
            setSaving(false);
        }
    };

    const handleClearCache = async () => {
        try {
            await clearBinaryCache();
            const nextStats = await getCacheStats();
            setCacheStats(nextStats);
            onNotify("이미지 캐시를 비웠습니다.", "success");
        } catch (err) {
            const message = err instanceof Error && err.message ? err.message : "캐시를 비우지 못했습니다.";
            onNotify(message, "error");
        }
    };

    const handleCheckUpdate = async () => {
        setCheckingUpdate(true);
        try {
            await checkAndAutoInstallUpdate({
                silent: false,
                onStatus: (msg, variant) => onNotify(msg, variant ?? "info"),
            });
        } finally {
            setCheckingUpdate(false);
        }
    };

    return (
        <div className="dc-ke-modal-backdrop" onClick={onClose}>
            <div
                ref={modalRef}
                className="dc-ke-modal"
                role="dialog"
                aria-modal="true"
                aria-labelledby="dc-settings-title"
                onClick={e => e.stopPropagation()}
            >
                <div className="dc-ke-modal-header">
                    <h3 id="dc-settings-title">설정</h3>
                    <button
                        type="button"
                        className="dc-ke-icon-btn"
                        aria-label="설정 닫기"
                        onClick={onClose}
                    >
                        ✕
                    </button>
                </div>

                <div className="dc-ke-modal-body" tabIndex={0}>
                    <div className="dc-ke-field">
                        <label htmlFor="dc-shortcut">오버레이 단축키</label>
                        <div className="dc-ke-shortcut-row">
                            <input
                                ref={shortcutInputRef}
                                id="dc-shortcut"
                                className="dc-ke-input"
                                type="text"
                                placeholder="예: Alt+E, Ctrl+Shift+K"
                                readOnly={recording}
                                value={recording ? "키 조합을 누르세요..." : shortcut}
                                onChange={e => setShortcut(e.target.value)}
                                onKeyDown={e => {
                                    if (!recording) return;
                                    e.preventDefault();
                                    e.stopPropagation();
                                    const combo = keyEventToShortcut(e);
                                    if (combo) {
                                        setShortcut(combo);
                                        setRecording(false);
                                    }
                                }}
                            />
                            <button
                                type="button"
                                className="dc-ke-btn secondary"
                                onClick={() => setRecording(r => !r)}
                            >
                                {recording ? "취소" : "키 녹화"}
                            </button>
                        </div>
                    </div>

                    <div className="dc-ke-field">
                        <label htmlFor="dc-resize">기본 전송 크기</label>
                        <select
                            id="dc-resize"
                            className="dc-ke-select"
                            value={String(resizeOption)}
                            onChange={e => setResizeOption(Number(e.target.value) as ResizeOption)}
                        >
                            <option value="120">120px (디시콘 권장)</option>
                            <option value="160">160px</option>
                            <option value="0">원본 크기</option>
                        </select>
                    </div>

                    <div className="dc-ke-field">
                        <label htmlFor="dc-theme">테마</label>
                        <select
                            id="dc-theme"
                            className="dc-ke-select"
                            value={theme}
                            onChange={e => setTheme(e.target.value as ThemeMode)}
                        >
                            <option value="system">시스템 설정 따름</option>
                            <option value="light">라이트</option>
                            <option value="dark">다크</option>
                        </select>
                    </div>

                    <div className="dc-ke-field row">
                        <label htmlFor="dc-autostart">Windows 시작 시 자동 실행</label>
                        <input
                            id="dc-autostart"
                            type="checkbox"
                            checked={autoStart}
                            onChange={e => setAutoStart(e.target.checked)}
                        />
                    </div>

                    <div className="dc-ke-field">
                        <span id="dc-arca-label">아카라이브 연동 (선택)</span>
                        <div className="dc-ke-cache-row" role="group" aria-labelledby="dc-arca-label">
                            <span className="dc-ke-row-desc">
                                {arcaLoggedIn
                                    ? "로그인됨 · 아카콘 이름 자동 불러오기 활성"
                                    : "미연동 · 로그인 시 아카콘 이름을 자동으로 불러옵니다."}
                            </span>
                            <div className="dc-ke-btn-group">
                                <button
                                    type="button"
                                    className="dc-ke-btn secondary"
                                    disabled={arcaOpening}
                                    onClick={() => {
                                        setArcaOpening(true);
                                        void openArcaLogin().catch(err => {
                                            setArcaOpening(false);
                                            onNotify(
                                                err instanceof Error
                                                    ? err.message
                                                    : String(err),
                                                "error"
                                            );
                                        });
                                    }}
                                >
                                    {arcaLoggedIn ? "다시 로그인" : "아카라이브 로그인"}
                                </button>
                                {arcaLoggedIn && (
                                    <button
                                        type="button"
                                        className="dc-ke-btn danger"
                                        onClick={() => {
                                            void logoutArca().catch(err => {
                                                onNotify(
                                                    err instanceof Error
                                                        ? err.message
                                                        : String(err),
                                                    "error"
                                                );
                                            });
                                        }}
                                    >
                                        로그아웃
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>

                    <div className="dc-ke-field">
                        <span id="dc-cache-label">로컬 캐시 (IndexedDB)</span>
                        <div className="dc-ke-cache-row" role="group" aria-labelledby="dc-cache-label">
                            <span className="dc-ke-row-desc">
                                {cacheStats.count}개 항목 · {formatBytes(cacheStats.bytes)}
                            </span>
                            <button
                                type="button"
                                className="dc-ke-btn danger"
                                onClick={() => void handleClearCache()}
                            >
                                캐시 비우기
                            </button>
                        </div>
                    </div>

                    <div className="dc-ke-field">
                        <span id="dc-update-label">앱 업데이트</span>
                        <div className="dc-ke-cache-row" role="group" aria-labelledby="dc-update-label">
                            <span className="dc-ke-row-desc">
                                {appVersion ? `현재 버전 v${appVersion} · ` : ""}
                                시작 시 자동으로 최신 버전을 확인합니다.
                            </span>
                            <button
                                type="button"
                                className="dc-ke-btn secondary"
                                disabled={checkingUpdate}
                                onClick={() => void handleCheckUpdate()}
                            >
                                {checkingUpdate ? "확인 중..." : "업데이트 확인"}
                            </button>
                        </div>
                    </div>
                </div>

                <div className="dc-ke-modal-footer">
                    <button type="button" className="dc-ke-btn secondary" onClick={onClose}>
                        닫기
                    </button>
                    <button
                        type="button"
                        className="dc-ke-btn"
                        disabled={saving}
                        onClick={() => void handleSave()}
                    >
                        {saving ? "저장 중..." : "저장"}
                    </button>
                </div>
            </div>
        </div>
    );
}
