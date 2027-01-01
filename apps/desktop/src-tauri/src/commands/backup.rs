use std::fs;
use std::io::Read;
use std::path::Path;

pub const MAX_BACKUP_FILE_BYTES: u64 = 16 * 1024 * 1024;

// Security boundary: these commands accept arbitrary paths over IPC, but the webview only runs
// self-hosted scripts (CSP `script-src 'self'`) and paths come from the user's native dialog, so
// the threat model is the local user acting on their own files. No extension restriction is applied
// so users may choose any file name in the save dialog.
#[tauri::command]
pub fn write_backup_file(path: String, contents: String) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("저장 경로가 비어 있습니다.".to_string());
    }
    if contents.len() as u64 > MAX_BACKUP_FILE_BYTES {
        return Err("백업 파일이 너무 큽니다 (최대 16MB).".to_string());
    }
    fs::write(Path::new(&path), contents.as_bytes())
        .map_err(|e| format!("백업 파일을 저장하지 못했습니다: {e}"))
}

#[tauri::command]
pub fn read_backup_file(path: String) -> Result<String, String> {
    let metadata = fs::metadata(Path::new(&path))
        .map_err(|e| format!("백업 파일을 읽지 못했습니다: {e}"))?;
    if metadata.len() > MAX_BACKUP_FILE_BYTES {
        return Err("백업 파일이 너무 큽니다 (최대 16MB).".to_string());
    }

    let file =
        fs::File::open(Path::new(&path)).map_err(|e| format!("백업 파일을 읽지 못했습니다: {e}"))?;
    let mut buffer = Vec::with_capacity(metadata.len() as usize);
    let mut limited = file.take(MAX_BACKUP_FILE_BYTES + 1);
    limited
        .read_to_end(&mut buffer)
        .map_err(|e| format!("백업 파일을 읽지 못했습니다: {e}"))?;

    if buffer.len() as u64 > MAX_BACKUP_FILE_BYTES {
        return Err("백업 파일이 너무 큽니다 (최대 16MB).".to_string());
    }

    String::from_utf8(buffer).map_err(|_| "백업 파일이 UTF-8 텍스트가 아닙니다.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_path(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "discordcon-backup-test-{}-{}-{}.json",
            std::process::id(),
            name,
            nanos
        ))
    }

    #[test]
    fn write_then_read_roundtrip() {
        let path = temp_path("roundtrip");
        let path_string = path.to_string_lossy().into_owned();
        let contents = r#"{"app":"discordcon","kind":"backup"}"#.to_string();

        write_backup_file(path_string.clone(), contents.clone()).expect("write should succeed");
        let read = read_backup_file(path_string).expect("read should succeed");
        assert_eq!(read, contents);

        let _ = fs::remove_file(&path);
    }

    #[test]
    fn write_rejects_oversized_contents() {
        let path = temp_path("oversized");
        let path_string = path.to_string_lossy().into_owned();
        let contents = "a".repeat((MAX_BACKUP_FILE_BYTES + 1) as usize);

        let error = write_backup_file(path_string, contents).expect_err("write should fail");
        assert!(error.contains("너무 큽니다"));
        assert!(!path.exists());
    }

    #[test]
    fn write_rejects_empty_path() {
        let error = write_backup_file("   ".to_string(), "{}".to_string())
            .expect_err("write should fail");
        assert!(error.contains("비어 있습니다"));
    }

    #[test]
    fn read_missing_file_errors() {
        let path = temp_path("missing");
        let error = read_backup_file(path.to_string_lossy().into_owned())
            .expect_err("read should fail");
        assert!(error.contains("읽지 못했습니다"));
    }

    #[test]
    fn read_rejects_non_utf8_file() {
        let path = temp_path("binary");
        fs::write(&path, [0xff, 0xfe, 0xfd]).expect("fixture write should succeed");

        let error = read_backup_file(path.to_string_lossy().into_owned())
            .expect_err("read should fail");
        assert!(error.contains("UTF-8"));

        let _ = fs::remove_file(&path);
    }
}
