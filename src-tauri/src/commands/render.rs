//! M2 render / link / local-asset Tauri commands.
//!
//! The webview never talks to the Node sidecar directly. All render traffic
//! is brokered here so we can:
//! - attach the session's logical file path (for relative resources)
//! - enforce createSession / closeSession lifecycle
//! - open external URLs via the OS (no webview navigation)
//! - authorize local asset paths for the `lmlocal` custom protocol

use crate::error::{command_err, CommandResult, ErrorCode, SidecarError};
use crate::files::paths;
use crate::files::settings::AppSettings;
use crate::session::SessionManager;
use crate::sidecar::SidecarManager;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::{Component, Path, PathBuf};
use tauri::State;

/// Custom URI scheme used by the preview pane for authorized local images.
pub const LOCAL_ASSET_SCHEME: &str = "lmlocal";

/// Maximum local asset size served via `lmlocal` (50 MiB) to avoid OOM.
pub const MAX_LOCAL_ASSET_BYTES: u64 = 50 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderMarkdownParams {
    pub session_id: String,
    pub markdown: String,
    pub revision: u64,
    #[serde(default)]
    pub options: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TocEntryWire {
    pub level: u32,
    pub text: String,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticWire {
    pub level: String,
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderMarkdownResult {
    pub html: String,
    pub toc: Vec<TocEntryWire>,
    pub diagnostics: Vec<DiagnosticWire>,
    pub render_ms: u64,
    pub revision: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveAssetResult {
    pub absolute_path: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolveAssetBatchItem {
    pub href: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub absolute_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Render in-memory Markdown via the Node/crossnote sidecar.
///
/// The source file is never written. `revision` is echoed so the UI can drop
/// stale responses when the user types faster than renders complete.
#[tauri::command]
pub async fn render_markdown(
    sessions: State<'_, SessionManager>,
    sidecar: State<'_, SidecarManager>,
    params: RenderMarkdownParams,
) -> CommandResult<RenderMarkdownResult> {
    let session = sessions
        .get(&params.session_id)
        .await
        .map_err(command_err)?;
    let logical = session
        .file_path
        .as_ref()
        .map(|p| p.to_string_lossy().into_owned());

    // Ensure a sidecar render session exists (idempotent).
    let create_params = json!({
        "sessionId": params.session_id,
        "logicalFilePath": logical,
    });
    if let Err(e) = sidecar.request("createSession", create_params).await {
        // Non-fatal if the method already has a session; only fail hard on
        // crash / start failure so the subsequent render can still retry.
        log::warn!("[render] createSession: {e}");
        if matches!(
            e.code,
            ErrorCode::SidecarStartFailed | ErrorCode::SidecarCrashed
        ) {
            return Err(command_err(e));
        }
    }

    let mut render_params = json!({
        "sessionId": params.session_id,
        "markdown": params.markdown,
        "logicalFilePath": logical,
        "revision": params.revision,
    });
    if let Some(opts) = params.options {
        render_params["options"] = opts;
    }

    let result = sidecar
        .request("render", render_params)
        .await
        .map_err(command_err)?;

    let html = result
        .get("html")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let render_ms = result.get("renderMs").and_then(|v| v.as_u64()).unwrap_or(0);
    let toc = parse_toc(result.get("toc"));
    let diagnostics = parse_diagnostics(result.get("diagnostics"));

    Ok(RenderMarkdownResult {
        html,
        toc,
        diagnostics,
        render_ms,
        revision: params.revision,
    })
}

/// Release the sidecar render session when a document tab is closed.
#[tauri::command]
pub async fn release_render_session(
    sidecar: State<'_, SidecarManager>,
    session_id: String,
) -> CommandResult<()> {
    let params = json!({ "sessionId": session_id });
    match sidecar.request("closeSession", params).await {
        Ok(_) => Ok(()),
        Err(e)
            if matches!(
                e.code,
                ErrorCode::SidecarCrashed | ErrorCode::SidecarStartFailed
            ) =>
        {
            // Sidecar not running — nothing to release.
            Ok(())
        }
        Err(e) => {
            // Unknown session or protocol noise is non-fatal on close.
            log::debug!("[render] closeSession: {e}");
            Ok(())
        }
    }
}

/// Open an external URL with the OS default handler. Only http(s)/mailto/tel.
/// Preview links never navigate the webview itself (§8.4).
#[tauri::command]
pub async fn open_external_url(url: String) -> CommandResult<()> {
    open_url_safe(&url).map_err(command_err)
}

/// Resolve a relative or absolute asset path against the document directory
/// (or a trusted workspace root containing the document). Returns an authorized
/// absolute path + custom-protocol URL, or an error if the path escapes the
/// authorized roots (PATH_NOT_AUTHORIZED) or does not exist (FILE_NOT_FOUND).
#[tauri::command]
pub async fn resolve_document_asset(
    sessions: State<'_, SessionManager>,
    session_id: String,
    href: String,
) -> CommandResult<ResolveAssetResult> {
    let session = sessions.get(&session_id).await.map_err(command_err)?;
    let doc_path = session.file_path.as_ref().ok_or_else(|| {
        command_err(SidecarError::new(
            ErrorCode::PathNotAuthorized,
            "document has no file path; relative assets cannot be resolved for an unsaved document",
        ))
    })?;
    let absolute = authorize_asset_path(doc_path, &href).map_err(command_err)?;
    let abs_str = strip_verbatim_prefix(&absolute);
    let url = build_local_asset_url(&abs_str);
    Ok(ResolveAssetResult {
        absolute_path: abs_str,
        url,
    })
}

/// Batch-resolve multiple asset hrefs in a single IPC call. Individual failures
/// are reported per item so one missing image does not fail valid images.
#[tauri::command]
pub async fn resolve_document_assets(
    sessions: State<'_, SessionManager>,
    session_id: String,
    hrefs: Vec<String>,
) -> CommandResult<Vec<ResolveAssetBatchItem>> {
    let session = sessions.get(&session_id).await.map_err(command_err)?;
    let Some(doc_path) = session.file_path.as_ref() else {
        return Ok(hrefs
            .into_iter()
            .map(|href| ResolveAssetBatchItem {
                href,
                ok: false,
                absolute_path: None,
                url: None,
                error_code: Some(ErrorCode::PathNotAuthorized.to_string()),
                error_message: Some(
                    "document has no file path; relative assets cannot be resolved for an unsaved document"
                        .to_string(),
                ),
            })
            .collect());
    };

    let trusted = AppSettings::load().trusted_workspaces;
    Ok(resolve_asset_batch(doc_path, &hrefs, &trusted))
}

/// Pure batch-resolution helper (unit-testable without Tauri state).
pub fn resolve_asset_batch(
    doc_path: &Path,
    hrefs: &[String],
    trusted_workspaces: &[String],
) -> Vec<ResolveAssetBatchItem> {
    hrefs
        .iter()
        .map(|href| {
            match authorize_asset_path_with_workspaces(doc_path, href, trusted_workspaces) {
                Ok(absolute) => {
                    let abs_str = strip_verbatim_prefix(&absolute);
                    let url = build_local_asset_url(&abs_str);
                    ResolveAssetBatchItem {
                        href: href.clone(),
                        ok: true,
                        absolute_path: Some(abs_str),
                        url: Some(url),
                        error_code: None,
                        error_message: None,
                    }
                }
                Err(e) => ResolveAssetBatchItem {
                    href: href.clone(),
                    ok: false,
                    absolute_path: None,
                    url: None,
                    error_code: Some(e.code.to_string()),
                    error_message: Some(e.message),
                },
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn parse_toc(value: Option<&serde_json::Value>) -> Vec<TocEntryWire> {
    let Some(arr) = value.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            Some(TocEntryWire {
                level: item.get("level").and_then(|v| v.as_u64()).unwrap_or(1) as u32,
                text: item.get("text")?.as_str()?.to_string(),
                id: item.get("id")?.as_str()?.to_string(),
            })
        })
        .collect()
}

fn parse_diagnostics(value: Option<&serde_json::Value>) -> Vec<DiagnosticWire> {
    let Some(arr) = value.and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            let level = item
                .get("level")
                .or_else(|| item.get("severity"))
                .and_then(|v| v.as_str())
                .unwrap_or("info")
                .to_string();
            Some(DiagnosticWire {
                level,
                code: item
                    .get("code")
                    .and_then(|v| v.as_str())
                    .unwrap_or("RENDER")
                    .to_string(),
                message: item.get("message")?.as_str()?.to_string(),
                line: item.get("line").and_then(|v| v.as_u64()).map(|n| n as u32),
            })
        })
        .collect()
}

/// Validate and open a URL. Rejects anything that is not a safe scheme.
pub fn open_url_safe(url: &str) -> Result<(), SidecarError> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err(SidecarError::new(
            ErrorCode::UntrustedOperationBlocked,
            "empty URL",
        ));
    }
    let lower = trimmed.to_ascii_lowercase();
    let allowed = lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("mailto:")
        || lower.starts_with("tel:");
    if !allowed {
        return Err(SidecarError::new(
            ErrorCode::UntrustedOperationBlocked,
            format!("refusing to open URL with disallowed scheme: {trimmed}"),
        ));
    }
    // Block javascript: and data: even if someone tries mixed-case tricks.
    if lower.contains("javascript:") || lower.starts_with("data:") {
        return Err(SidecarError::new(
            ErrorCode::UntrustedOperationBlocked,
            "refusing to open scripted URL",
        ));
    }

    open_with_os(trimmed)
}

fn open_with_os(url: &str) -> Result<(), SidecarError> {
    #[cfg(windows)]
    {
        shell_open::open(url).then_some(()).ok_or_else(|| {
            SidecarError::new(
                ErrorCode::UntrustedOperationBlocked,
                format!("failed to open URL: {url}"),
            )
        })
    }
    #[cfg(not(windows))]
    {
        let opener = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        std::process::Command::new(opener)
            .arg(url)
            .spawn()
            .map_err(|e| {
                SidecarError::new(
                    ErrorCode::UntrustedOperationBlocked,
                    format!("failed to open URL: {e}"),
                )
            })?;
        Ok(())
    }
}

/// Open a URL/filename via the shell's registered handler (ShellExecuteW).
///
/// This deliberately avoids `cmd /C start`: cmd.exe treats `&`, `|`, `^` and
/// `%VAR%` in arguments as metacharacters, so a crafted URL such as
/// `https://example.com/&calc.exe` that passes the scheme check would still
/// execute arbitrary commands. ShellExecuteW receives the URL as a single
/// string parameter with no shell parsing in between.
#[cfg(windows)]
mod shell_open {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: isize,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            showcmd: i32,
        ) -> isize;
    }

    const SW_SHOWNORMAL: i32 = 1;

    fn to_wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    /// Returns true when the shell accepted the request (> 32 on success).
    pub fn open(url: &str) -> bool {
        let verb = to_wide("open");
        let file = to_wide(url);
        let result = unsafe {
            ShellExecuteW(
                0,
                verb.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        result > 32
    }
}

/// Strip Windows verbatim prefixes (`\\?\C:\…`, `\\?\UNC\…`) for URL/display
/// formatting. Rust filesystem operations re-apply the prefix via
/// `paths::normalize_long_path` when needed.
fn strip_verbatim_prefix(path: &Path) -> String {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return rest.to_string();
    }
    s.into_owned()
}

/// Build the platform-appropriate custom protocol URL for an authorized local
/// asset path.
///
/// In Tauri 2 (wry) on Windows WebView2, custom protocols registered via
/// `register_asynchronous_uri_scheme_protocol("lmlocal", …)` are intercepted on
/// `http://lmlocal.localhost/<path>` (NOT `lmlocal://localhost/<path>`).
/// On macOS/Linux, WebKit/GTK intercepts `lmlocal://localhost/<path>`.
pub fn build_local_asset_url(absolute_path: &str) -> String {
    let clean = strip_verbatim_prefix(Path::new(absolute_path));
    // Normalize backslashes to forward slashes so the URL is standards-compliant
    // in Chromium/WebView2.
    let forward = clean.replace('\\', "/");
    let encoded = urlencoding_encode(&forward);
    #[cfg(windows)]
    {
        format!("http://{LOCAL_ASSET_SCHEME}.localhost/{encoded}")
    }
    #[cfg(not(windows))]
    {
        format!("{LOCAL_ASSET_SCHEME}://localhost/{encoded}")
    }
}

/// Path-safe percent-encoding (encode everything except RFC 3986 unreserved
/// bytes and `/`). Encodes `:`, spaces, `?`, `#`, `%`, `\`, and non-ASCII
/// UTF-8 bytes so WebView2 never misparses Windows drive letters or queries.
fn urlencoding_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(*b as char);
            }
            _ => {
                out.push('%');
                out.push(nibble(b >> 4));
                out.push(nibble(b & 0x0f));
            }
        }
    }
    out
}

fn nibble(n: u8) -> char {
    char::from(if n < 10 { b'0' + n } else { b'A' + (n - 10) })
}

/// Decode a local filesystem path from a custom-protocol request URI.
///
/// Accepts all Tauri 2 / wry URI forms:
/// - `http://lmlocal.localhost/C%3A/foo/bar.png` (Windows WebView2)
/// - `https://lmlocal.localhost/C%3A/foo/bar.png` (Windows WebView2 HTTPS)
/// - `lmlocal://localhost/C:/foo/bar.png` (macOS / Linux / legacy)
/// - `lmlocal:///C:/foo/bar.png`
/// - `lmlocal:C:/foo/bar.png`
pub fn decode_local_asset_path(uri: &str) -> Result<PathBuf, SidecarError> {
    // Drop any query string or fragment before decoding the path.
    let without_query = strip_query_and_fragment(uri.trim());
    let stripped = strip_local_asset_prefix(without_query);
    let mut decoded = percent_decode(stripped);

    // A URI path for a Windows drive letter may retain a leading `/` (e.g.
    // `/C:/foo` or `/%43%3A/foo` after decoding). Strip it so `PathBuf` sees a
    // proper drive prefix rather than a rooted relative path.
    if has_leading_slash_drive_letter(&decoded) {
        decoded.remove(0);
    }

    if decoded.is_empty() {
        return Err(SidecarError::new(
            ErrorCode::PathNotAuthorized,
            "empty asset path",
        ));
    }
    Ok(PathBuf::from(decoded))
}

fn strip_local_asset_prefix(uri: &str) -> &str {
    let prefixes = [
        format!("http://{LOCAL_ASSET_SCHEME}.localhost/"),
        format!("https://{LOCAL_ASSET_SCHEME}.localhost/"),
        format!("{LOCAL_ASSET_SCHEME}://localhost/"),
        format!("{LOCAL_ASSET_SCHEME}:///"),
        format!("{LOCAL_ASSET_SCHEME}://"),
        format!("{LOCAL_ASSET_SCHEME}:"),
    ];
    let lower = uri.to_ascii_lowercase();
    for prefix in &prefixes {
        if lower.starts_with(prefix) {
            return &uri[prefix.len()..];
        }
    }
    uri
}

fn strip_query_and_fragment(s: &str) -> &str {
    let end = s.find(['?', '#']).unwrap_or(s.len());
    &s[..end]
}

fn has_leading_slash_drive_letter(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':'
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (from_hex(bytes[i + 1]), from_hex(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn from_hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Compute all authorized root directories for `doc_path`:
/// 1. Always the document's parent directory.
/// 2. Any directory in `trusted_workspaces` that ALSO contains `doc_path`
///    (verified via canonicalize so an untrusted document can never leverage a
///    trusted workspace to read unrelated files).
pub(crate) fn authorized_roots_for_doc(
    doc_path: &Path,
    trusted_workspaces: &[String],
) -> Result<Vec<PathBuf>, SidecarError> {
    let doc_parent = doc_path.parent().ok_or_else(|| {
        SidecarError::new(
            ErrorCode::PathNotAuthorized,
            "document path has no parent directory",
        )
    })?;
    let doc_root = paths::normalize_long_path(doc_parent)?;
    let mut roots = vec![doc_root.clone()];

    for ws in trusted_workspaces {
        let ws_trimmed = ws.trim();
        if ws_trimmed.is_empty() {
            continue;
        }
        let ws_path = Path::new(ws_trimmed);
        if !ws_path.is_dir() {
            continue;
        }
        let Ok(ws_root) = paths::normalize_long_path(ws_path) else {
            continue;
        };
        if is_path_inside(&doc_root, &ws_root)
            && paths::is_canonicalized_inside(&doc_root, &ws_root)
        {
            roots.push(ws_root);
        }
    }

    Ok(roots)
}

/// Resolve `href` against the document file and ensure the result stays under
/// the document's parent directory or a trusted workspace containing the
/// document (no `..` or symlink escape).
pub fn authorize_asset_path(doc_path: &Path, href: &str) -> Result<PathBuf, SidecarError> {
    let trusted = AppSettings::load().trusted_workspaces;
    authorize_asset_path_with_workspaces(doc_path, href, &trusted)
}

/// Same as [`authorize_asset_path`] with an explicit `trusted_workspaces` list
/// (for batch callers and unit tests).
pub fn authorize_asset_path_with_workspaces(
    doc_path: &Path,
    href: &str,
    trusted_workspaces: &[String],
) -> Result<PathBuf, SidecarError> {
    let href = href.trim();
    if href.is_empty() {
        return Err(SidecarError::new(
            ErrorCode::PathNotAuthorized,
            "empty asset href",
        ));
    }
    // Reject obvious remote / dangerous schemes early.
    let lower = href.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("data:")
        || lower.starts_with("javascript:")
        || lower.starts_with("mailto:")
        || lower.starts_with("tel:")
        || lower.starts_with('#')
        || lower.starts_with("//")
    {
        return Err(SidecarError::new(
            ErrorCode::PathNotAuthorized,
            "not a local asset path",
        ));
    }

    // Strip `?query` and `#fragment` BEFORE percent-decoding so `%23` inside a
    // real filename is preserved while `?v=1` / `#center` are discarded.
    let clean_href = strip_query_and_fragment(href);
    if clean_href.is_empty() {
        return Err(SidecarError::new(
            ErrorCode::PathNotAuthorized,
            "empty asset href",
        ));
    }
    let clean_lower = clean_href.to_ascii_lowercase();

    let candidate = if clean_lower.starts_with("file://") {
        // file:///C:/path, file://localhost/C:/path, or file:///C:/my%20pic.png
        let after_scheme = &clean_href["file://".len()..];
        let after_host = if after_scheme.to_ascii_lowercase().starts_with("localhost/") {
            &after_scheme["localhost".len()..]
        } else {
            after_scheme
        };
        let mut decoded = percent_decode(after_host);
        if has_leading_slash_drive_letter(&decoded) {
            decoded.remove(0);
        } else if cfg!(windows) {
            let trimmed = decoded.trim_start_matches('/');
            if trimmed.len() >= 2
                && trimmed.as_bytes()[0].is_ascii_alphabetic()
                && trimmed.as_bytes()[1] == b':'
            {
                decoded = trimmed.to_string();
            }
        }
        PathBuf::from(decoded)
    } else {
        // Percent-decode relative or absolute local paths (markdown-it encodes
        // spaces as `%20` and CJK characters as UTF-8 percent escapes).
        let decoded = percent_decode(clean_href);
        if Path::new(&decoded).is_absolute() {
            PathBuf::from(decoded)
        } else {
            let parent = doc_path.parent().ok_or_else(|| {
                SidecarError::new(
                    ErrorCode::PathNotAuthorized,
                    "document path has no parent directory",
                )
            })?;
            parent.join(decoded)
        }
    };

    let normalized = paths::normalize_long_path(&candidate)?;
    let roots = authorized_roots_for_doc(doc_path, trusted_workspaces)?;

    if !roots.iter().any(|root| is_path_inside(&normalized, root)) {
        return Err(SidecarError::new(
            ErrorCode::PathNotAuthorized,
            format!(
                "asset path escapes the document directory: {}",
                normalized.display()
            ),
        ));
    }

    if !normalized.is_file() {
        return Err(SidecarError::new(
            ErrorCode::FileNotFound,
            format!("asset not found: {}", normalized.display()),
        ));
    }

    // Authoritative check: resolve symlinks/junctions on both sides. A lexical
    // match is not sufficient — the document directory may contain a link
    // whose target lies outside it (git symlink, NTFS junction).
    if !roots
        .iter()
        .any(|root| paths::is_canonicalized_inside(&normalized, root))
    {
        return Err(SidecarError::new(
            ErrorCode::PathNotAuthorized,
            format!(
                "asset path resolves outside the document directory: {}",
                normalized.display()
            ),
        ));
    }

    // Collapse any `.` / `..` segments and resolve symlinks into a clean
    // canonical path so the emitted custom-protocol URL has no `..` traversal
    // segments (e.g. `docs/../assets/pic.png` → `assets/pic.png`).
    let canonical = std::fs::canonicalize(&normalized).map_err(|e| {
        SidecarError::new(
            ErrorCode::FileNotFound,
            format!("canonicalize {}: {e}", normalized.display()),
        )
    })?;
    let clean = strip_verbatim_prefix(&canonical);
    paths::normalize_long_path(Path::new(&clean))
}

/// True if `path` is equal to or a descendant of `root` (lexical, after
/// component normalization — rejects `..` escape).
pub(crate) fn is_path_inside(path: &Path, root: &Path) -> bool {
    let path_c = normalize_components(path);
    let root_c = normalize_components(root);
    if path_c.len() < root_c.len() {
        return false;
    }
    path_c
        .iter()
        .zip(root_c.iter())
        .all(|(a, b)| a.eq_ignore_ascii_case(b))
}

fn normalize_components(path: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for c in path.components() {
        match c {
            Component::Prefix(p) => out.push(p.as_os_str().to_string_lossy().into_owned()),
            Component::RootDir => out.push(String::from("/")),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(s) => out.push(s.to_string_lossy().into_owned()),
        }
    }
    out
}

/// Read an authorized local asset for the custom protocol handler.
pub fn read_authorized_asset(absolute: &Path) -> Result<(Vec<u8>, &'static str), SidecarError> {
    let meta = std::fs::metadata(absolute).map_err(|e| {
        let code = if e.kind() == std::io::ErrorKind::NotFound {
            ErrorCode::FileNotFound
        } else {
            ErrorCode::FilePermissionDenied
        };
        SidecarError::new(code, format!("stat {}: {e}", absolute.display()))
    })?;
    if meta.len() > MAX_LOCAL_ASSET_BYTES {
        return Err(SidecarError::new(
            ErrorCode::UntrustedOperationBlocked,
            format!(
                "asset exceeds maximum preview size of {} MiB: {}",
                MAX_LOCAL_ASSET_BYTES / (1024 * 1024),
                absolute.display()
            ),
        ));
    }
    let bytes = std::fs::read(absolute).map_err(|e| {
        let code = if e.kind() == std::io::ErrorKind::NotFound {
            ErrorCode::FileNotFound
        } else {
            ErrorCode::FilePermissionDenied
        };
        SidecarError::new(code, format!("read {}: {e}", absolute.display()))
    })?;
    let mime = mime_for_path(absolute);
    Ok((bytes, mime))
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("apng") => "image/apng",
        Some("jpg") | Some("jpeg") | Some("jfif") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("avif") => "image/avif",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("tif") | Some("tiff") => "image/tiff",
        Some("heic") => "image/heic",
        Some("heif") => "image/heif",
        Some("md") | Some("markdown") => "text/markdown; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn open_url_rejects_javascript() {
        let err = open_url_safe("javascript:alert(1)").unwrap_err();
        assert_eq!(err.code, ErrorCode::UntrustedOperationBlocked);
    }

    #[test]
    fn open_url_rejects_file_scheme() {
        let err = open_url_safe("file:///C:/Windows/System32").unwrap_err();
        assert_eq!(err.code, ErrorCode::UntrustedOperationBlocked);
    }

    #[test]
    fn asset_stays_under_doc_dir() {
        let dir = TempDir::new().unwrap();
        let img = dir.path().join("pic.png");
        fs::write(&img, b"png").unwrap();
        let doc = dir.path().join("note.md");
        fs::write(&doc, b"# hi").unwrap();

        let ok = authorize_asset_path_with_workspaces(&doc, "pic.png", &[]).unwrap();
        assert_eq!(ok, paths::normalize_long_path(&img).unwrap());

        let escape = authorize_asset_path_with_workspaces(&doc, "../secret.png", &[]);
        assert!(escape.is_err());
    }

    #[test]
    fn asset_decodes_spaces_cjk_and_strips_query_fragment() {
        let dir = TempDir::new().unwrap();
        let sub = dir.path().join("figures");
        fs::create_dir_all(&sub).unwrap();
        let img = sub.join("测试 图片 #1.png");
        fs::write(&img, b"png").unwrap();
        let doc = dir.path().join("note.md");
        fs::write(&doc, b"# hi").unwrap();

        // markdown-it percent-encodes spaces, CJK, and literal `#` (`%23`),
        // while `?v=2#center` is query + fragment to strip.
        let href = "figures/%E6%B5%8B%E8%AF%95%20%E5%9B%BE%E7%89%87%20%231.png?v=2#center";
        let ok = authorize_asset_path_with_workspaces(&doc, href, &[]).unwrap();
        assert_eq!(ok, paths::normalize_long_path(&img).unwrap());
    }

    #[test]
    fn asset_accepts_encoded_file_url_inside_doc_dir() {
        let dir = TempDir::new().unwrap();
        let img = dir.path().join("my chart.png");
        fs::write(&img, b"png").unwrap();
        let doc = dir.path().join("note.md");
        fs::write(&doc, b"# hi").unwrap();

        let abs = strip_verbatim_prefix(&paths::normalize_long_path(&img).unwrap())
            .replace('\\', "/")
            .replace(' ', "%20");
        let file_url = format!("file:///{abs}");
        let ok = authorize_asset_path_with_workspaces(&doc, &file_url, &[]).unwrap();
        assert_eq!(ok, paths::normalize_long_path(&img).unwrap());
    }

    #[test]
    fn asset_allows_parent_dir_when_workspace_trusted() {
        let root = TempDir::new().unwrap();
        let docs = root.path().join("docs");
        let assets = root.path().join("assets");
        fs::create_dir_all(&docs).unwrap();
        fs::create_dir_all(&assets).unwrap();

        let doc = docs.join("guide.md");
        let img = assets.join("diagram.png");
        fs::write(&doc, b"# guide").unwrap();
        fs::write(&img, b"png").unwrap();

        // Untrusted: `../assets/diagram.png` is rejected.
        let denied =
            authorize_asset_path_with_workspaces(&doc, "../assets/diagram.png", &[]).unwrap_err();
        assert_eq!(denied.code, ErrorCode::PathNotAuthorized);

        // Trusted workspace containing the doc: allowed!
        let ws = vec![root.path().to_string_lossy().into_owned()];
        let ok = authorize_asset_path_with_workspaces(&doc, "../assets/diagram.png", &ws).unwrap();
        assert_eq!(ok, paths::normalize_long_path(&img).unwrap());

        // Document OUTSIDE the trusted workspace still cannot read from it.
        let other = TempDir::new().unwrap();
        let untrusted_doc = other.path().join("evil.md");
        fs::write(&untrusted_doc, b"# evil").unwrap();
        let cross_err =
            authorize_asset_path_with_workspaces(&untrusted_doc, &img.to_string_lossy(), &ws)
                .unwrap_err();
        assert_eq!(cross_err.code, ErrorCode::PathNotAuthorized);
    }

    #[test]
    fn batch_resolution_preserves_partial_success() {
        let dir = TempDir::new().unwrap();
        let img = dir.path().join("ok.png");
        fs::write(&img, b"png").unwrap();
        let doc = dir.path().join("note.md");
        fs::write(&doc, b"# hi").unwrap();

        let items = resolve_asset_batch(
            &doc,
            &[
                "ok.png".into(),
                "missing.png".into(),
                "../escape.png".into(),
            ],
            &[],
        );
        assert_eq!(items.len(), 3);
        assert!(items[0].ok);
        assert!(items[0].url.is_some());
        assert!(!items[1].ok);
        assert_eq!(items[1].error_code.as_deref(), Some("FILE_NOT_FOUND"));
        assert!(!items[2].ok);
        assert_eq!(items[2].error_code.as_deref(), Some("PATH_NOT_AUTHORIZED"));
    }

    #[test]
    fn local_url_roundtrip_encoding() {
        let path = r"D:\docs\我的\note image.png";
        let url = build_local_asset_url(path);
        #[cfg(windows)]
        assert!(
            url.starts_with("http://lmlocal.localhost/"),
            "Windows WebView2 custom protocol URL must use http://lmlocal.localhost/: {url}"
        );
        #[cfg(not(windows))]
        assert!(url.starts_with("lmlocal://localhost/"));
        assert!(
            !url.contains('\\'),
            "URL must not contain raw backslashes: {url}"
        );

        let back = decode_local_asset_path(&url).unwrap();
        assert_eq!(back, PathBuf::from(path));
    }

    #[test]
    fn decode_local_asset_path_accepts_all_tauri_uri_variants() {
        let expected = PathBuf::from(r"C:\Users\demo\测试\my pic.png");
        let cases = [
            "http://lmlocal.localhost/C%3A/Users/demo/%E6%B5%8B%E8%AF%95/my%20pic.png",
            "https://lmlocal.localhost/C%3A/Users/demo/%E6%B5%8B%E8%AF%95/my%20pic.png?v=1",
            "http://lmlocal.localhost/C%3A%5CUsers%5Cdemo%5C%E6%B5%8B%E8%AF%95%5Cmy%20pic.png",
            "lmlocal://localhost/C:/Users/demo/%E6%B5%8B%E8%AF%95/my%20pic.png",
            "lmlocal:///C:/Users/demo/%E6%B5%8B%E8%AF%95/my%20pic.png#hash",
        ];
        for uri in cases {
            let decoded = decode_local_asset_path(uri).unwrap();
            assert_eq!(decoded, expected, "failed for URI: {uri}");
        }
    }
}
