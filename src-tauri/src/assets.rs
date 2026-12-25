//! Custom `lmlocal` URI scheme for authorized local preview assets (M2).
//!
//! Preview HTML must never use raw `file://` URLs (§8.1). Instead, image and
//! other resource references are rewritten to `http://lmlocal.localhost/<path>`
//! (Windows WebView2) or `lmlocal://localhost/<path>` (macOS/Linux), and this
//! protocol handler serves the bytes only when the path lies under an open
//! document's parent directory (or a trusted workspace containing that doc).

use crate::commands::render::{
    authorized_roots_for_doc, decode_local_asset_path, is_path_inside, read_authorized_asset,
    LOCAL_ASSET_SCHEME,
};
use crate::error::ErrorCode;
use crate::files::paths;
use crate::files::settings::AppSettings;
use crate::session::SessionManager;
use std::path::Path;
use tauri::{
    http::{header::CONTENT_TYPE, Request, Response, StatusCode},
    AppHandle, Manager, Runtime,
};

/// Register the asynchronous `lmlocal` protocol on the Tauri builder.
pub fn register_local_asset_protocol<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder.register_asynchronous_uri_scheme_protocol(
        LOCAL_ASSET_SCHEME,
        |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            tauri::async_runtime::spawn(async move {
                let response = handle_request(&app, &request).await;
                responder.respond(response);
            });
        },
    )
}

async fn handle_request<R: Runtime>(
    app: &AppHandle<R>,
    request: &Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    let uri = request.uri().to_string();
    let path = match decode_local_asset_path(&uri) {
        Ok(p) => p,
        Err(e) => {
            return error_response(StatusCode::BAD_REQUEST, &e.message);
        }
    };

    // Authorize against every open document's parent directory (and trusted
    // workspaces containing those open documents).
    let sessions = match app.try_state::<SessionManager>() {
        Some(s) => s,
        None => {
            return error_response(StatusCode::SERVICE_UNAVAILABLE, "session manager not ready");
        }
    };
    let list = sessions.list().await;
    let trusted = AppSettings::load().trusted_workspaces;
    if !is_authorized_for_any(&path, &list, &trusted) {
        log::warn!(
            "[lmlocal] denied path outside open document dirs: {}",
            path.display()
        );
        return error_response(StatusCode::FORBIDDEN, "path not authorized");
    }

    // Offload file IO onto a blocking worker thread so large images never stall
    // the async runtime.
    let read_path = path.clone();
    let read_result = tokio::task::spawn_blocking(move || read_authorized_asset(&read_path)).await;
    match read_result {
        Ok(Ok((bytes, mime))) => Response::builder()
            .status(StatusCode::OK)
            .header(CONTENT_TYPE, mime)
            .header("Cache-Control", "no-cache")
            .header("Access-Control-Allow-Origin", "*")
            .body(bytes)
            .unwrap_or_else(|_| error_response(StatusCode::INTERNAL_SERVER_ERROR, "build failed")),
        Ok(Err(e)) => {
            let status = match e.code {
                ErrorCode::FileNotFound => StatusCode::NOT_FOUND,
                ErrorCode::FilePermissionDenied => StatusCode::FORBIDDEN,
                ErrorCode::UntrustedOperationBlocked => StatusCode::PAYLOAD_TOO_LARGE,
                _ => StatusCode::INTERNAL_SERVER_ERROR,
            };
            error_response(status, &e.message)
        }
        Err(e) => error_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            &format!("asset read task failed: {e}"),
        ),
    }
}

fn error_response(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "text/plain; charset=utf-8")
        .header("Access-Control-Allow-Origin", "*")
        .body(message.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn is_authorized_for_any(
    path: &Path,
    sessions: &[crate::session::DocumentSession],
    trusted_workspaces: &[String],
) -> bool {
    let Ok(normalized) = paths::normalize_long_path(path) else {
        return false;
    };
    for s in sessions {
        let Some(doc) = &s.file_path else {
            continue;
        };
        let Ok(roots) = authorized_roots_for_doc(doc, trusted_workspaces) else {
            continue;
        };
        for root in &roots {
            if is_path_inside(&normalized, root)
                // Authoritative: resolve symlinks/junctions on both sides so a
                // link inside the document directory cannot escape it.
                && paths::is_canonicalized_inside(&normalized, root)
            {
                return true;
            }
        }
    }
    false
}
