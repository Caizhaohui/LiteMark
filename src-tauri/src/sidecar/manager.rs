//! SidecarManager: Tauri-managed singleton holding the live Sidecar.
//!
//! Stored as Tauri state so commands can access one shared sidecar. Lazily
//! spawned on first use; restarted automatically after a crash on the next
//! request (the M0 acceptance criterion: "sidecar 崩溃后可重启").
//!
//! Startup also calls [`SidecarManager::ensure_warm`] so double-click open does
//! not pay the full Node/crossnote cold-start cost on the first preview.
//!
//! M3: supports long-timeout export requests and forwards sidecar events
//! (`exportProgress`) to the webview as Tauri `export-progress` events.

use crate::error::{ErrorCode, SidecarError};
use crate::sidecar::client::{Sidecar, DEFAULT_REQUEST_TIMEOUT};
use serde_json::Value;
use std::sync::Arc;
use std::time::Duration;
use tauri::async_runtime::Mutex;
use tauri::AppHandle;

#[derive(Clone)]
pub struct SidecarManager {
    sidecar: Arc<Mutex<Option<Arc<Sidecar>>>>,
    app: Arc<Mutex<Option<AppHandle>>>,
}

impl Default for SidecarManager {
    fn default() -> Self {
        Self {
            sidecar: Arc::new(Mutex::new(None)),
            app: Arc::new(Mutex::new(None)),
        }
    }
}

impl SidecarManager {
    pub fn new() -> Self {
        Self::default()
    }

    /// Attach the AppHandle so sidecar stdout events can be re-emitted to the UI.
    pub async fn set_app_handle(&self, app: AppHandle) {
        *self.app.lock().await = Some(app);
    }

    /// Spawn the sidecar if needed and issue a `ping` so Node + crossnote load
    /// before the first real preview (P1 warm path).
    ///
    /// Safe to call repeatedly. The ping runs OUTSIDE the manager lock so a
    /// slow cold start never blocks concurrent render requests.
    pub async fn ensure_warm(&self) -> Result<(), SidecarError> {
        let started = std::time::Instant::now();
        let (sidecar, fresh) = self.acquire_or_spawn().await?;
        let deadline = if fresh {
            Duration::from_secs(30)
        } else {
            Duration::from_secs(5)
        };
        // Force protocol handshake / module load path.
        match sidecar
            .request_with_timeout("ping", serde_json::json!({ "sentAt": "warm" }), deadline)
            .await
        {
            Ok(_) => {
                log::info!(
                    "[sidecar] warm: ready in {} ms",
                    started.elapsed().as_millis()
                );
            }
            Err(e) => {
                log::warn!("[sidecar] warm: ping failed: {e}");
                // Keep the process if still alive; next request may recover.
            }
        }
        Ok(())
    }

    /// Lazily spawn the sidecar if not already running, then issue a request.
    /// On a crash mid-request, retry once with a freshly-spawned sidecar.
    pub async fn request(&self, method: &str, params: Value) -> Result<Value, SidecarError> {
        self.request_with_timeout(method, params, DEFAULT_REQUEST_TIMEOUT)
            .await
    }

    pub async fn request_with_timeout(
        &self,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Result<Value, SidecarError> {
        match self.request_once(method, params.clone(), deadline).await {
            Ok(v) => Ok(v),
            Err(e) if e.code == ErrorCode::SidecarCrashed => {
                self.restart().await?;
                self.request_once(method, params, deadline).await
            }
            Err(e) => Err(e),
        }
    }

    async fn request_once(
        &self,
        method: &str,
        params: Value,
        deadline: Duration,
    ) -> Result<Value, SidecarError> {
        // The lock guards only the slot lookup/spawn; the request itself runs
        // outside it so one long export (or a hung render) cannot serialize
        // every other sidecar call behind it.
        let (sidecar, _fresh) = self.acquire_or_spawn().await?;
        sidecar.request_with_timeout(method, params, deadline).await
    }

    /// Return the live sidecar handle, spawning it first if needed. The
    /// manager lock is released before this returns.
    async fn acquire_or_spawn(&self) -> Result<(Arc<Sidecar>, bool), SidecarError> {
        let mut guard = self.sidecar.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok((existing.clone(), false));
        }
        let app = self.app.lock().await.clone();
        let sidecar = Arc::new(Sidecar::spawn_with_events(app).await?);
        *guard = Some(sidecar.clone());
        Ok((sidecar, true))
    }

    /// Drop the current sidecar so the next request respawns it: graceful
    /// `shutdown` first (lets Node flush stdout and clean up its own child
    /// processes), then a hard kill if the process is still alive.
    pub async fn restart(&self) -> Result<(), SidecarError> {
        let old = {
            let mut guard = self.sidecar.lock().await;
            guard.take()
        };
        if let Some(s) = old {
            s.shutdown().await;
            s.kill().await;
        }
        Ok(())
    }
}
