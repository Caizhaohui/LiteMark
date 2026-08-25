//! Sidecar process client.
//!
//! Spawns the Node render sidecar as a child process and speaks the JSON Lines
//! protocol defined in `packages/shared-protocol`. Responsibilities
//! (DEVELOPMENT_PLAN.md §5.3, §5.2):
//!  - Spawn `node <sidecar entry>` with stdin/stdout pipes.
//!  - Correlate requests by id, with a per-request timeout (default 10s).
//!  - Detect a crashed/exited sidecar and surface `SIDECAR_CRASHED`.
//!  - Provide a clean shutdown that kills the child.
//!
//! No `exec`/`shell`/`runCommand` surface exists; only the static method set.

use crate::error::{ErrorCode, SidecarError};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::async_runtime::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{oneshot, Notify};
use tokio::time::timeout;

/// Default per-request timeout (DEVELOPMENT_PLAN.md §8.2: single render 10s).
pub const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// A pending request awaiting its correlated response.
struct Pending {
    tx: oneshot::Sender<Result<Value, SidecarError>>,
}

/// Shared, lock-protected client state shared with the stdout reader task.
struct SidecarInner {
    next_id: AtomicU64,
    pending: HashMap<String, Pending>,
    /// Set once the child exits; subsequent requests fail fast with SIDECAR_CRASHED.
    crashed: bool,
    /// Most recent child exit reason for diagnostics.
    last_exit: Option<String>,
}

/// The running sidecar. The stdin writer is held behind a mutex so requests can
/// write lines; stdout is drained by a background task; the stdout reader
/// marks the client crashed when the pipe closes (process exit).
pub struct Sidecar {
    stdin: Arc<Mutex<tokio::process::ChildStdin>>,
    inner: Arc<Mutex<SidecarInner>>,
    /// Child handle kept HERE — not moved into a detached watcher task — so
    /// that dropping the Sidecar actually fires `kill_on_drop`, and so a hung
    /// process can be terminated explicitly via [`Sidecar::kill`].
    child: Arc<Mutex<Child>>,
    /// Notified when the sidecar process exits. Held for future use by a crash
    /// recovery watcher on the Tauri event bus (M1+); read here only indirectly.
    #[allow(dead_code)]
    exit_notify: Arc<Notify>,
}

/// Strip Windows verbatim prefixes (`\\?\C:\…`, `\\?\UNC\…`). Tauri's
/// `resource_dir()` returns verbatim paths, but Node's CJS main-module
/// resolver (realpathSync) fails on them with a misleading EISDIR, so any
/// path handed to the sidecar process must be plain.
fn plain_path(p: PathBuf) -> PathBuf {
    let s = p.as_os_str().to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return PathBuf::from(rest.to_string());
    }
    p
}

/// Where to find the sidecar entry script. Resolved from an env override first
/// (set by `pnpm tauri dev` / CI), then the Tauri resource directory (release
/// bundle layout `resources/sidecar/index.js` next to the exe), then exe/cwd
/// relative fallbacks for development. No hardcoded absolute developer paths.
fn resolve_sidecar_entry(app: Option<&AppHandle>) -> Result<PathBuf, SidecarError> {
    if let Ok(p) = std::env::var("LITEMARK_SIDECAR_ENTRY") {
        let path = PathBuf::from(p);
        if path.exists() {
            return Ok(path);
        }
    }
    // Release layout via the Tauri resource dir (canonical install location).
    if let Some(app) = app {
        if let Ok(dir) = app.path().resource_dir() {
            for rel in ["sidecar/index.js", "resources/sidecar/index.js"] {
                let candidate = dir.join(rel);
                if candidate.exists() {
                    return Ok(plain_path(candidate));
                }
            }
        }
    }
    // Release layout: <resource>/sidecar/index.js next to the exe or in resources.
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for rel in [
                "sidecar/index.js",
                "resources/sidecar/index.js",
                "../resources/sidecar/index.js",
            ] {
                let candidate = dir.join(rel);
                if candidate.exists() {
                    return Ok(candidate);
                }
            }
        }
    }
    let cwd = std::env::current_dir()
        .map_err(|e| SidecarError::new(ErrorCode::SidecarStartFailed, format!("cwd: {e}")))?;
    let candidates = [
        cwd.join("packages")
            .join("render-sidecar")
            .join("dist")
            .join("index.js"),
        cwd.join("src-tauri")
            .join("resources")
            .join("sidecar")
            .join("index.js"),
        cwd.join("resources").join("sidecar").join("index.js"),
    ];
    for candidate in &candidates {
        if candidate.exists() {
            return Ok(candidate.clone());
        }
    }
    Err(SidecarError::new(
        ErrorCode::SidecarStartFailed,
        "Sidecar entry not found. Set LITEMARK_SIDECAR_ENTRY or build the sidecar first (pnpm --filter @litemark/render-sidecar build).",
    )
    .with_details(serde_json::json!({ "checked": candidates })))
}

/// Resolve the `node` executable. Honors an env override, then a portable Node
/// shipped with the app (resources/node/node.exe — bundled by default since
/// v2.1.2 so end users need not install Node.js), then PATH.
fn resolve_node(app: Option<&AppHandle>) -> String {
    if let Ok(p) = std::env::var("LITEMARK_NODE") {
        if Path::new(&p).exists() || p == "node" {
            return p;
        }
    }
    if let Some(app) = app {
        if let Ok(dir) = app.path().resource_dir() {
            let candidate = dir.join("node").join("node.exe");
            if candidate.exists() {
                return plain_path(candidate).to_string_lossy().into_owned();
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for rel in [
                "node/node.exe",
                "resources/node/node.exe",
                "../resources/node/node.exe",
                "node.exe",
            ] {
                let candidate = dir.join(rel);
                if candidate.exists() {
                    return candidate.to_string_lossy().into_owned();
                }
            }
        }
    }
    "node".to_string()
}

#[derive(Debug, Serialize, Deserialize)]
struct SuccessEnvelope {
    #[allow(dead_code)]
    id: String,
    #[allow(dead_code)]
    ok: bool,
    result: Value,
}

#[derive(Debug, Serialize, Deserialize)]
struct ErrorEnvelope {
    #[allow(dead_code)]
    id: String,
    #[allow(dead_code)]
    ok: bool,
    error: SidecarErrorWire,
}

#[derive(Debug, Serialize, Deserialize)]
struct SidecarErrorWire {
    code: String,
    message: String,
    #[serde(default)]
    details: Option<Value>,
}

#[derive(Debug, Serialize, Deserialize)]
struct EventEnvelope {
    #[allow(dead_code)]
    event: String,
    #[allow(dead_code)]
    payload: Value,
}

impl Sidecar {
    /// Spawn the sidecar using the resolved node + entry path.
    pub async fn spawn() -> Result<Self, SidecarError> {
        Self::spawn_with_events(None).await
    }

    /// Spawn with optional AppHandle for forwarding protocol events to the UI.
    pub async fn spawn_with_events(app: Option<AppHandle>) -> Result<Self, SidecarError> {
        let entry = resolve_sidecar_entry(app.as_ref())?;
        let node = resolve_node(app.as_ref());
        Self::spawn_with(&node, &entry, app).await
    }

    /// Spawn variant for tests / explicit node + entry paths.
    pub async fn spawn_with(
        node: &str,
        entry: &Path,
        app: Option<AppHandle>,
    ) -> Result<Self, SidecarError> {
        log::info!("[sidecar] spawning node={node} entry={}", entry.display());
        let mut command = Command::new(node);
        command
            .arg(entry)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Ensure the sidecar dies with the app on Windows.
            .kill_on_drop(true);

        // Node is a console subsystem binary. Without CREATE_NO_WINDOW, Windows
        // allocates a visible console (often looking like PowerShell/cmd) every
        // time the render sidecar starts (open file / first preview).
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = command.spawn().map_err(|e| {
            // A bare "program not found" is opaque to end users; point at the
            // two real causes (no system Node + no bundled runtime).
            let hint = if node == "node" {
                " — Node.js not found on PATH and no bundled resources/node/node.exe. Install Node.js or use an installer built with the bundled runtime."
            } else {
                ""
            };
            SidecarError::new(ErrorCode::SidecarStartFailed, format!("spawn node: {e}{hint}"))
        })?;

        // OS-level guarantee that the sidecar (and anything it spawns, e.g.
        // Chrome for PDF export) cannot outlive this app — even on crash or
        // std::process::exit paths where kill_on_drop never runs.
        #[cfg(windows)]
        if let Some(pid) = child.id() {
            if !kill_job::assign_child_to_kill_job(pid) {
                log::warn!("[sidecar] could not assign child to kill-on-close job (pid {pid})");
            }
        }

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| SidecarError::new(ErrorCode::SidecarStartFailed, "no stdin pipe"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| SidecarError::new(ErrorCode::SidecarStartFailed, "no stdout pipe"))?;
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    log::info!("[sidecar] {}", line);
                }
            });
        }

        let inner = Arc::new(Mutex::new(SidecarInner {
            next_id: AtomicU64::new(1),
            pending: HashMap::new(),
            crashed: false,
            last_exit: None,
        }));
        let exit_notify = Arc::new(Notify::new());

        // stdout reader task.
        let stdout_inner = inner.clone();
        let stdout_exit = exit_notify.clone();
        let app_for_events = app;
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut buf = String::new();
                match reader.read_line(&mut buf).await {
                    Ok(0) => break,
                    Ok(_) => {
                        let line = buf.trim().to_string();
                        if line.is_empty() {
                            continue;
                        }
                        if let Err(e) =
                            handle_stdout_line(&stdout_inner, &line, app_for_events.as_ref()).await
                        {
                            log::warn!("[sidecar] malformed stdout line ({e}): {line}");
                        }
                    }
                    Err(e) => {
                        log::warn!("[sidecar] stdout read error: {e}");
                        break;
                    }
                }
            }
            mark_crashed(&stdout_inner, "stdout closed".to_string()).await;
            stdout_exit.notify_waiters();
        });

        // The child handle stays owned by the Sidecar struct (kill_on_drop +
        // explicit kill). Process exit is detected by the stdout reader above
        // (pipe EOF → mark_crashed), so no detached child.wait() watcher is
        // needed — moving the Child into one would defeat kill_on_drop.
        Ok(Self {
            stdin: Arc::new(Mutex::new(stdin)),
            inner,
            child: Arc::new(Mutex::new(child)),
            exit_notify,
        })
    }

    /// Block (with timeout) until the sidecar is responsive (a ping succeeds).
    pub async fn wait_ready(&self, deadline: Duration) -> Result<(), SidecarError> {
        let start = std::time::Instant::now();
        loop {
            if start.elapsed() > deadline {
                return Err(SidecarError::new(
                    ErrorCode::SidecarStartFailed,
                    "sidecar did not become ready in time",
                ));
            }
            match self.request("ping", serde_json::json!({})).await {
                Ok(_) => return Ok(()),
                Err(e) if e.code == ErrorCode::SidecarCrashed => return Err(e),
                Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
            }
        }
    }

    /// Send a request and await its response, subject to the default timeout.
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
        let (id, rx) = {
            let mut guard = self.inner.lock().await;
            if guard.crashed {
                let msg = guard
                    .last_exit
                    .clone()
                    .unwrap_or_else(|| "sidecar not running".to_string());
                return Err(SidecarError::new(ErrorCode::SidecarCrashed, msg));
            }
            let id = guard.next_id.fetch_add(1, Ordering::SeqCst).to_string();
            let (tx, rx) = oneshot::channel();
            guard.pending.insert(id.clone(), Pending { tx });
            (id, rx)
        };

        let envelope = serde_json::json!({
            "id": id,
            "method": method,
            "params": params,
        });
        let mut line = serde_json::to_string(&envelope)
            .map_err(|e| SidecarError::new(ErrorCode::ProtocolInvalid, format!("encode: {e}")))?;
        line.push('\n');

        {
            let mut stdin = self.stdin.lock().await;
            stdin.write_all(line.as_bytes()).await.map_err(|e| {
                SidecarError::new(ErrorCode::SidecarCrashed, format!("write stdin: {e}"))
            })?;
            stdin.flush().await.map_err(|e| {
                SidecarError::new(ErrorCode::SidecarCrashed, format!("flush stdin: {e}"))
            })?;
        }

        match timeout(deadline, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(SidecarError::new(
                ErrorCode::SidecarCrashed,
                "response channel dropped",
            )),
            Err(_) => {
                // Timed out: drop our pending entry so a late reply is ignored.
                let mut guard = self.inner.lock().await;
                guard.pending.remove(&id);
                Err(SidecarError::new(
                    ErrorCode::SidecarTimeout,
                    format!(
                        "request '{method}' timed out after {}ms",
                        deadline.as_millis()
                    ),
                ))
            }
        }
    }

    /// Clean shutdown: best-effort `shutdown` request, letting the Node side
    /// flush its stdout and clean up child processes. Call [`Sidecar::kill`]
    /// afterwards if the process must be gone regardless.
    pub async fn shutdown(&self) {
        let _ = self.request("shutdown", serde_json::json!({})).await;
    }

    /// Hard-terminate the child process. Safe to call on an already-exited
    /// process; also fires automatically on drop via `kill_on_drop`.
    pub async fn kill(&self) {
        let mut guard = self.child.lock().await;
        let _ = guard.kill().await;
    }
}

async fn handle_stdout_line(
    inner: &Arc<Mutex<SidecarInner>>,
    line: &str,
    app: Option<&AppHandle>,
) -> Result<(), String> {
    let value: Value = serde_json::from_str(line).map_err(|e| e.to_string())?;
    if value.get("event").is_some() {
        let evt: EventEnvelope =
            serde_json::from_value(value.clone()).map_err(|e| format!("event decode: {e}"))?;
        if let Some(app) = app {
            forward_sidecar_event(app, &evt.event, evt.payload);
        } else {
            log::debug!("[sidecar event] {}", evt.event);
        }
        return Ok(());
    }
    let id = value
        .get("id")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "missing id".to_string())?
        .to_string();
    let ok = value.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let pending = {
        let mut guard = inner.lock().await;
        guard.pending.remove(&id)
    };
    let Some(pending) = pending else {
        return Ok(());
    };
    if ok {
        let success: SuccessEnvelope =
            serde_json::from_value(value).map_err(|e| format!("success decode: {e}"))?;
        let _ = pending.tx.send(Ok(success.result));
    } else {
        let err_env: ErrorEnvelope =
            serde_json::from_value(value).map_err(|e| format!("error decode: {e}"))?;
        let code = parse_error_code(&err_env.error.code);
        let mut e = SidecarError::new(code, err_env.error.message);
        if let Some(d) = err_env.error.details {
            e = e.with_details(d);
        }
        let _ = pending.tx.send(Err(e));
    }
    Ok(())
}

fn parse_error_code(s: &str) -> ErrorCode {
    match s {
        "FILE_NOT_FOUND" => ErrorCode::FileNotFound,
        "FILE_PERMISSION_DENIED" => ErrorCode::FilePermissionDenied,
        "FILE_CHANGED_EXTERNALLY" => ErrorCode::FileChangedExternally,
        "FILE_ENCODING_UNSUPPORTED" => ErrorCode::FileEncodingUnsupported,
        "SAVE_ATOMIC_REPLACE_FAILED" => ErrorCode::SaveAtomicReplaceFailed,
        "SIDECAR_START_FAILED" => ErrorCode::SidecarStartFailed,
        "SIDECAR_CRASHED" => ErrorCode::SidecarCrashed,
        "SIDECAR_TIMEOUT" => ErrorCode::SidecarTimeout,
        "PROTOCOL_INVALID" => ErrorCode::ProtocolInvalid,
        "RENDER_FAILED" => ErrorCode::RenderFailed,
        "RENDER_CANCELLED" => ErrorCode::RenderCancelled,
        "EXPORT_FAILED" => ErrorCode::ExportFailed,
        "EXPORT_CANCELLED" => ErrorCode::ExportCancelled,
        "BROWSER_NOT_FOUND" => ErrorCode::BrowserNotFound,
        "PANDOC_NOT_FOUND" => ErrorCode::PandocNotFound,
        "UNTRUSTED_OPERATION_BLOCKED" => ErrorCode::UntrustedOperationBlocked,
        "PATH_NOT_AUTHORIZED" => ErrorCode::PathNotAuthorized,
        "ROUNDTRIP_DATA_LOSS_RISK" => ErrorCode::RoundtripDataLossRisk,
        _ => ErrorCode::RenderFailed,
    }
}

/// Forward a sidecar protocol event to the webview (best-effort).
fn forward_sidecar_event(app: &AppHandle, event: &str, payload: Value) {
    match event {
        "exportProgress" => {
            let _ = app.emit("export-progress", payload);
        }
        "ready" => {
            let _ = app.emit("sidecar-ready", payload);
        }
        "log" => {
            log::info!("[sidecar event log] {payload}");
        }
        other => {
            log::debug!("[sidecar event] {other}: {payload}");
        }
    }
}

/// Windows Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`: the job
/// handle is held by this process and never closed, so when the LiteMark
/// process terminates for ANY reason (normal exit, panic, crash, task kill)
/// the kernel terminates every process in the job — the sidecar and any
/// grandchildren (Chrome) it spawned. This is the only reliable orphan-proof
/// mechanism on Windows; `kill_on_drop` requires the async runtime to run
/// destructors, which crash paths do not guarantee.
#[cfg(windows)]
mod kill_job {
    use core::ffi::c_void;

    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const PROCESS_TERMINATE: u32 = 0x0001;
    const PROCESS_SET_QUOTA: u32 = 0x0100;

    #[repr(C)]
    struct IoCounters {
        _read_ops: u64,
        _write_ops: u64,
        _other_ops: u64,
        _read_bytes: u64,
        _write_bytes: u64,
        _other_bytes: u64,
    }

    #[repr(C)]
    struct JobObjectBasicLimitInformation {
        _per_process_user_time_limit: i64,
        _per_job_user_time_limit: i64,
        limit_flags: u32,
        _minimum_working_set_size: usize,
        _maximum_working_set_size: usize,
        _active_process_limit: u32,
        _affinity: usize,
        _priority_class: u32,
        _scheduling_class: u32,
    }

    #[repr(C)]
    struct JobObjectExtendedLimitInformation {
        basic: JobObjectBasicLimitInformation,
        _io: IoCounters,
        _process_memory_limit: usize,
        _job_memory_limit: usize,
        _peak_process_memory_used: usize,
        _peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(attrs: *mut c_void, name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            job: *mut c_void,
            class: i32,
            info: *mut c_void,
            len: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: *mut c_void, process: *mut c_void) -> i32;
        fn OpenProcess(access: u32, inherit: i32, pid: usize) -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    /// Assign `pid` to a kill-on-close job. The job handle is intentionally
    /// leaked (never closed while the app lives).
    pub fn assign_child_to_kill_job(pid: u32) -> bool {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job.is_null() {
                return false;
            }
            let mut info: JobObjectExtendedLimitInformation = std::mem::zeroed();
            info.basic.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                &mut info as *mut _ as *mut c_void,
                std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
            ) == 0
            {
                CloseHandle(job);
                return false;
            }
            let process = OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA, 0, pid as usize);
            if process.is_null() {
                CloseHandle(job);
                return false;
            }
            let assigned = AssignProcessToJobObject(job, process) != 0;
            CloseHandle(process);
            assigned
        }
    }
}

async fn mark_crashed(inner: &Arc<Mutex<SidecarInner>>, reason: String) {
    let mut guard = inner.lock().await;
    guard.crashed = true;
    guard.last_exit = Some(reason.clone());
    let pending: HashMap<String, Pending> = std::mem::take(&mut guard.pending);
    for (_, p) in pending {
        let _ = p.tx.send(Err(SidecarError::new(
            ErrorCode::SidecarCrashed,
            reason.clone(),
        )));
    }
}
