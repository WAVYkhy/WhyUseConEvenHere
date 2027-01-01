import { invoke } from "@tauri-apps/api/core";
import { open, save } from "@tauri-apps/plugin-dialog";

import { isTauriRuntime } from "./tauriBridge";

const JSON_FILTERS = [{ name: "JSON", extensions: ["json"] }];

export async function saveBackupFile(
    fileName: string,
    text: string
): Promise<"saved" | "cancelled"> {
    if (isTauriRuntime()) {
        const path = await save({ defaultPath: fileName, filters: JSON_FILTERS });
        if (!path) return "cancelled";
        await invoke<void>("write_backup_file", { path, contents: text });
        return "saved";
    }

    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    return "saved";
}

export async function openBackupFile(): Promise<
    { status: "loaded"; text: string } | { status: "cancelled" }
> {
    if (isTauriRuntime()) {
        const path = await open({ multiple: false, directory: false, filters: JSON_FILTERS });
        if (typeof path !== "string") return { status: "cancelled" };
        const text = await invoke<string>("read_backup_file", { path });
        return { status: "loaded", text };
    }

    return openBackupFileInBrowser();
}

function openBackupFileInBrowser(): Promise<
    { status: "loaded"; text: string } | { status: "cancelled" }
> {
    return new Promise(resolve => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".json,application/json";
        input.style.display = "none";
        document.body.appendChild(input);

        let settled = false;
        let focusTimer: number | null = null;
        const safetyTimer = window.setTimeout(() => finish({ status: "cancelled" }), 30_000);

        const cleanup = () => {
            window.clearTimeout(safetyTimer);
            if (focusTimer !== null) window.clearTimeout(focusTimer);
            window.removeEventListener("focus", onWindowFocus);
            input.remove();
        };

        const finish = (
            result: { status: "loaded"; text: string } | { status: "cancelled" }
        ) => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(result);
        };

        const onWindowFocus = () => {
            if (focusTimer !== null) window.clearTimeout(focusTimer);
            focusTimer = window.setTimeout(() => {
                if (!input.files || input.files.length === 0) {
                    finish({ status: "cancelled" });
                }
            }, 500);
        };

        window.addEventListener("focus", onWindowFocus);
        input.addEventListener(
            "change",
            () => {
                const file = input.files?.[0];
                if (!file) {
                    finish({ status: "cancelled" });
                    return;
                }
                file.text()
                    .then(text => finish({ status: "loaded", text }))
                    .catch(() => finish({ status: "cancelled" }));
            },
            { once: true }
        );
        input.click();
    });
}
