use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

mod ig_watcher;
use ig_watcher::{
    create_or_show_watcher, handle_ig_profile_check_report, handle_ig_watcher_report,
    run_ig_profile_check, webview_data_dir, IgProfileCheckPayload, IgWatcherReportPayload,
    IgWatcherState, IgWatcherStatus, IG_PROFILE_CHECKER_LABEL, IG_WATCHER_LABEL,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerStatus {
    pub is_running: bool,
    pub status: String,
    pub pid: Option<u32>,
    pub last_error: Option<String>,
    pub recent_logs: Vec<String>,
}

#[derive(Default)]
pub struct AppState {
    pub worker_child: Arc<Mutex<Option<Child>>>,
    pub status: Arc<Mutex<String>>,
    pub last_error: Arc<Mutex<Option<String>>>,
    pub recent_logs: Arc<Mutex<Vec<String>>>,
    pub desktop_origin: Arc<Mutex<Option<String>>>,
    pub auth_storage_lock: Arc<Mutex<()>>,
    pub shutdown_cleaned: AtomicBool,
    pub deep_audit_child: Arc<Mutex<Option<Child>>>,
    pub deep_audit_stdin: Arc<Mutex<Option<std::process::ChildStdin>>>,
    pub deep_audit_stdout: Arc<Mutex<Option<BufReader<std::process::ChildStdout>>>>,
    pub deep_audit_exec_lock: Arc<tauri::async_runtime::Mutex<()>>,
    pub deep_audit_cancelled: Arc<AtomicBool>,
    pub deep_audit_queue_lock: Arc<Mutex<()>>,
}

fn sanitize_log_line(raw: &str) -> String {
    let mut sanitized = raw.to_string();

    // Redact Bearer credentials if present
    if let Some(idx) = sanitized.find("Bearer ") {
        let after = &sanitized[idx + 7..];
        let token_len = after.find(|c: char| c.is_whitespace() || c == '"' || c == '\'').unwrap_or(after.len());
        sanitized.replace_range(idx + 7..idx + 7 + token_len, "[REDACTED_AUTH_TOKEN]");
    }

    // Redact standalone JWT tokens (eyJ...)
    while let Some(idx) = sanitized.find("eyJ") {
        if let Some(end_idx) = sanitized[idx..].find(|c: char| c.is_whitespace() || c == '"' || c == '\'') {
            sanitized.replace_range(idx..idx + end_idx, "[REDACTED_JWT]");
        } else {
            sanitized.truncate(idx);
            sanitized.push_str("[REDACTED_JWT]");
            break;
        }
    }

    sanitized
}

fn push_log(logs: &Arc<Mutex<Vec<String>>>, sanitized: &str) {
    let mut l = logs.lock().unwrap();
    if l.len() >= 200 {
        l.remove(0);
    }
    l.push(sanitized.to_string());
}

fn validate_api_url(raw_url: &str) -> Result<String, String> {
    let trimmed = raw_url.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        #[cfg(debug_assertions)]
        return Ok("http://localhost:3000".to_string());

        #[cfg(not(debug_assertions))]
        return Err("API URL cannot be empty in production builds.".to_string());
    }

    let (scheme, rest) = if let Some(s) = trimmed.strip_prefix("https://") {
        ("https", s)
    } else if let Some(s) = trimmed.strip_prefix("http://") {
        ("http", s)
    } else {
        return Err("API URL must begin with https:// or http://".to_string());
    };

    let host_and_port = rest.split('/').next().unwrap_or("");
    let host = host_and_port.split(':').next().unwrap_or("").to_lowercase();

    if host == "localhost" || host == "127.0.0.1" {
        #[cfg(debug_assertions)]
        return Ok(trimmed.to_string());

        #[cfg(not(debug_assertions))]
        return Err("Connecting to localhost is disallowed in production builds.".to_string());
    }

    if scheme != "https" {
        return Err("Remote API connections must use HTTPS".to_string());
    }

    let is_allowed = host == "mast-flow.com"
        || host.ends_with(".mast-flow.com")
        || host.ends_with(".railway.app")
        || host.ends_with(".supabase.co");

    if !is_allowed {
        return Err(format!(
            "Unauthorized API host: '{}'. Only approved MAST cloud domains are allowed.",
            host
        ));
    }

    Ok(trimmed.to_string())
}

fn get_mast_data_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let p = PathBuf::from(local_app_data).join("MAST");
            let _ = std::fs::create_dir_all(&p);
            return p;
        }
        if let Ok(app_data) = std::env::var("APPDATA") {
            let p = PathBuf::from(app_data).join("MAST");
            let _ = std::fs::create_dir_all(&p);
            return p;
        }
    }
    if let Ok(home) = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")) {
        let p = PathBuf::from(home).join(".mast");
        let _ = std::fs::create_dir_all(&p);
        return p;
    }
    let p = PathBuf::from(".mast");
    let _ = std::fs::create_dir_all(&p);
    p
}

fn write_auth_token_file(token: &str) {
    let dir = get_mast_data_dir();
    let token_file = dir.join("auth.token");
    let _ = std::fs::write(&token_file, token.trim());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&token_file, std::fs::Permissions::from_mode(0o600));
    }
}

fn remove_auth_token_file() {
    let dir = get_mast_data_dir();
    let token_file = dir.join("auth.token");
    let _ = std::fs::remove_file(token_file);
}

fn write_active_plan_file(plan_id: &str) {
    let dir = get_mast_data_dir();
    let plan_file = dir.join("active_plan.txt");
    let _ = std::fs::write(&plan_file, plan_id.trim());
}

fn remove_active_plan_file() {
    let dir = get_mast_data_dir();
    let plan_file = dir.join("active_plan.txt");
    let _ = std::fs::remove_file(plan_file);
}

fn read_auth_storage_map(path: &std::path::Path) -> std::collections::BTreeMap<String, String> {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return std::collections::BTreeMap::new();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn write_auth_storage_map(
    path: &std::path::Path,
    map: &std::collections::BTreeMap<String, String>,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Failed to prepare auth dir: {}", e))?;
    }
    let serialized = serde_json::to_string(map).map_err(|e| format!("Failed to serialize auth map: {}", e))?;
    std::fs::write(path, serialized).map_err(|e| format!("Failed to write auth store: {}", e))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn get_auth_storage_item_at(
    lock: &Mutex<()>,
    path: &std::path::Path,
    key: &str,
) -> Result<Option<String>, String> {
    let _guard = lock.lock().map_err(|_| "Auth storage lock poisoned".to_string())?;
    Ok(read_auth_storage_map(path).get(key).cloned())
}

fn set_auth_storage_item_at(
    lock: &Mutex<()>,
    path: &std::path::Path,
    key: &str,
    value: &str,
) -> Result<(), String> {
    let _guard = lock.lock().map_err(|_| "Auth storage lock poisoned".to_string())?;
    let mut map = read_auth_storage_map(path);
    map.insert(key.to_string(), value.to_string());
    write_auth_storage_map(path, &map)
}

fn remove_auth_storage_item_at(
    lock: &Mutex<()>,
    path: &std::path::Path,
    key: &str,
) -> Result<(), String> {
    let _guard = lock.lock().map_err(|_| "Auth storage lock poisoned".to_string())?;
    let mut map = read_auth_storage_map(path);
    map.remove(key);
    if map.is_empty() {
        let _ = std::fs::remove_file(path);
        return Ok(());
    }
    write_auth_storage_map(path, &map)
}

fn is_desktop_local_host(host: &str) -> bool {
    matches!(host, "tauri.localhost" | "localhost" | "127.0.0.1")
}

fn is_remote_oauth_redirect_host(host: &str) -> bool {
    host == "mast-flow.vercel.app"
        || host == "mast-flow.com"
        || host.ends_with(".mast-flow.com")
}

fn default_desktop_origin() -> &'static str {
    #[cfg(windows)]
    {
        "http://tauri.localhost"
    }
    #[cfg(not(windows))]
    {
        "tauri://localhost"
    }
}

fn build_desktop_return_url(base_origin: &str, path: Option<&str>) -> Result<tauri::Url, String> {
    let target_path = path
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .unwrap_or("/dashboard");
    if !target_path.starts_with('/') || target_path.starts_with("//") {
        return Err("Desktop navigation path must be a relative route starting with '/'.".to_string());
    }
    let full = format!("{}{}", base_origin.trim_end_matches('/'), target_path);
    tauri::Url::parse(&full).map_err(|e| format!("Invalid desktop return URL: {}", e))
}

const REMOTE_OAUTH_BRIDGE_JS: &str = r#"(function () {
  if (window.__mastDesktopOAuthBridgeStarted) return;
  window.__mastDesktopOAuthBridgeStarted = true;
  var deadline = Date.now() + 10000;
  function findSessionEntry() {
    try {
      for (var i = 0; i < window.localStorage.length; i++) {
        var k = window.localStorage.key(i);
        if (!k || !/^sb-[a-z0-9-]+-auth-token$/i.test(k)) continue;
        var v = window.localStorage.getItem(k);
        if (!v) continue;
        var parsed = JSON.parse(v);
        if (parsed && parsed.access_token && parsed.refresh_token) {
          return { key: k, value: v };
        }
      }
    } catch (_) {}
    return null;
  }
  async function pump() {
    var entry = findSessionEntry();
    if (entry && window.__TAURI_INTERNALS__ && typeof window.__TAURI_INTERNALS__.invoke === "function") {
      try {
        await window.__TAURI_INTERNALS__.invoke("set_desktop_auth_item", {
          key: entry.key,
          value: entry.value,
        });
        try {
          window.localStorage.removeItem(entry.key);
        } catch (_) {}
        await window.__TAURI_INTERNALS__.invoke("return_to_desktop_app", {
          path: "/dashboard",
        });
        return;
      } catch (_) {}
    }
    if (Date.now() < deadline) {
      window.setTimeout(pump, 150);
    }
  }
  void pump();
})();"#;

#[derive(Debug, Clone)]
pub struct ResolvedWorker {
    pub executable: PathBuf,
    pub args: Vec<String>,
    pub work_dir: PathBuf,
    pub is_python: bool,
    pub mode: String,
}

fn resolve_worker(app: &AppHandle) -> Result<ResolvedWorker, String> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));

    // 0. Manual environment variable override (e.g. MAST_DESKTOP_WORKER_PATH or MAST_WORKER_EXECUTABLE)
    if let Ok(override_path_str) = std::env::var("MAST_DESKTOP_WORKER_PATH").or_else(|_| std::env::var("MAST_WORKER_EXECUTABLE")) {
        let override_path = PathBuf::from(&override_path_str);
        if override_path.exists() {
            if override_path.extension().map_or(false, |ext| ext == "py") {
                let work_dir = override_path.parent().and_then(|p| p.parent()).unwrap_or(&cwd).to_path_buf();
                return Ok(ResolvedWorker {
                    executable: PathBuf::from("python"),
                    args: vec![override_path.to_string_lossy().to_string()],
                    work_dir,
                    is_python: true,
                    mode: "custom-override-python".to_string(),
                });
            } else {
                let work_dir = override_path.parent().unwrap_or(&cwd).to_path_buf();
                return Ok(ResolvedWorker {
                    executable: override_path,
                    args: vec![],
                    work_dir,
                    is_python: false,
                    mode: "custom-override-binary".to_string(),
                });
            }
        }
    }

    // 1. In development mode (debug_assertions), prioritize the live Python source script
    // unless explicitly overridden by MAST_DESKTOP_USE_PACKAGED_WORKER=1
    let force_packaged = std::env::var("MAST_DESKTOP_USE_PACKAGED_WORKER")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    if cfg!(debug_assertions) && !force_packaged {
        // Find mast-lead-engine/desktop_worker.py
        let candidate_dirs = [
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().map(|p| p.to_path_buf()),
            Some(cwd.clone()),
            cwd.parent().map(|p| p.to_path_buf()),
        ];

        for base in candidate_dirs.into_iter().flatten() {
            let py_script = base.join("mast-lead-engine").join("desktop_worker.py");
            if py_script.exists() {
                return Ok(ResolvedWorker {
                    executable: PathBuf::from("python"),
                    args: vec![py_script.to_string_lossy().to_string()],
                    work_dir: base,
                    is_python: true,
                    mode: "development-python".to_string(),
                });
            }
        }
    }

    // 2. Packaged resource directory (<resource_dir>/bin/mast-desktop-worker/mast-desktop-worker.exe or <resource_dir>/bin/mast-desktop-worker.exe)
    if let Ok(resource_dir) = app.path().resource_dir() {
        let packaged_sub = resource_dir.join("bin").join("mast-desktop-worker").join("mast-desktop-worker.exe");
        if packaged_sub.exists() {
            let work_dir = packaged_sub.parent().unwrap_or(&cwd).to_path_buf();
            return Ok(ResolvedWorker {
                executable: packaged_sub,
                args: vec![],
                work_dir,
                is_python: false,
                mode: "packaged-resource".to_string(),
            });
        }
        let packaged_root = resource_dir.join("bin").join("mast-desktop-worker.exe");
        if packaged_root.exists() {
            let work_dir = packaged_root.parent().unwrap_or(&cwd).to_path_buf();
            return Ok(ResolvedWorker {
                executable: packaged_root,
                args: vec![],
                work_dir,
                is_python: false,
                mode: "packaged-resource".to_string(),
            });
        }
    }

    // 3. Relative to current exe (installed or release build)
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(exe_dir) = current_exe.parent() {
            let local_sub = exe_dir.join("bin").join("mast-desktop-worker").join("mast-desktop-worker.exe");
            if local_sub.exists() {
                let work_dir = local_sub.parent().unwrap_or(&cwd).to_path_buf();
                return Ok(ResolvedWorker {
                    executable: local_sub,
                    args: vec![],
                    work_dir,
                    is_python: false,
                    mode: "packaged-exe-relative".to_string(),
                });
            }
            let local_bin = exe_dir.join("mast-desktop-worker.exe");
            if local_bin.exists() {
                let work_dir = local_bin.parent().unwrap_or(&cwd).to_path_buf();
                return Ok(ResolvedWorker {
                    executable: local_bin,
                    args: vec![],
                    work_dir,
                    is_python: false,
                    mode: "packaged-exe-relative".to_string(),
                });
            }
            let dist_bin = exe_dir.join("dist-worker").join("mast-desktop-worker").join("mast-desktop-worker.exe");
            if dist_bin.exists() {
                let work_dir = dist_bin.parent().unwrap_or(&cwd).to_path_buf();
                return Ok(ResolvedWorker {
                    executable: dist_bin,
                    args: vec![],
                    work_dir,
                    is_python: false,
                    mode: "packaged-dist".to_string(),
                });
            }
        }
    }

    // 4. Staged or dist binaries in dev/build directory (used when packaging or testing binary builds)
    let staged = cwd.join("src-tauri").join("bin").join("mast-desktop-worker").join("mast-desktop-worker.exe");
    if staged.exists() {
        let work_dir = staged.parent().unwrap_or(&cwd).to_path_buf();
        return Ok(ResolvedWorker {
            executable: staged,
            args: vec![],
            work_dir,
            is_python: false,
            mode: "development-staged-binary".to_string(),
        });
    }
    let dev_dist = cwd.join("dist-worker").join("mast-desktop-worker").join("mast-desktop-worker.exe");
    if dev_dist.exists() {
        let work_dir = dev_dist.parent().unwrap_or(&cwd).to_path_buf();
        return Ok(ResolvedWorker {
            executable: dev_dist,
            args: vec![],
            work_dir,
            is_python: false,
            mode: "development-dist-binary".to_string(),
        });
    }

    // 5. Fallback to python script if binaries not found (even in non-debug mode)
    let candidate_dirs = [
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().map(|p| p.to_path_buf()),
        Some(cwd.clone()),
        cwd.parent().map(|p| p.to_path_buf()),
    ];
    for base in candidate_dirs.into_iter().flatten() {
        let py_script = base.join("mast-lead-engine").join("desktop_worker.py");
        if py_script.exists() {
            return Ok(ResolvedWorker {
                executable: PathBuf::from("python"),
                args: vec![py_script.to_string_lossy().to_string()],
                work_dir: base,
                is_python: true,
                mode: "python-fallback".to_string(),
            });
        }
    }

    Err("MAST Desktop Worker executable not found. Build mast-desktop-worker or bundle in bin/.".to_string())
}

#[tauri::command]
fn get_desktop_info() -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({
        "is_desktop": true,
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

#[tauri::command]
fn get_worker_status(state: State<AppState>) -> Result<WorkerStatus, String> {
    let mut child_guard = state.worker_child.lock().unwrap();
    let mut status_guard = state.status.lock().unwrap();
    let mut last_error_guard = state.last_error.lock().unwrap();
    let logs_guard = state.recent_logs.lock().unwrap();

    let mut pid = None;
    let mut is_running = false;

    if let Some(ref mut child) = *child_guard {
        match child.try_wait() {
            Ok(Some(exit_status)) => {
                is_running = false;
                if !exit_status.success() && last_error_guard.is_none() {
                    *last_error_guard = Some(format!("Worker process exited with code: {:?}", exit_status.code()));
                    *status_guard = "error".to_string();
                } else {
                    *status_guard = "stopped".to_string();
                }
                *child_guard = None;
            }
            Ok(None) => {
                is_running = true;
                pid = Some(child.id());
                *status_guard = "running".to_string();
            }
            Err(e) => {
                *last_error_guard = Some(format!("Failed to query worker status: {}", e));
                *status_guard = "error".to_string();
            }
        }
    }

    Ok(WorkerStatus {
        is_running,
        status: status_guard.clone(),
        pid,
        last_error: last_error_guard.clone(),
        recent_logs: logs_guard.clone(),
    })
}

#[tauri::command]
fn start_worker(
    app: AppHandle,
    state: State<AppState>,
    api_url: Option<String>,
    auth_token: String,
) -> Result<WorkerStatus, String> {
    if auth_token.trim().is_empty() {
        return Err("A valid user JWT authentication token is required to start the desktop worker.".to_string());
    }

    let raw_api_url = match api_url {
        Some(ref u) if !u.trim().is_empty() => u.clone(),
        _ => {
            #[cfg(debug_assertions)]
            {
                "http://localhost:3000".to_string()
            }
            #[cfg(not(debug_assertions))]
            {
                return Err("API URL is required to start the desktop worker in production.".to_string());
            }
        }
    };

    // SSRF & token exfiltration guard: strictly validate target API host
    let validated_api_url = validate_api_url(&raw_api_url)?;

    let mut child_guard = state.worker_child.lock().unwrap();
    if let Some(ref mut child) = *child_guard {
        if let Ok(None) = child.try_wait() {
            return Ok(WorkerStatus {
                is_running: true,
                status: "running".to_string(),
                pid: Some(child.id()),
                last_error: None,
                recent_logs: state.recent_logs.lock().unwrap().clone(),
            });
        }
    }

    // Clear any leftover orphaned mast-desktop-worker.exe before spawning a fresh one.
    terminate_orphaned_workers();
    state.shutdown_cleaned.store(false, Ordering::Relaxed);

    let resolved = resolve_worker(&app)?;
    let mut cmd = Command::new(&resolved.executable);
    cmd.current_dir(&resolved.work_dir);

    for arg in &resolved.args {
        cmd.arg(arg);
    }

    cmd.arg("--api-url").arg(validated_api_url);
    let desktop_concurrency = std::env::var("MAST_DESKTOP_CONCURRENCY")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "auto".to_string());
    cmd.arg("--concurrency").arg(desktop_concurrency);

    // Pass auth token securely via environment variable (not visible in command line / Process Explorer)
    write_auth_token_file(&auth_token);
    cmd.env("MAST_AUTH_TOKEN", auth_token.trim());

    if resolved.is_python {
        cmd.env("PYTHONUNBUFFERED", "1");
        cmd.env("PYTHONIOENCODING", "utf-8");
    }

    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW = 0x08000000
        cmd.creation_flags(0x08000000);
    }

    println!(
        "[desktop-worker:launcher] Spawning worker mode={} executable={:?} work_dir={:?} args={:?}",
        resolved.mode, resolved.executable, resolved.work_dir, resolved.args
    );

    let mut child = cmd.spawn().map_err(|e| format!("Failed to spawn worker ({:?}): {}", resolved.executable, e))?;
    let pid = child.id();
    println!(
        "[desktop-worker:launcher] Worker process started successfully with PID {}",
        pid
    );

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let logs_arc = Arc::clone(&state.recent_logs);
    let err_slot = Arc::clone(&state.last_error);

    if let Some(out) = stdout {
        let logs = Arc::clone(&logs_arc);
        thread::spawn(move || {
            let reader = BufReader::new(out);
            for line in reader.lines().flatten() {
                let sanitized = sanitize_log_line(&line);
                println!("[desktop-worker:stdout] {}", sanitized);
                push_log(&logs, &sanitized);
            }
        });
    }

    if let Some(err) = stderr {
        let logs = Arc::clone(&logs_arc);
        let err_slot_clone = Arc::clone(&err_slot);
        thread::spawn(move || {
            let reader = BufReader::new(err);
            for line in reader.lines().flatten() {
                let sanitized = sanitize_log_line(&line);
                eprintln!("[desktop-worker:stderr] {}", sanitized);
                if sanitized.contains("[ERROR]")
                    || sanitized.contains("Error")
                    || sanitized.contains("Exception")
                    || sanitized.contains("Traceback")
                {
                    let mut e = err_slot_clone.lock().unwrap();
                    if e.is_none() {
                        *e = Some(sanitized.clone());
                    }
                }
                push_log(&logs, &sanitized);
            }
        });
    }

    *child_guard = Some(child);
    *state.status.lock().unwrap() = "running".to_string();
    *state.last_error.lock().unwrap() = None;

    Ok(WorkerStatus {
        is_running: true,
        status: "running".to_string(),
        pid: Some(pid),
        last_error: None,
        recent_logs: state.recent_logs.lock().unwrap().clone(),
    })
}

#[tauri::command]
fn update_worker_token(auth_token: String) -> Result<(), String> {
    if auth_token.trim().is_empty() {
        return Err("Cannot update with empty auth token".to_string());
    }
    write_auth_token_file(&auth_token);
    Ok(())
}

#[tauri::command]
fn set_active_plan(plan_id: Option<String>) -> Result<(), String> {
    match plan_id {
        Some(ref id) if !id.trim().is_empty() => {
            write_active_plan_file(id);
        }
        _ => {
            remove_active_plan_file();
        }
    }
    Ok(())
}

fn terminate_orphaned_workers() {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/IM", "mast-desktop-worker.exe"])
            .creation_flags(0x08000000)
            .status();
    }
}

fn terminate_child_process_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let pid = child.id();
        println!("[desktop-worker:lifecycle] Terminating process tree for PID {}", pid);
        let _ = Command::new("taskkill")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(0x08000000)
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn terminate_deep_audit_daemon(state: &AppState) {
    state.deep_audit_cancelled.store(true, Ordering::SeqCst);
    {
        let mut stdin_guard = state.deep_audit_stdin.lock().unwrap();
        *stdin_guard = None;
    }
    {
        let mut stdout_guard = state.deep_audit_stdout.lock().unwrap();
        *stdout_guard = None;
    }
    let mut child_guard = state.deep_audit_child.lock().unwrap();
    if let Some(ref mut child) = *child_guard {
        terminate_child_process_tree(child);
    }
    *child_guard = None;
}

fn cleanup_worker_state(state: &AppState) {
    terminate_deep_audit_daemon(state);
    let mut child_guard = state.worker_child.lock().unwrap();
    let had_child = child_guard.is_some();
    if let Some(ref mut child) = *child_guard {
        terminate_child_process_tree(child);
    }
    *child_guard = None;
    let already_cleaned = state.shutdown_cleaned.swap(true, Ordering::SeqCst);
    if had_child || !already_cleaned {
        terminate_orphaned_workers();
    }
    *state.status.lock().unwrap() = "stopped".to_string();
    remove_auth_token_file();
    remove_active_plan_file();
}

#[tauri::command]
async fn stop_worker(app: AppHandle) -> Result<WorkerStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        cleanup_worker_state(&state);
        let last_error = state.last_error.lock().unwrap().clone();
        let recent_logs = state.recent_logs.lock().unwrap().clone();

        WorkerStatus {
            is_running: false,
            status: "stopped".to_string(),
            pid: None,
            last_error,
            recent_logs,
        }
    })
    .await
    .map_err(|e| format!("Failed to stop worker: {}", e))
}

#[tauri::command]
fn get_desktop_auth_item(state: State<AppState>, key: String) -> Result<Option<String>, String> {
    if key.trim().is_empty() {
        return Ok(None);
    }
    let path = get_mast_data_dir().join("auth-storage.json");
    get_auth_storage_item_at(&state.auth_storage_lock, &path, &key)
}

#[tauri::command]
fn set_desktop_auth_item(state: State<AppState>, key: String, value: String) -> Result<(), String> {
    if key.trim().is_empty() {
        return Err("Auth storage key cannot be empty".to_string());
    }
    let path = get_mast_data_dir().join("auth-storage.json");
    set_auth_storage_item_at(&state.auth_storage_lock, &path, &key, &value)
}

#[tauri::command]
fn remove_desktop_auth_item(state: State<AppState>, key: String) -> Result<(), String> {
    if key.trim().is_empty() {
        return Ok(());
    }
    let path = get_mast_data_dir().join("auth-storage.json");
    remove_auth_storage_item_at(&state.auth_storage_lock, &path, &key)
}

#[tauri::command]
fn return_to_desktop_app(
    webview: tauri::Webview,
    state: State<AppState>,
    path: Option<String>,
) -> Result<(), String> {
    let base_origin = state
        .desktop_origin
        .lock()
        .map_err(|_| "Desktop origin lock poisoned".to_string())?
        .clone()
        .unwrap_or_else(|| default_desktop_origin().to_string());
    let target_url = build_desktop_return_url(&base_origin, path.as_deref())?;
    webview
        .navigate(target_url)
        .map_err(|e| format!("Failed to return to desktop app: {}", e))
}

fn validate_external_popup_url(raw_url: &str) -> Result<tauri::Url, String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err("External URL cannot be empty.".to_string());
    }
    let parsed = tauri::Url::parse(trimmed)
        .map_err(|e| format!("Invalid external URL: {}", e))?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return Err(format!("Unsupported URL scheme '{}': only http and https are allowed.", scheme));
    }
    if !parsed.has_host() {
        return Err("External URL must include a host.".to_string());
    }
    Ok(parsed)
}

#[cfg(windows)]
fn find_chrome_executable() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    for env_key in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
        if let Ok(base) = std::env::var(env_key) {
            if !base.trim().is_empty() {
                candidates.push(
                    PathBuf::from(base)
                        .join("Google")
                        .join("Chrome")
                        .join("Application")
                        .join("chrome.exe"),
                );
            }
        }
    }
    candidates.push(PathBuf::from(r"C:\Program Files\Google\Chrome\Application\chrome.exe"));
    candidates.push(PathBuf::from(r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"));
    candidates.into_iter().find(|p| p.is_file())
}

#[tauri::command]
fn open_external_popup(url: String) -> Result<(), String> {
    let parsed = validate_external_popup_url(&url)?;
    let target = parsed.as_str();

    #[cfg(windows)]
    {
        if let Some(chrome_exe) = find_chrome_executable() {
            Command::new(chrome_exe)
                .arg(format!("--app={}", target))
                .arg("--window-size=1120,780")
                .spawn()
                .map_err(|e| format!("Failed to launch Chrome popup: {}", e))?;
            return Ok(());
        }
        Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", target])
            .spawn()
            .map_err(|e| format!("Failed to open URL in browser: {}", e))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        let app_arg = format!("--app={}", target);
        if Command::new("open")
            .args(["-na", "Google Chrome", "--args", &app_arg, "--window-size=1120,780"])
            .spawn()
            .is_ok()
        {
            return Ok(());
        }
        Command::new("open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("Failed to open URL in browser: {}", e))?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let app_arg = format!("--app={}", target);
        for bin in ["google-chrome", "chromium", "chromium-browser"] {
            if Command::new(bin)
                .args([&app_arg, "--window-size=1120,780"])
                .spawn()
                .is_ok()
            {
                return Ok(());
            }
        }
        Command::new("xdg-open")
            .arg(target)
            .spawn()
            .map_err(|e| format!("Failed to open URL in browser: {}", e))?;
        return Ok(());
    }
}

#[tauri::command]
fn get_ig_watcher_status(app: AppHandle, ig_state: State<IgWatcherState>) -> IgWatcherStatus {
    ig_state.snapshot(&app)
}

#[tauri::command]
async fn open_ig_watcher(
    app: AppHandle,
    ig_state: State<'_, IgWatcherState>,
    auto_hide_after_login: Option<bool>,
) -> Result<IgWatcherStatus, String> {
    let should_auto_hide = auto_hide_after_login.unwrap_or_else(|| {
        ig_state
            .inner
            .lock()
            .map(|g| !g.connected)
            .unwrap_or(true)
    });
    create_or_show_watcher(&app, &ig_state, true, should_auto_hide)
}

#[tauri::command]
async fn ensure_ig_watcher_background(
    app: AppHandle,
    ig_state: State<'_, IgWatcherState>,
) -> Result<IgWatcherStatus, String> {
    let should_resume = ig_state
        .inner
        .lock()
        .map(|g| g.enabled && g.connected)
        .unwrap_or(false);
    if !should_resume {
        return Ok(ig_state.snapshot(&app));
    }
    create_or_show_watcher(&app, &ig_state, false, false)
}

#[tauri::command]
async fn refresh_ig_watcher(
    app: AppHandle,
    ig_state: State<'_, IgWatcherState>,
) -> Result<IgWatcherStatus, String> {
    let needs_login = ig_state
        .inner
        .lock()
        .map(|g| g.state == "needs_login")
        .unwrap_or(false);

    if let Some(win) = app.get_webview_window(IG_WATCHER_LABEL) {
        if needs_login {
            let _ = win.show();
            let _ = win.unminimize();
            let _ = win.set_focus();
        } else {
            let _ = win.eval(
                "if (location.pathname.startsWith('/direct') && typeof window.__mastIgScanNow === 'function') { window.__mastIgScanNow(true); } else if (location.hostname.endsWith('instagram.com') && !location.pathname.startsWith('/accounts') && !location.pathname.startsWith('/challenge')) { location.href = 'https://www.instagram.com/direct/inbox/'; }",
            );
        }
    } else if ig_state.inner.lock().map(|g| g.enabled).unwrap_or(false) {
        let _ = create_or_show_watcher(&app, &ig_state, needs_login, needs_login);
    }
    Ok(ig_state.snapshot(&app))
}

#[tauri::command]
async fn disconnect_ig_watcher(
    app: AppHandle,
    ig_state: State<'_, IgWatcherState>,
) -> Result<IgWatcherStatus, String> {
    {
        let mut guard = ig_state.inner.lock().unwrap();
        guard.enabled = false;
        guard.connected = false;
        guard.state = "disabled".to_string();
        guard.auto_hide_on_login = false;
        guard.last_error = None;
        guard.force_close = true;
        ig_state.persist_config(false, false);
    }

    if let Some(win) = app.get_webview_window(IG_WATCHER_LABEL) {
        let _ = win.destroy();
    }

    let data_dir = webview_data_dir(&ig_state.data_dir);
    thread::spawn(move || {
        // Give WebView2 subprocess a brief moment to release locks before wiping cookies
        thread::sleep(std::time::Duration::from_millis(350));
        let _ = std::fs::remove_dir_all(data_dir);
    });

    Ok(ig_state.snapshot(&app))
}

#[tauri::command]
fn report_ig_watcher_state(
    webview: tauri::Webview,
    app: AppHandle,
    ig_state: State<IgWatcherState>,
    payload: IgWatcherReportPayload,
) -> Result<IgWatcherStatus, String> {
    if webview.label() != IG_WATCHER_LABEL {
        return Err("Unauthorized webview for IG watcher report".to_string());
    }
    Ok(handle_ig_watcher_report(&app, &ig_state, payload))
}

#[tauri::command]
async fn check_ig_profile_desktop(
    app: AppHandle,
    ig_state: State<'_, IgWatcherState>,
    handle: String,
) -> Result<IgProfileCheckPayload, String> {
    Ok(run_ig_profile_check(&app, &ig_state, handle).await)
}

#[tauri::command]
async fn find_owners_desktop(
    app: AppHandle,
    leads: Vec<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    if leads.is_empty() {
        return Ok(serde_json::json!({ "results": [] }));
    }
    let capped: Vec<serde_json::Value> = leads.into_iter().take(50).collect();
    let payload_bytes = serde_json::to_vec(&capped)
        .map_err(|e| format!("Failed to serialize leads for desktop owner finder: {}", e))?;

    let resolved = resolve_worker(&app)?;
    app.state::<AppState>()
        .shutdown_cleaned
        .store(false, Ordering::Relaxed);

    tauri::async_runtime::spawn_blocking(move || {
        let mut cmd = Command::new(&resolved.executable);
        cmd.current_dir(&resolved.work_dir);
        for arg in &resolved.args {
            cmd.arg(arg);
        }
        cmd.arg("--find-owner-stdin");
        cmd.env("PYTHONUNBUFFERED", "1");
        cmd.env("PYTHONIOENCODING", "utf-8");
        cmd.stdin(Stdio::piped());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // CREATE_NO_WINDOW = 0x08000000
            cmd.creation_flags(0x08000000);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to launch desktop owner finder: {}", e))?;

        if let Some(mut stdin) = child.stdin.take() {
            stdin
                .write_all(&payload_bytes)
                .map_err(|e| format!("Failed to send leads to desktop owner finder: {}", e))?;
        }

        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let stdout_handle = thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut out) = stdout_pipe {
                let _ = out.read_to_end(&mut buf);
            }
            buf
        });
        let stderr_handle = thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut err) = stderr_pipe {
                let _ = err.read_to_end(&mut buf);
            }
            buf
        });

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) => {
                    if std::time::Instant::now() >= deadline {
                        terminate_child_process_tree(&mut child);
                        return Err("Desktop owner finder timed out after 60s".to_string());
                    }
                    thread::sleep(std::time::Duration::from_millis(120));
                }
                Err(e) => return Err(format!("Desktop owner finder process failed: {}", e)),
            }
        };

        let stdout_bytes = stdout_handle.join().unwrap_or_default();
        let stderr_bytes = stderr_handle.join().unwrap_or_default();

        if !status.success() {
            let err_txt = String::from_utf8_lossy(&stderr_bytes);
            let snippet = err_txt.trim().chars().take(240).collect::<String>();
            return Err(format!(
                "Desktop owner finder exited with {:?}: {}",
                status.code(),
                snippet
            ));
        }

        let stdout_str = String::from_utf8_lossy(&stdout_bytes);
        for line in stdout_str.lines().rev() {
            let trimmed = line.trim();
            if trimmed.starts_with('{') && trimmed.ends_with('}') {
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
                    return Ok(parsed);
                }
            }
        }

        Err("Desktop owner finder returned no JSON output".to_string())
    })
    .await
    .map_err(|e| format!("Desktop owner finder task panicked: {}", e))?
}

#[tauri::command]
fn report_ig_profile_check(
    webview: tauri::Webview,
    ig_state: State<IgWatcherState>,
    payload: IgProfileCheckPayload,
) -> Result<(), String> {
    if webview.label() != IG_WATCHER_LABEL && webview.label() != IG_PROFILE_CHECKER_LABEL {
        return Err("Unauthorized webview for IG profile check report".to_string());
    }
    handle_ig_profile_check_report(&ig_state, payload);
    Ok(())
}

fn ensure_deep_audit_daemon(app: &AppHandle, state: &AppState) -> Result<(), String> {
    let mut child_guard = state.deep_audit_child.lock().unwrap();
    if let Some(ref mut existing) = *child_guard {
        if let Ok(None) = existing.try_wait() {
            return Ok(());
        }
    }
    *child_guard = None;
    *state.deep_audit_stdin.lock().unwrap() = None;
    *state.deep_audit_stdout.lock().unwrap() = None;

    let resolved = resolve_worker(app)?;
    let mut cmd = Command::new(&resolved.executable);
    cmd.current_dir(&resolved.work_dir);
    for arg in &resolved.args {
        cmd.arg(arg);
    }
    cmd.arg("--deep-audit-daemon");
    cmd.env("PYTHONUNBUFFERED", "1");
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.stdin(Stdio::piped());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start local deep audit worker: {}", e))?;

    let stdin = child.stdin.take().ok_or("Failed to attach stdin to deep audit worker")?;
    let stdout = child.stdout.take().ok_or("Failed to attach stdout to deep audit worker")?;
    let stderr = child.stderr.take();

    if let Some(err) = stderr {
        let logs = Arc::clone(&state.recent_logs);
        thread::spawn(move || {
            let reader = BufReader::new(err);
            for line in reader.lines().flatten() {
                let sanitized = sanitize_log_line(&line);
                eprintln!("[deep-audit:stderr] {}", sanitized);
                push_log(&logs, &sanitized);
            }
        });
    }

    let mut reader = BufReader::new(stdout);
    let mut ready_line = String::new();
    let read_res = reader
        .read_line(&mut ready_line)
        .map_err(|e| format!("Deep audit worker failed during startup handshake: {}", e))?;
    if read_res == 0 {
        terminate_child_process_tree(&mut child);
        return Err("Deep audit worker exited before reporting readiness".to_string());
    }
    let parsed: serde_json::Value = serde_json::from_str(ready_line.trim())
        .map_err(|e| format!("Invalid deep audit worker startup message: {}", e))?;
    if parsed.get("type").and_then(|v| v.as_str()) == Some("startup_error") {
        let err_msg = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("Deep audit worker startup failed");
        terminate_child_process_tree(&mut child);
        return Err(err_msg.to_string());
    }
    if parsed.get("type").and_then(|v| v.as_str()) != Some("ready") {
        terminate_child_process_tree(&mut child);
        return Err(format!("Unexpected deep audit startup line: {}", ready_line.trim()));
    }

    *state.deep_audit_stdin.lock().unwrap() = Some(stdin);
    *state.deep_audit_stdout.lock().unwrap() = Some(reader);
    *child_guard = Some(child);
    Ok(())
}

#[tauri::command]
async fn run_deep_audit_desktop(
    app: AppHandle,
    state: State<'_, AppState>,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    // Strictly serialize desktop deep audits: maximum 1 active deep audit at any moment.
    let exec_lock = Arc::clone(&state.deep_audit_exec_lock);
    let _exec_guard = exec_lock.lock().await;

    state.deep_audit_cancelled.store(false, Ordering::SeqCst);
    state.shutdown_cleaned.store(false, Ordering::SeqCst);

    let app_handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let st = app_handle.state::<AppState>();
        ensure_deep_audit_daemon(&app_handle, &st)?;

        let req_id = format!(
            "da-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let msg = serde_json::json!({
            "requestId": req_id,
            "payload": payload,
        });
        let msg_line = format!(
            "{}\n",
            serde_json::to_string(&msg).map_err(|e| format!("Failed to serialize audit request: {}", e))?
        );

        {
            let mut stdin_guard = st.deep_audit_stdin.lock().unwrap();
            let stdin = stdin_guard
                .as_mut()
                .ok_or_else(|| "Deep audit worker stdin unavailable".to_string())?;
            if let Err(e) = stdin.write_all(msg_line.as_bytes()).and_then(|_| stdin.flush()) {
                drop(stdin_guard);
                terminate_deep_audit_daemon(&st);
                return Err(format!("Failed writing to local deep audit worker: {}", e));
            }
        }

        loop {
            if st.deep_audit_cancelled.load(Ordering::SeqCst) {
                return Err("Deep audit cancelled".to_string());
            }

            let mut line = String::new();
            let bytes = {
                let mut stdout_guard = st.deep_audit_stdout.lock().unwrap();
                let reader = match stdout_guard.as_mut() {
                    Some(r) => r,
                    None => return Err("Deep audit worker stopped".to_string()),
                };
                reader.read_line(&mut line)
            };

            match bytes {
                Ok(0) => {
                    if st.deep_audit_cancelled.load(Ordering::SeqCst) {
                        return Err("Deep audit cancelled".to_string());
                    }
                    terminate_deep_audit_daemon(&st);
                    return Err("Local deep audit worker exited unexpectedly".to_string());
                }
                Ok(_) => {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                        continue;
                    };
                    let msg_type = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("");
                    if msg_type == "progress" {
                        let _ = app_handle.emit("deep-audit-progress", &parsed);
                        continue;
                    }
                    if msg_type == "result" {
                        let ok = parsed.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
                        if ok {
                            return Ok(parsed.get("evidence").cloned().unwrap_or(serde_json::Value::Null));
                        } else {
                            let err_txt = parsed
                                .get("error")
                                .and_then(|v| v.as_str())
                                .unwrap_or("Local deep audit failed");
                            return Err(err_txt.to_string());
                        }
                    }
                }
                Err(e) => {
                    terminate_deep_audit_daemon(&st);
                    return Err(format!("Failed reading deep audit worker output: {}", e));
                }
            }
        }
    })
    .await
    .map_err(|e| format!("Deep audit task panicked: {}", e))?
}

#[tauri::command]
async fn cancel_deep_audit_desktop(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        terminate_deep_audit_daemon(&state);
    })
    .await
    .map_err(|e| format!("Failed to cancel deep audit: {}", e))
}

#[tauri::command]
fn get_deep_audit_queue_state(state: State<AppState>, key: String) -> Result<Option<String>, String> {
    if key.trim().is_empty() {
        return Ok(None);
    }
    let path = get_mast_data_dir().join("deep-audit-queue.json");
    get_auth_storage_item_at(&state.deep_audit_queue_lock, &path, &key)
}

#[tauri::command]
fn set_deep_audit_queue_state(state: State<AppState>, key: String, value: String) -> Result<(), String> {
    if key.trim().is_empty() {
        return Err("Queue storage key cannot be empty".to_string());
    }
    let path = get_mast_data_dir().join("deep-audit-queue.json");
    set_auth_storage_item_at(&state.deep_audit_queue_lock, &path, &key, &value)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app_state = AppState {
        worker_child: Arc::new(Mutex::new(None)),
        status: Arc::new(Mutex::new("stopped".to_string())),
        last_error: Arc::new(Mutex::new(None)),
        recent_logs: Arc::new(Mutex::new(Vec::new())),
        desktop_origin: Arc::new(Mutex::new(None)),
        auth_storage_lock: Arc::new(Mutex::new(())),
        shutdown_cleaned: AtomicBool::new(false),
        deep_audit_child: Arc::new(Mutex::new(None)),
        deep_audit_stdin: Arc::new(Mutex::new(None)),
        deep_audit_stdout: Arc::new(Mutex::new(None)),
        deep_audit_exec_lock: Arc::new(tauri::async_runtime::Mutex::new(())),
        deep_audit_cancelled: Arc::new(AtomicBool::new(false)),
        deep_audit_queue_lock: Arc::new(Mutex::new(())),
    };
    let ig_watcher_state = IgWatcherState::load(get_mast_data_dir());

    tauri::Builder::default()
        .manage(app_state)
        .manage(ig_watcher_state)
        .plugin(tauri_plugin_log::Builder::default().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            get_desktop_info,
            get_worker_status,
            start_worker,
            stop_worker,
            update_worker_token,
            set_active_plan,
            get_desktop_auth_item,
            set_desktop_auth_item,
            remove_desktop_auth_item,
            return_to_desktop_app,
            open_external_popup,
            get_ig_watcher_status,
            open_ig_watcher,
            ensure_ig_watcher_background,
            refresh_ig_watcher,
            disconnect_ig_watcher,
            report_ig_watcher_state,
            check_ig_profile_desktop,
            find_owners_desktop,
            report_ig_profile_check,
            run_deep_audit_desktop,
            cancel_deep_audit_desktop,
            get_deep_audit_queue_state,
            set_deep_audit_queue_state
        ])
        .on_page_load(|webview, payload| {
            let url = payload.url();
            if cfg!(debug_assertions) {
                println!("[MAST PAGE LOAD] event={:?} url={}", payload.event(), url);
            }

            if let Some(host) = url.host_str() {
                let host_lower = host.to_lowercase();
                if is_desktop_local_host(&host_lower) {
                    let origin = match url.port() {
                        Some(port) => format!("{}://{}:{}", url.scheme(), host_lower, port),
                        None => format!("{}://{}", url.scheme(), host_lower),
                    };
                    let state = webview.state::<AppState>();
                    if let Ok(mut guard) = state.desktop_origin.lock() {
                        *guard = Some(origin);
                    };
                } else if payload.event() == tauri::webview::PageLoadEvent::Finished
                    && is_remote_oauth_redirect_host(&host_lower)
                {
                    let _ = webview.eval(REMOTE_OAUTH_BRIDGE_JS);
                }
            }
        })
        .on_window_event(|window, event| {
            if window.label() == IG_WATCHER_LABEL {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    let ig_state = window.state::<IgWatcherState>();
                    let force = ig_state.inner.lock().map(|g| g.force_close).unwrap_or(false);
                    if !force {
                        api.prevent_close();
                        let _ = window.hide();
                    }
                }
                return;
            }

            if window.label() == "main" {
                match event {
                    tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed => {
                        let state = window.state::<AppState>();
                        cleanup_worker_state(&state);
                        let ig_state = window.state::<IgWatcherState>();
                        if let Ok(mut guard) = ig_state.inner.lock() {
                            guard.force_close = true;
                        }
                        if let Some(ig_win) = window.app_handle().get_webview_window(IG_WATCHER_LABEL) {
                            let _ = ig_win.destroy();
                        }
                    }
                    _ => {}
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let state = app_handle.state::<AppState>();
                cleanup_worker_state(&state);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_api_url_valid_railway() {
        let res = validate_api_url("https://mast-production-4e64.up.railway.app/");
        assert_eq!(res.unwrap(), "https://mast-production-4e64.up.railway.app");
    }

    #[test]
    fn test_validate_api_url_valid_mast_domain() {
        let res = validate_api_url("https://app.mast-flow.com");
        assert_eq!(res.unwrap(), "https://app.mast-flow.com");
    }

    #[test]
    fn test_validate_api_url_rejects_unauthorized_host() {
        let res = validate_api_url("https://evil.example.com");
        assert!(res.is_err());
        assert!(res.unwrap_err().contains("Unauthorized API host"));
    }

    #[test]
    fn test_validate_api_url_rejects_insecure_remote_http() {
        let res = validate_api_url("http://mast-production-4e64.up.railway.app");
        assert!(res.unwrap_err().contains("Remote API connections must use HTTPS"));
    }

    #[test]
    fn test_acl_permission_resolution() {
        let acl_json = include_str!("../gen/schemas/acl-manifests.json");
        let cap_json = include_str!("../gen/schemas/capabilities.json");
        let acl: std::collections::BTreeMap<String, tauri::utils::acl::manifest::Manifest> =
            serde_json::from_str(acl_json).unwrap();
        let cap: std::collections::BTreeMap<String, tauri::utils::acl::capability::Capability> =
            serde_json::from_str(cap_json).unwrap();
        let target = tauri::utils::platform::Target::Windows;
        let resolved =
            tauri::utils::acl::resolved::Resolved::resolve(&acl, cap, target).unwrap();
        assert!(resolved.has_app_acl);

        let required_commands = [
            "get_desktop_info",
            "get_worker_status",
            "start_worker",
            "stop_worker",
            "update_worker_token",
            "get_desktop_auth_item",
            "set_desktop_auth_item",
            "remove_desktop_auth_item",
            "return_to_desktop_app",
            "open_external_popup",
            "get_ig_watcher_status",
            "open_ig_watcher",
            "ensure_ig_watcher_background",
            "refresh_ig_watcher",
            "disconnect_ig_watcher",
            "check_ig_profile_desktop",
            "find_owners_desktop",
            "run_deep_audit_desktop",
            "cancel_deep_audit_desktop",
            "get_deep_audit_queue_state",
            "set_deep_audit_queue_state",
        ];

        for cmd in required_commands {
            assert!(
                resolved.allowed_commands.contains_key(cmd),
                "allowed_commands does not contain {}! Found: {:?}",
                cmd,
                resolved.allowed_commands.keys().collect::<Vec<_>>()
            );
            let cmds = resolved.allowed_commands.get(cmd).unwrap();
            assert!(!cmds.is_empty(), "Resolved command list is empty for {}", cmd);
        }

        let authority = tauri::ipc::RuntimeAuthority::new(acl, resolved);
        let allowed_origins = [
            tauri::ipc::Origin::Local,
            tauri::ipc::Origin::Remote {
                url: "https://mast-flow.vercel.app/dashboard/leads".parse().unwrap(),
            },
            tauri::ipc::Origin::Remote {
                url: "https://app.mast-flow.com/dashboard/leads".parse().unwrap(),
            },
            tauri::ipc::Origin::Remote {
                url: "http://localhost:5173/dashboard/leads".parse().unwrap(),
            },
        ];

        for origin in &allowed_origins {
            for cmd in required_commands {
                let access = authority.resolve_access(cmd, "main", "main", origin);
                assert!(
                    access.is_some(),
                    "resolve_access returned None for command: {} on origin: {}",
                    cmd,
                    origin
                );
            }
        }

        let unauthorized_origin = tauri::ipc::Origin::Remote {
            url: "https://evil.example.com/dashboard/leads".parse().unwrap(),
        };
        for cmd in required_commands {
            let access = authority.resolve_access(cmd, "main", "main", &unauthorized_origin);
            assert!(
                access.is_none(),
                "resolve_access should have returned None for command: {} on unauthorized origin: {}",
                cmd,
                unauthorized_origin
            );
        }

        let ig_origin = tauri::ipc::Origin::Remote {
            url: "https://www.instagram.com/direct/inbox/".parse().unwrap(),
        };
        assert!(
            authority
                .resolve_access("report_ig_watcher_state", IG_WATCHER_LABEL, IG_WATCHER_LABEL, &ig_origin)
                .is_some(),
            "ig-watcher must be able to invoke report_ig_watcher_state"
        );
        assert!(
            authority
                .resolve_access("report_ig_profile_check", IG_WATCHER_LABEL, IG_WATCHER_LABEL, &ig_origin)
                .is_some(),
            "ig-watcher must be able to invoke report_ig_profile_check"
        );
        assert!(
            authority
                .resolve_access("report_ig_profile_check", IG_PROFILE_CHECKER_LABEL, IG_PROFILE_CHECKER_LABEL, &ig_origin)
                .is_some(),
            "ig-profile-checker must be able to invoke report_ig_profile_check"
        );
        assert!(
            authority
                .resolve_access("start_worker", IG_WATCHER_LABEL, IG_WATCHER_LABEL, &ig_origin)
                .is_none(),
            "ig-watcher must NOT have access to main-app commands"
        );
        assert!(
            authority
                .resolve_access("report_ig_watcher_state", "main", "main", &unauthorized_origin)
                .is_none()
        );
    }

    #[test]
    fn test_sanitize_log_line_redacts_tokens() {
        let raw = "Sending request with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abc and standalone eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.token.data here";
        let sanitized = sanitize_log_line(raw);
        assert!(!sanitized.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(sanitized.contains("[REDACTED_AUTH_TOKEN]"));
        assert!(sanitized.contains("[REDACTED_JWT]"));
    }

    #[test]
    fn test_desktop_auth_storage_roundtrip() {
        let lock = Mutex::new(());
        let unique = format!(
            "mast-auth-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let dir = std::env::temp_dir().join(unique);
        let path = dir.join("auth-storage.json");

        assert_eq!(get_auth_storage_item_at(&lock, &path, "sb-test-auth-token").unwrap(), None);
        set_auth_storage_item_at(&lock, &path, "sb-test-auth-token", "{\"access_token\":\"a\"}").unwrap();
        assert_eq!(
            get_auth_storage_item_at(&lock, &path, "sb-test-auth-token").unwrap(),
            Some("{\"access_token\":\"a\"}".to_string())
        );

        remove_auth_storage_item_at(&lock, &path, "sb-test-auth-token").unwrap();
        assert_eq!(get_auth_storage_item_at(&lock, &path, "sb-test-auth-token").unwrap(), None);
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_desktop_return_url_and_host_helpers() {
        assert!(is_desktop_local_host("tauri.localhost"));
        assert!(is_desktop_local_host("localhost"));
        assert!(is_remote_oauth_redirect_host("mast-flow.vercel.app"));
        assert!(is_remote_oauth_redirect_host("app.mast-flow.com"));
        assert!(!is_remote_oauth_redirect_host("evil.example.com"));

        let ok_url = build_desktop_return_url("http://tauri.localhost", Some("/dashboard")).unwrap();
        assert_eq!(ok_url.as_str(), "http://tauri.localhost/dashboard");
        assert!(build_desktop_return_url("http://tauri.localhost", Some("//evil.com")).is_err());
    }

    #[test]
    fn test_validate_external_popup_url() {
        assert!(validate_external_popup_url("https://www.instagram.com/m/cafe").is_ok());
        assert!(validate_external_popup_url("https://mail.google.com/mail/?view=cm&fs=1&to=a@b.com").is_ok());
        assert!(validate_external_popup_url("http://example.com").is_ok());
        assert!(validate_external_popup_url("javascript:alert(1)").is_err());
        assert!(validate_external_popup_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_external_popup_url("data:text/html,<h1>hi</h1>").is_err());
        assert!(validate_external_popup_url("   ").is_err());
    }
}
