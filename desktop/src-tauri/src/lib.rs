mod desktop_auth;

use desktop_auth::{
    BackendInfo, DesktopApiResponse, DesktopOperation, ScopedTicketResponse, SidecarManager,
};
use std::sync::Arc;
use tauri::{Manager, RunEvent, State, WebviewWindow};

fn ensure_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("Unauthorized desktop IPC caller window.".to_string());
    }
    Ok(())
}

#[tauri::command]
async fn start_desktop_backend(
    window: WebviewWindow,
    manager: State<'_, Arc<SidecarManager>>,
) -> Result<BackendInfo, String> {
    ensure_main_window(&window)?;
    let app_handle = window.app_handle().clone();
    let mgr = Arc::clone(manager.inner());
    tauri::async_runtime::spawn_blocking(move || mgr.start_default(&app_handle))
        .await
        .map_err(|err| format!("Desktop backend startup task failed: {err}"))?
}

#[tauri::command]
fn get_desktop_backend_info(
    window: WebviewWindow,
    manager: State<'_, Arc<SidecarManager>>,
) -> Result<BackendInfo, String> {
    ensure_main_window(&window)?;
    Ok(manager.info())
}

#[tauri::command]
fn get_desktop_backend_logs(
    window: WebviewWindow,
    manager: State<'_, Arc<SidecarManager>>,
) -> Result<String, String> {
    ensure_main_window(&window)?;
    Ok(manager.sanitized_logs())
}

#[tauri::command]
async fn desktop_backend_request(
    window: WebviewWindow,
    manager: State<'_, Arc<SidecarManager>>,
    operation: DesktopOperation,
) -> Result<DesktopApiResponse, String> {
    ensure_main_window(&window)?;
    let mgr = Arc::clone(manager.inner());
    tauri::async_runtime::spawn_blocking(move || mgr.execute_operation(operation))
        .await
        .map_err(|err| format!("Desktop backend request task failed: {err}"))?
}

#[tauri::command]
async fn mint_desktop_run_ticket(
    window: WebviewWindow,
    manager: State<'_, Arc<SidecarManager>>,
) -> Result<ScopedTicketResponse, String> {
    ensure_main_window(&window)?;
    let mgr = Arc::clone(manager.inner());
    tauri::async_runtime::spawn_blocking(move || mgr.mint_run_ticket())
        .await
        .map_err(|err| format!("Desktop run ticket task failed: {err}"))?
}

#[tauri::command]
async fn mint_desktop_ws_ticket(
    window: WebviewWindow,
    manager: State<'_, Arc<SidecarManager>>,
    execution_id: String,
) -> Result<ScopedTicketResponse, String> {
    ensure_main_window(&window)?;
    let mgr = Arc::clone(manager.inner());
    tauri::async_runtime::spawn_blocking(move || mgr.mint_ws_ticket(&execution_id))
        .await
        .map_err(|err| format!("Desktop WebSocket ticket task failed: {err}"))?
}

#[tauri::command]
async fn shutdown_desktop_backend(
    window: WebviewWindow,
    manager: State<'_, Arc<SidecarManager>>,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let mgr = Arc::clone(manager.inner());
    tauri::async_runtime::spawn_blocking(move || mgr.shutdown())
        .await
        .map_err(|err| format!("Desktop backend shutdown task failed: {err}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let sidecar_manager = Arc::new(SidecarManager::new());

    let app = tauri::Builder::default()
        .manage(Arc::clone(&sidecar_manager))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            start_desktop_backend,
            get_desktop_backend_info,
            get_desktop_backend_logs,
            desktop_backend_request,
            mint_desktop_run_ticket,
            mint_desktop_ws_ticket,
            shutdown_desktop_backend,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(move |_app_handle, event| {
        if let RunEvent::Exit = event {
            sidecar_manager.shutdown();
        }
    });
}
