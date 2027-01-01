//! Rust-owned desktop token lifecycle, sidecar supervision, and scoped IPC transport.
//!
//! Trust boundary:
//! - The master per-launch desktop token (256-bit OS CSPRNG hex) is generated and held
//!   exclusively inside `SidecarManager` in Rust and provisioned once to the local Python
//!   sidecar over a private stdin pipe (`--token-stdin`).
//! - The master token is never printed to stdout/stderr, never placed in CLI arguments,
//!   environment variables, URLs, or persistent storage, and never returned to WebView JS.
//! - Regular authenticated JSON operations run through the allow-listed `DesktopOperation`
//!   enum over loopback-only `127.0.0.1` TCP sockets directly from Rust.
//! - Streaming SSE (`POST /api/run`) and WebSocket (`WS /api/executions/ws/{id}`) use
//!   single-use, short-lived, scope-bound tickets minted by Rust via `/api/desktop/tickets`.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::fmt;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tauri::{path::BaseDirectory, AppHandle, Manager};

const MAX_LOG_LINES: usize = 200;
const MAX_HTTP_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const PREFLIGHT_HTTP_TIMEOUT: Duration = Duration::from_secs(30);
/// Saving a key also checks it with the provider: up to two requests of 15 seconds each.
const KEYS_SAVE_HTTP_TIMEOUT: Duration = Duration::from_secs(45);
/// Windows Credential Manager stores at most 2,560 bytes per entry, as UTF-16.
const MAX_KEY_BYTES: usize = 1280;
const SHUTDOWN_HTTP_TIMEOUT: Duration = Duration::from_secs(2);
const PORT_WAIT_TIMEOUT: Duration = Duration::from_secs(10);
const HEALTH_WAIT_TIMEOUT: Duration = Duration::from_secs(30);
const DESKTOP_IDENTITY_DOMAIN: &str = "assembly-desktop-identity-v1";

/// Wrapper around the master desktop token that redacts `Debug` output and clears bytes on drop.
#[derive(Clone)]
pub struct SecretToken(Vec<u8>);

impl SecretToken {
    pub fn new(raw: String) -> Self {
        Self(raw.into_bytes())
    }

    pub fn as_str(&self) -> &str {
        std::str::from_utf8(&self.0).unwrap_or("")
    }
}

impl fmt::Debug for SecretToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretToken(***)")
    }
}

impl Drop for SecretToken {
    fn drop(&mut self) {
        self.0.fill(0);
        self.0.clear();
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct BackendInfo {
    pub running: bool,
    pub port: Option<u16>,
    pub api_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ScopedTicketResponse {
    pub ticket: String,
    pub expires_in: u64,
    pub scope: String,
    pub api_url: String,
}

#[derive(Debug, Deserialize)]
struct BackendScopedTicketResponse {
    ticket: String,
    expires_in: u64,
    scope: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DesktopApiResponse {
    pub status: u16,
    pub status_text: String,
    pub body: String,
}

/// Strictly allow-listed desktop backend operations executed by Rust with the master token.
/// No `Debug`: some of them carry a provider key.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum DesktopOperation {
    Catalog,
    ProvidersStatus,
    ProvidersFreshness,
    Preflight { body: serde_json::Value },
    KeysList,
    KeysSave { provider: String, key: String },
    KeysDelete { provider: String },
    KeysClear,
    KeysTest { body: serde_json::Value },
    ExecutionCancel { execution_id: String },
    RunCancel { run_id: String },
}

#[derive(Debug, Clone)]
pub struct LoopbackHttpResponse {
    pub status: u16,
    pub status_text: String,
    pub body: String,
    pub identity_proof: Option<String>,
}

#[cfg(windows)]
mod win_job {
    use std::ffi::c_void;
    use std::fmt;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;

    pub type Handle = *mut c_void;

    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION: i32 = 1;
    const JOB_OBJECT_BASIC_PROCESS_ID_LIST: i32 = 3;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const PROCESS_TERMINATE: u32 = 0x0001;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const TH32CS_SNAPTHREAD: u32 = 0x0000_0004;
    const THREAD_SUSPEND_RESUME: u32 = 0x0002;
    const INVALID_HANDLE_VALUE: Handle = (-1isize) as Handle;

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicAccountingInformation {
        total_user_time: i64,
        total_kernel_time: i64,
        this_period_total_user_time: i64,
        this_period_total_kernel_time: i64,
        total_page_fault_count: u32,
        total_processes: u32,
        active_processes: u32,
        total_terminated_processes: u32,
    }

    #[repr(C)]
    struct JobObjectBasicProcessIdList {
        number_of_assigned_processes: u32,
        number_of_process_ids_in_list: u32,
        process_id_list: [usize; 64],
    }

    impl Default for JobObjectBasicProcessIdList {
        fn default() -> Self {
            Self {
                number_of_assigned_processes: 0,
                number_of_process_ids_in_list: 0,
                process_id_list: [0; 64],
            }
        }
    }

    #[repr(C)]
    #[derive(Default)]
    struct ThreadEntry32 {
        dw_size: u32,
        cnt_usage: u32,
        th32_thread_id: u32,
        th32_owner_process_id: u32,
        tp_base_pri: i32,
        tp_delta_pri: i32,
        dw_flags: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> Handle;
        fn SetInformationJobObject(
            h_job: Handle,
            job_object_information_class: i32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn QueryInformationJobObject(
            h_job: Handle,
            job_object_information_class: i32,
            lp_job_object_information: *mut c_void,
            cb_job_object_information_length: u32,
            lp_return_length: *mut u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> i32;
        fn IsProcessInJob(h_process: Handle, h_job: Handle, pf_result: *mut i32) -> i32;
        fn TerminateJobObject(h_job: Handle, u_exit_code: u32) -> i32;
        fn OpenProcess(dw_desired_access: u32, b_inherit_handle: i32, dw_process_id: u32) -> Handle;
        fn TerminateProcess(h_process: Handle, u_exit_code: u32) -> i32;
        fn WaitForSingleObject(h_handle: Handle, dw_milliseconds: u32) -> u32;
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> Handle;
        fn Thread32First(h_snapshot: Handle, lpte: *mut ThreadEntry32) -> i32;
        fn Thread32Next(h_snapshot: Handle, lpte: *mut ThreadEntry32) -> i32;
        fn OpenThread(dw_desired_access: u32, b_inherit_handle: i32, dw_thread_id: u32) -> Handle;
        fn ResumeThread(h_thread: Handle) -> u32;
        fn CloseHandle(h_object: Handle) -> i32;
    }

    pub struct JobHandle(Handle);

    unsafe impl Send for JobHandle {}
    unsafe impl Sync for JobHandle {}

    impl fmt::Debug for JobHandle {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("JobHandle(..)")
        }
    }

    impl Drop for JobHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CloseHandle(self.0);
                }
                self.0 = std::ptr::null_mut();
            }
        }
    }

    pub fn create_and_assign(child: &Child) -> Result<JobHandle, String> {
        unsafe {
            let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if job.is_null() {
                return Err("Failed to create Windows Job Object for desktop sidecar.".to_string());
            }
            let mut info = JobObjectExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                (&info as *const JobObjectExtendedLimitInformation).cast(),
                std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
            );
            if ok == 0 {
                CloseHandle(job);
                return Err(
                    "Failed to configure Windows Job Object limits for desktop sidecar."
                        .to_string(),
                );
            }
            let assigned = AssignProcessToJobObject(job, child.as_raw_handle() as Handle);
            if assigned == 0 {
                CloseHandle(job);
                return Err(
                    "Failed to assign desktop sidecar process to Windows Job Object.".to_string(),
                );
            }
            Ok(JobHandle(job))
        }
    }

    pub fn resume_process_threads(pid: u32) -> Result<(), String> {
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            if snapshot.is_null() || snapshot == INVALID_HANDLE_VALUE {
                return Err(
                    "Failed to snapshot threads to resume suspended desktop sidecar.".to_string(),
                );
            }
            let mut entry = ThreadEntry32 {
                dw_size: std::mem::size_of::<ThreadEntry32>() as u32,
                ..Default::default()
            };
            let mut resumed = 0u32;
            let mut has_entry = Thread32First(snapshot, &mut entry) != 0;
            while has_entry {
                if entry.th32_owner_process_id == pid {
                    let h_thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32_thread_id);
                    if h_thread.is_null() {
                        CloseHandle(snapshot);
                        return Err(
                            "Failed to open suspended desktop sidecar primary thread.".to_string()
                        );
                    }
                    let prev_count = ResumeThread(h_thread);
                    CloseHandle(h_thread);
                    if prev_count == u32::MAX {
                        CloseHandle(snapshot);
                        return Err("Failed to resume suspended desktop sidecar thread.".to_string());
                    }
                    resumed += 1;
                }
                entry.dw_size = std::mem::size_of::<ThreadEntry32>() as u32;
                has_entry = Thread32Next(snapshot, &mut entry) != 0;
            }
            CloseHandle(snapshot);
            if resumed == 0 {
                return Err(
                    "No suspended thread found for desktop sidecar process after job assignment."
                        .to_string(),
                );
            }
            Ok(())
        }
    }

    pub fn terminate_descendants(job: &JobHandle, parent_pid: u32) {
        if job.0.is_null() {
            return;
        }
        let mut list = JobObjectBasicProcessIdList::default();
        let mut returned: u32 = 0;
        let ok = unsafe {
            QueryInformationJobObject(
                job.0,
                JOB_OBJECT_BASIC_PROCESS_ID_LIST,
                (&mut list as *mut JobObjectBasicProcessIdList).cast(),
                std::mem::size_of::<JobObjectBasicProcessIdList>() as u32,
                &mut returned,
            )
        };
        if ok == 0 {
            return;
        }
        let count = (list.number_of_process_ids_in_list as usize).min(list.process_id_list.len());
        for &pid_raw in &list.process_id_list[..count] {
            let pid = pid_raw as u32;
            if pid == 0 || pid == parent_pid {
                continue;
            }
            unsafe {
                let proc_handle = OpenProcess(
                    PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE,
                    0,
                    pid,
                );
                if !proc_handle.is_null() {
                    let mut in_job: i32 = 0;
                    if IsProcessInJob(proc_handle, job.0, &mut in_job) != 0 && in_job != 0 {
                        TerminateProcess(proc_handle, 1);
                        WaitForSingleObject(proc_handle, 500);
                    }
                    CloseHandle(proc_handle);
                }
            }
        }
    }

    pub fn terminate_all(job: &JobHandle) {
        if !job.0.is_null() {
            unsafe {
                TerminateJobObject(job.0, 1);
            }
        }
    }

    pub fn active_process_count(job: &JobHandle) -> u32 {
        if job.0.is_null() {
            return 0;
        }
        let mut info = JobObjectBasicAccountingInformation::default();
        let mut returned: u32 = 0;
        let ok = unsafe {
            QueryInformationJobObject(
                job.0,
                JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
                (&mut info as *mut JobObjectBasicAccountingInformation).cast(),
                std::mem::size_of::<JobObjectBasicAccountingInformation>() as u32,
                &mut returned,
            )
        };
        if ok == 0 {
            0
        } else {
            info.active_processes
        }
    }
}

#[cfg(target_os = "linux")]
fn linux_has_live_pgrp_descendant(pgid: libc::pid_t, leader_pid: libc::pid_t) -> Option<bool> {
    let entries = std::fs::read_dir("/proc").ok()?;
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|name| name.parse::<libc::pid_t>().ok())
        else {
            continue;
        };
        if pid == leader_pid {
            continue;
        }
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
            continue;
        };
        let Some(rparen) = stat.rfind(')') else {
            continue;
        };
        let mut fields = stat[rparen + 1..].split_whitespace();
        let Some(state) = fields.next() else {
            continue;
        };
        let Some(_ppid) = fields.next() else {
            continue;
        };
        let Some(pgrp) = fields.next().and_then(|val| val.parse::<libc::pid_t>().ok()) else {
            continue;
        };
        if pgrp == pgid && !matches!(state, "Z" | "X" | "x") {
            return Some(true);
        }
    }
    Some(false)
}

#[cfg(any(all(unix, not(target_os = "linux")), all(unix, test)))]
fn parse_ps_live_pgrp_descendant(
    output: &str,
    pgid: libc::pid_t,
    leader_pid: libc::pid_t,
) -> bool {
    for line in output.lines() {
        let mut fields = line.split_whitespace();
        let Some(pid) = fields.next().and_then(|val| val.parse::<libc::pid_t>().ok()) else {
            continue;
        };
        if pid == leader_pid {
            continue;
        }
        let Some(proc_pgid) = fields.next().and_then(|val| val.parse::<libc::pid_t>().ok()) else {
            continue;
        };
        let Some(stat) = fields.next() else {
            continue;
        };
        if proc_pgid == pgid && !stat.starts_with(['Z', 'X', 'x']) {
            return true;
        }
    }
    false
}

#[cfg(all(unix, not(target_os = "linux")))]
fn unix_ps_has_live_pgrp_descendant(pgid: libc::pid_t, leader_pid: libc::pid_t) -> Option<bool> {
    let output = Command::new("ps")
        .args(["-Ao", "pid=,pgid=,stat="])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Some(parse_ps_live_pgrp_descendant(&stdout, pgid, leader_pid))
}

#[derive(Debug)]
struct SupervisedChild {
    child: Child,
    #[cfg(unix)]
    leader_pid: libc::pid_t,
    #[cfg(unix)]
    pgid: libc::pid_t,
    #[cfg(unix)]
    leader_reaped: bool,
    #[cfg(windows)]
    job: win_job::JobHandle,
}

impl SupervisedChild {
    fn from_spawned(#[cfg_attr(not(windows), allow(unused_mut))] mut child: Child) -> Result<Self, String> {
        #[cfg(unix)]
        {
            let leader_pid = child.id() as libc::pid_t;
            Ok(Self {
                child,
                leader_pid,
                pgid: leader_pid,
                leader_reaped: false,
            })
        }
        #[cfg(windows)]
        {
            // The process was spawned with CREATE_SUSPENDED so no bootloader worker can start
            // before the bootloader is assigned to the Job Object.
            let job = match win_job::create_and_assign(&child) {
                Ok(job) => job,
                Err(err) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(err);
                }
            };
            if let Err(err) = win_job::resume_process_threads(child.id()) {
                win_job::terminate_all(&job);
                let _ = child.kill();
                let _ = child.wait();
                return Err(err);
            }
            Ok(Self { child, job })
        }
        #[cfg(not(any(unix, windows)))]
        {
            Ok(Self { child })
        }
    }

    #[cfg(unix)]
    fn leader_exited(&mut self) -> bool {
        if self.leader_reaped || self.leader_pid <= 0 {
            return true;
        }
        // Poll child state with WNOWAIT so the leader stays unreaped as a zombie,
        // pinning PID/PGID lifetime in the kernel until group cleanup finishes.
        loop {
            let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
            let rc = unsafe {
                libc::waitid(
                    libc::P_PID,
                    self.leader_pid as libc::id_t,
                    &mut info,
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            };
            if rc == 0 {
                return unsafe { info.si_pid() == self.leader_pid };
            }
            let err = std::io::Error::last_os_error().raw_os_error();
            if err == Some(libc::EINTR) {
                continue;
            }
            if err == Some(libc::ECHILD) {
                self.leader_reaped = true;
                return true;
            }
            return matches!(self.child.try_wait(), Ok(Some(_)));
        }
    }

    #[cfg(unix)]
    fn reap_leader(&mut self) {
        // Clear pgid before releasing the leader PID so the stored PGID can never be reused
        // after the kernel frees leader_pid.
        self.pgid = 0;
        if !self.leader_reaped {
            let _ = self.child.wait();
            self.leader_reaped = true;
        }
    }

    #[cfg(unix)]
    fn has_live_group_members(&mut self) -> bool {
        if !self.leader_exited() {
            return true;
        }
        if self.pgid <= 0 {
            return false;
        }
        #[cfg(target_os = "linux")]
        {
            if let Some(alive) = linux_has_live_pgrp_descendant(self.pgid, self.leader_pid) {
                return alive;
            }
        }
        #[cfg(all(unix, not(target_os = "linux")))]
        {
            if let Some(alive) = unix_ps_has_live_pgrp_descendant(self.pgid, self.leader_pid) {
                return alive;
            }
        }
        let rc = unsafe { libc::kill(-self.pgid, 0) };
        if rc == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }

    fn has_live_members(&mut self) -> bool {
        #[cfg(unix)]
        {
            self.has_live_group_members()
        }
        #[cfg(windows)]
        {
            matches!(self.child.try_wait(), Ok(None)) || win_job::active_process_count(&self.job) > 0
        }
        #[cfg(not(any(unix, windows)))]
        {
            matches!(self.child.try_wait(), Ok(None))
        }
    }

    fn terminate_and_reap(mut self) -> Result<(), String> {
        #[cfg(unix)]
        {
            if self.pgid > 0 {
                if !self.has_live_group_members() {
                    self.reap_leader();
                    return Ok(());
                }
                // Signal the process group first so a parent/bootloader can clean up its child & temp dir.
                unsafe {
                    libc::kill(-self.pgid, libc::SIGTERM);
                }
                let grace_deadline = Instant::now() + Duration::from_millis(1500);
                while Instant::now() < grace_deadline {
                    if !self.has_live_group_members() {
                        self.reap_leader();
                        return Ok(());
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }

                // Escalate while the leader PID is still pinned (unreaped) so PGID cannot be reused.
                if self.pgid > 0 && self.has_live_group_members() {
                    let target_pgid = self.pgid;
                    unsafe {
                        libc::kill(-target_pgid, libc::SIGKILL);
                    }
                    let kill_deadline = Instant::now() + Duration::from_secs(2);
                    #[cfg(target_os = "linux")]
                    {
                        while Instant::now() < kill_deadline {
                            if !self.has_live_group_members() {
                                self.reap_leader();
                                return Ok(());
                            }
                            std::thread::sleep(Duration::from_millis(25));
                        }
                        self.pgid = 0;
                        return Err(format!(
                            "Desktop backend process group {target_pgid} did not exit after forced termination."
                        ));
                    }
                    #[cfg(not(target_os = "linux"))]
                    {
                        while Instant::now() < kill_deadline {
                            if self.leader_exited()
                                && matches!(
                                    unix_ps_has_live_pgrp_descendant(target_pgid, self.leader_pid),
                                    Some(false)
                                )
                            {
                                self.reap_leader();
                                return Ok(());
                            }
                            if !self.leader_exited() {
                                std::thread::sleep(Duration::from_millis(25));
                                continue;
                            }
                            if unix_ps_has_live_pgrp_descendant(target_pgid, self.leader_pid)
                                .is_none()
                            {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(25));
                        }
                        if self.leader_exited() {
                            if matches!(
                                unix_ps_has_live_pgrp_descendant(target_pgid, self.leader_pid),
                                Some(true)
                            ) {
                                self.pgid = 0;
                                return Err(format!(
                                    "Desktop backend process group {target_pgid} did not exit after forced termination."
                                ));
                            }
                            self.reap_leader();
                        } else {
                            self.pgid = 0;
                            return Err(format!(
                                "Desktop backend process group {target_pgid} did not exit after forced termination."
                            ));
                        }
                        while Instant::now() < kill_deadline {
                            let alive = unsafe { libc::kill(-target_pgid, 0) } == 0
                                || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
                            if !alive {
                                return Ok(());
                            }
                            std::thread::sleep(Duration::from_millis(25));
                        }
                        return Err(format!(
                            "Desktop backend process group {target_pgid} still existed after forced termination."
                        ));
                    }
                }
            }
            self.reap_leader();
            Ok(())
        }
        #[cfg(windows)]
        {
            let parent_pid = self.child.id();
            // Terminate child Python process(es) first so PyInstaller bootloader can run _MEI cleanup.
            win_job::terminate_descendants(&self.job, parent_pid);
            let grace_deadline = Instant::now() + Duration::from_millis(1500);
            while Instant::now() < grace_deadline {
                if matches!(self.child.try_wait(), Ok(Some(_))) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            win_job::terminate_all(&self.job);
            if matches!(self.child.try_wait(), Ok(None)) {
                let _ = self.child.kill();
            }
            let _ = self.child.wait();
            let job_deadline = Instant::now() + Duration::from_secs(2);
            while win_job::active_process_count(&self.job) > 0 && Instant::now() < job_deadline {
                std::thread::sleep(Duration::from_millis(25));
            }
            if win_job::active_process_count(&self.job) > 0 {
                return Err(
                    "Desktop backend Windows Job Object still has active processes after forced termination."
                        .to_string(),
                );
            }
            Ok(())
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = self.child.kill();
            let _ = self.child.wait();
            Ok(())
        }
    }
}

#[derive(Debug)]
enum Lifecycle {
    Stopped,
    Starting {
        launch_id: u64,
        port: Option<u16>,
        token: Option<SecretToken>,
        child: Option<SupervisedChild>,
        cancel_requested: bool,
    },
    Running {
        launch_id: u64,
        port: u16,
        token: SecretToken,
        child: Option<SupervisedChild>,
    },
    ShuttingDown,
    CleanupFailed {
        reason: String,
    },
}

#[derive(Debug)]
struct SidecarState {
    next_launch_id: u64,
    lifecycle: Lifecycle,
    logs: VecDeque<String>,
}

impl Default for SidecarState {
    fn default() -> Self {
        Self {
            next_launch_id: 0,
            lifecycle: Lifecycle::Stopped,
            logs: VecDeque::with_capacity(MAX_LOG_LINES),
        }
    }
}

impl SidecarState {
    fn active_token_str(&self) -> Option<&str> {
        match &self.lifecycle {
            Lifecycle::Starting { token, .. } => token.as_ref().map(SecretToken::as_str),
            Lifecycle::Running { token, .. } => Some(token.as_str()),
            Lifecycle::Stopped | Lifecycle::ShuttingDown | Lifecycle::CleanupFailed { .. } => None,
        }
    }

    fn push_log_locked(&mut self, line: &str) {
        let sanitized = sanitize_log_line(line, self.active_token_str());
        if self.logs.len() >= MAX_LOG_LINES {
            self.logs.pop_front();
        }
        self.logs.push_back(sanitized);
    }

    fn transition_after_cleanup_locked(&mut self, result: Result<(), String>) {
        match result {
            Ok(()) => {
                self.lifecycle = Lifecycle::Stopped;
            }
            Err(reason) => {
                self.push_log_locked(&reason);
                self.lifecycle = Lifecycle::CleanupFailed { reason };
            }
        }
    }

    fn running_info_locked(&self) -> Option<BackendInfo> {
        match &self.lifecycle {
            Lifecycle::Running { port, .. } => Some(BackendInfo {
                running: true,
                port: Some(*port),
                api_url: Some(format!("http://127.0.0.1:{port}")),
            }),
            _ => None,
        }
    }
}

pub struct SidecarManager {
    state: Mutex<SidecarState>,
    state_changed: Condvar,
}

impl Default for SidecarManager {
    fn default() -> Self {
        Self::new()
    }
}

fn premature_exit_message(child_ref: &mut SupervisedChild, phase: &str) -> String {
    #[cfg(unix)]
    {
        if child_ref.leader_exited() {
            return format!("Backend exited prematurely {phase}.");
        }
    }
    #[cfg(not(unix))]
    if let Ok(Some(exit_status)) = child_ref.child.try_wait() {
        return format!("Backend exited prematurely {phase} ({exit_status}).");
    }
    format!("Backend exited prematurely {phase}.")
}

impl SidecarManager {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(SidecarState::default()),
            state_changed: Condvar::new(),
        }
    }

    /// Inspect `Running` state and verify endpoint readiness if the bootloader leader has
    /// already exited, invalidating dead/zombie endpoints while keeping group cleanup intact.
    fn resolve_running_endpoint(&self) -> Option<(u16, SecretToken)> {
        enum Probe {
            Ready(u16, SecretToken),
            CheckHealth {
                launch_id: u64,
                port: u16,
                token: SecretToken,
            },
            NotRunning,
        }

        let probe = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            match &mut guard.lifecycle {
                Lifecycle::Running {
                    launch_id,
                    port,
                    token,
                    child,
                } => {
                    let leader_done = match child.as_mut() {
                        #[cfg(unix)]
                        Some(child_ref) => child_ref.leader_exited(),
                        #[cfg(not(unix))]
                        Some(child_ref) => !matches!(child_ref.child.try_wait(), Ok(None)),
                        None => false,
                    };
                    if leader_done {
                        Probe::CheckHealth {
                            launch_id: *launch_id,
                            port: *port,
                            token: token.clone(),
                        }
                    } else {
                        Probe::Ready(*port, token.clone())
                    }
                }
                _ => Probe::NotRunning,
            }
        };

        let (launch_id, port, token) = match probe {
            Probe::Ready(port, token) => return Some((port, token)),
            Probe::NotRunning => return None,
            Probe::CheckHealth {
                launch_id,
                port,
                token,
            } => (launch_id, port, token),
        };

        if verify_endpoint_health(port, token.as_str(), Duration::from_millis(500)) {
            return Some((port, token));
        }

        let cleanup_child = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            match &guard.lifecycle {
                Lifecycle::Running { launch_id: id, .. } if *id == launch_id => {
                    let prev = std::mem::replace(&mut guard.lifecycle, Lifecycle::ShuttingDown);
                    self.state_changed.notify_all();
                    match prev {
                        Lifecycle::Running {
                            token: owned_token,
                            child,
                            ..
                        } => {
                            drop(owned_token);
                            child
                        }
                        _ => None,
                    }
                }
                Lifecycle::Running { port, token, .. } => {
                    return Some((*port, token.clone()));
                }
                _ => return None,
            }
        };

        let cleanup_result = match cleanup_child {
            Some(child_proc) => reap_child(child_proc),
            None => Ok(()),
        };
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.transition_after_cleanup_locked(cleanup_result);
        self.state_changed.notify_all();
        None
    }

    pub fn info(&self) -> BackendInfo {
        match self.resolve_running_endpoint() {
            Some((port, _)) => BackendInfo {
                running: true,
                port: Some(port),
                api_url: Some(format!("http://127.0.0.1:{port}")),
            },
            None => BackendInfo {
                running: false,
                port: None,
                api_url: None,
            },
        }
    }

    pub fn sanitized_logs(&self) -> String {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.logs.iter().cloned().collect::<Vec<_>>().join("\n")
    }

    fn active_endpoint(&self) -> Result<(u16, SecretToken), String> {
        self.resolve_running_endpoint()
            .ok_or_else(|| "Desktop backend is not running.".to_string())
    }

    /// Start the packaged sidecar binary if not already running.
    pub fn start_default(self: &Arc<Self>, app: &AppHandle) -> Result<BackendInfo, String> {
        let binary = resolve_sidecar_binary(app)?;
        self.start_with_command(
            &binary,
            &["--token-stdin"],
            PORT_WAIT_TIMEOUT,
            HEALTH_WAIT_TIMEOUT,
        )
    }

    /// Reserve startup, spawn a sidecar command, hand off a fresh CSPRNG token over
    /// private stdin, wait for `ASSEMBLY_PORT=` on stdout, and verify loopback `/health`.
    pub fn start_with_command(
        self: &Arc<Self>,
        program: &Path,
        args: &[&str],
        port_timeout: Duration,
        health_timeout: Duration,
    ) -> Result<BackendInfo, String> {
        // Reserve `Starting` atomically before spawning any child process.
        let launch_id = loop {
            if let Some((port, _)) = self.resolve_running_endpoint() {
                return Ok(BackendInfo {
                    running: true,
                    port: Some(port),
                    api_url: Some(format!("http://127.0.0.1:{port}")),
                });
            }
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            match &guard.lifecycle {
                Lifecycle::Running { .. } => {
                    if let Some(info) = guard.running_info_locked() {
                        drop(guard);
                        if self.resolve_running_endpoint().is_some() {
                            return Ok(info);
                        }
                    }
                }
                Lifecycle::Stopped => {
                    guard.next_launch_id += 1;
                    let id = guard.next_launch_id;
                    guard.logs.clear();
                    guard.lifecycle = Lifecycle::Starting {
                        launch_id: id,
                        port: None,
                        token: None,
                        child: None,
                        cancel_requested: false,
                    };
                    self.state_changed.notify_all();
                    break id;
                }
                Lifecycle::CleanupFailed { reason } => {
                    return Err(reason.clone());
                }
                Lifecycle::Starting { .. } => {
                    // Coalesce concurrent start calls on the in-progress launch.
                    guard = self
                        .state_changed
                        .wait(guard)
                        .unwrap_or_else(|e| e.into_inner());
                    if let Some(info) = guard.running_info_locked() {
                        drop(guard);
                        if let Some((port, _)) = self.resolve_running_endpoint() {
                            return Ok(BackendInfo {
                                running: true,
                                port: Some(port),
                                api_url: Some(format!("http://127.0.0.1:{port}")),
                            });
                        }
                        let _ = info;
                        continue;
                    }
                    if let Lifecycle::CleanupFailed { reason } = &guard.lifecycle {
                        return Err(reason.clone());
                    }
                    if !matches!(guard.lifecycle, Lifecycle::Starting { .. }) {
                        return Err(
                            "Concurrent desktop backend startup did not become ready."
                                .to_string(),
                        );
                    }
                }
                Lifecycle::ShuttingDown => {
                    guard = self
                        .state_changed
                        .wait(guard)
                        .unwrap_or_else(|e| e.into_inner());
                }
            }
        };

        let result = self.run_reserved_startup(
            launch_id,
            program,
            args,
            port_timeout,
            health_timeout,
        );
        if result.is_err() {
            self.abort_starting(launch_id);
        }
        result
    }

    fn run_reserved_startup(
        self: &Arc<Self>,
        launch_id: u64,
        program: &Path,
        args: &[&str],
        port_timeout: Duration,
        health_timeout: Duration,
    ) -> Result<BackendInfo, String> {
        if self.is_startup_cancelled(launch_id) {
            return Err("Desktop backend startup was cancelled by shutdown.".to_string());
        }

        let token_hex = generate_desktop_token()?;
        let secret = SecretToken::new(token_hex);

        let mut cmd = Command::new(program);
        cmd.args(args)
            .env("APP_MODE", "desktop")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const CREATE_SUSPENDED: u32 = 0x0000_0004;
            cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
        }

        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            // Start the sidecar in its own session and process group (sid = pgid = pid)
            // so unrelated processes in the parent session cannot join its process group.
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setsid() < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }

        let raw_child = cmd
            .spawn()
            .map_err(|err| format!("Failed to spawn desktop backend sidecar: {err}"))?;
        let mut child = SupervisedChild::from_spawned(raw_child)?;

        // Deliver token once over private stdin pipe and close immediately.
        {
            let mut stdin = match child.child.stdin.take() {
                Some(s) => s,
                None => {
                    let _ = reap_child(child);
                    return Err(
                        "Failed to open private stdin pipe for backend sidecar.".to_string()
                    );
                }
            };
            if let Err(err) = stdin
                .write_all(format!("{}\n", secret.as_str()).as_bytes())
                .and_then(|_| stdin.flush())
            {
                drop(stdin);
                let _ = reap_child(child);
                return Err(sanitize_log_line(
                    &format!("Failed to write desktop token to sidecar stdin: {err}"),
                    Some(secret.as_str()),
                ));
            }
        }

        let stdout = match child.child.stdout.take() {
            Some(s) => s,
            None => {
                let _ = reap_child(child);
                return Err("Failed to capture backend stdout.".to_string());
            }
        };
        let stderr = match child.child.stderr.take() {
            Some(s) => s,
            None => {
                let _ = reap_child(child);
                return Err("Failed to capture backend stderr.".to_string());
            }
        };

        // Attach token + child handle to our reserved `Starting` state, or abort immediately
        // if shutdown arrived while `spawn()` was in flight.
        {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            match &mut guard.lifecycle {
                Lifecycle::Starting {
                    launch_id: current_id,
                    token,
                    child: slot,
                    cancel_requested,
                    ..
                } if *current_id == launch_id => {
                    if *cancel_requested {
                        drop(guard);
                        let _ = reap_child(child);
                        return Err(
                            "Desktop backend startup was cancelled by shutdown.".to_string()
                        );
                    }
                    *token = Some(secret.clone());
                    *slot = Some(child);
                }
                _ => {
                    drop(guard);
                    let _ = reap_child(child);
                    return Err("Desktop backend startup was superseded.".to_string());
                }
            }
        }

        // Drain stdout in background: log first, then publish ASSEMBLY_PORT= only for this launch_id.
        let manager_stdout = Arc::clone(self);
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                let mut guard = manager_stdout.state.lock().unwrap_or_else(|e| e.into_inner());
                let owns_launch = match &guard.lifecycle {
                    Lifecycle::Starting { launch_id: id, .. }
                    | Lifecycle::Running { launch_id: id, .. } => *id == launch_id,
                    _ => false,
                };
                if !owns_launch {
                    continue;
                }
                guard.push_log_locked(&line);
                if let Some(port) = parse_assembly_port(&line) {
                    if let Lifecycle::Starting {
                        launch_id: id,
                        port: port_slot,
                        ..
                    } = &mut guard.lifecycle
                    {
                        if *id == launch_id && port_slot.is_none() {
                            *port_slot = Some(port);
                            manager_stdout.state_changed.notify_all();
                        }
                    }
                }
            }
            // Stdout reached EOF: wake port waiters and invalidate dead Running endpoints.
            let is_this_running = {
                let guard = manager_stdout.state.lock().unwrap_or_else(|e| e.into_inner());
                let matched = matches!(
                    &guard.lifecycle,
                    Lifecycle::Running { launch_id: id, .. } if *id == launch_id
                );
                manager_stdout.state_changed.notify_all();
                matched
            };
            if is_this_running {
                let _ = manager_stdout.resolve_running_endpoint();
            }
        });

        // Drain stderr in background with redaction scoped to this launch_id.
        let manager_stderr = Arc::clone(self);
        std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                let mut guard = manager_stderr.state.lock().unwrap_or_else(|e| e.into_inner());
                let owns_launch = match &guard.lifecycle {
                    Lifecycle::Starting { launch_id: id, .. }
                    | Lifecycle::Running { launch_id: id, .. } => *id == launch_id,
                    _ => false,
                };
                if owns_launch {
                    guard.push_log_locked(&line);
                }
            }
        });

        // Wait for ASSEMBLY_PORT= from stdout.
        let port = {
            let deadline = Instant::now() + port_timeout;
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                match &mut guard.lifecycle {
                    Lifecycle::Starting {
                        launch_id: id,
                        port,
                        child,
                        cancel_requested,
                        ..
                    } if *id == launch_id => {
                        if *cancel_requested {
                            return Err(
                                "Desktop backend startup was cancelled by shutdown.".to_string()
                            );
                        }
                        if let Some(p) = *port {
                            break p;
                        }
                        if let Some(child_ref) = child.as_mut() {
                            if !child_ref.has_live_members() {
                                return Err(premature_exit_message(
                                    child_ref,
                                    "before reporting port",
                                ));
                            }
                        }
                    }
                    _ => {
                        return Err("Desktop backend startup was interrupted.".to_string());
                    }
                }
                let now = Instant::now();
                if now >= deadline {
                    return Err("Backend did not report ASSEMBLY_PORT within timeout.".to_string());
                }
                let remaining = deadline
                    .saturating_duration_since(now)
                    .min(Duration::from_millis(100));
                let (next_guard, _) = self
                    .state_changed
                    .wait_timeout(guard, remaining)
                    .unwrap_or_else(|e| e.into_inner());
                guard = next_guard;
            }
        };

        // Wait for loopback /health to succeed AND prove possession of the master token
        // via HMAC-SHA256 challenge/response while still in `Starting` (not yet `Running`).
        let health_deadline = Instant::now() + health_timeout;
        let mut healthy = false;
        while Instant::now() < health_deadline {
            if self.is_startup_cancelled(launch_id) {
                return Err("Desktop backend startup was cancelled by shutdown.".to_string());
            }
            {
                let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                if let Lifecycle::Starting {
                    launch_id: id,
                    child: Some(child_ref),
                    ..
                } = &mut guard.lifecycle
                {
                    if *id == launch_id && !child_ref.has_live_members() {
                        return Err(premature_exit_message(child_ref, "during health check"));
                    }
                }
            }
            let remaining = health_deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            if verify_endpoint_health(
                port,
                secret.as_str(),
                remaining.min(Duration::from_millis(500)),
            ) {
                healthy = true;
                break;
            }
            let wait_for = health_deadline
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(100));
            if !wait_for.is_zero() {
                let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                let cancelled = matches!(
                    &guard.lifecycle,
                    Lifecycle::Starting {
                        launch_id: id,
                        cancel_requested: true,
                        ..
                    } if *id == launch_id
                );
                if cancelled {
                    return Err("Desktop backend startup was cancelled by shutdown.".to_string());
                }
                let _ = self
                    .state_changed
                    .wait_timeout(guard, wait_for)
                    .unwrap_or_else(|e| e.into_inner());
            }
        }

        if !healthy {
            return Err("Backend did not become healthy within timeout.".to_string());
        }

        // Publish `Running` ONLY after health succeeds, child is alive, and no shutdown arrived.
        // Never hold `self.state` across blocking TCP health checks or process-group reaping.
        #[cfg_attr(not(unix), allow(unused_mut, unused_variables))]
        let mut verified_after_leader_exit = false;
        let (dead_token, dead_child) = loop {
            enum PromotionAction {
                VerifyPostLeaderExit(SecretToken),
                ReapDeadChild(Option<SecretToken>, Option<SupervisedChild>),
                Done(Result<BackendInfo, String>),
            }

            let action = {
                let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                match &mut guard.lifecycle {
                    Lifecycle::Starting {
                        launch_id: id,
                        token,
                        child,
                        cancel_requested: false,
                        ..
                    } if *id == launch_id && token.is_some() => {
                        let has_live = child
                            .as_mut()
                            .is_some_and(SupervisedChild::has_live_members);
                        #[cfg(unix)]
                        let needs_post_leader_verify = !verified_after_leader_exit
                            && child.as_mut().is_some_and(SupervisedChild::leader_exited);
                        #[cfg(not(unix))]
                        let needs_post_leader_verify = false;

                        if !has_live {
                            let prev =
                                std::mem::replace(&mut guard.lifecycle, Lifecycle::ShuttingDown);
                            self.state_changed.notify_all();
                            match prev {
                                Lifecycle::Starting { token, child, .. } => {
                                    PromotionAction::ReapDeadChild(token, child)
                                }
                                _ => unreachable!(),
                            }
                        } else if needs_post_leader_verify {
                            let tok_clone = token.as_ref().unwrap().clone();
                            PromotionAction::VerifyPostLeaderExit(tok_clone)
                        } else {
                            let prev =
                                std::mem::replace(&mut guard.lifecycle, Lifecycle::Stopped);
                            match prev {
                                Lifecycle::Starting {
                                    launch_id: id,
                                    token: Some(tok),
                                    child,
                                    ..
                                } => {
                                    guard.lifecycle = Lifecycle::Running {
                                        launch_id: id,
                                        port,
                                        token: tok,
                                        child,
                                    };
                                    self.state_changed.notify_all();
                                    PromotionAction::Done(Ok(BackendInfo {
                                        running: true,
                                        port: Some(port),
                                        api_url: Some(format!("http://127.0.0.1:{port}")),
                                    }))
                                }
                                _ => unreachable!(),
                            }
                        }
                    }
                    _ => PromotionAction::Done(Err(
                        "Desktop backend startup was cancelled by shutdown.".to_string(),
                    )),
                }
            };

            match action {
                PromotionAction::VerifyPostLeaderExit(tok_clone) => {
                    let ok = verify_endpoint_health(
                        port,
                        tok_clone.as_str(),
                        Duration::from_millis(250),
                    );
                    drop(tok_clone);
                    if !ok {
                        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
                        match &guard.lifecycle {
                            Lifecycle::Starting {
                                launch_id: id,
                                cancel_requested: false,
                                ..
                            } if *id == launch_id => {
                                let prev = std::mem::replace(
                                    &mut guard.lifecycle,
                                    Lifecycle::ShuttingDown,
                                );
                                self.state_changed.notify_all();
                                match prev {
                                    Lifecycle::Starting { token, child, .. } => {
                                        break (token, child);
                                    }
                                    _ => unreachable!(),
                                }
                            }
                            _ => {
                                return Err(
                                    "Desktop backend startup was cancelled by shutdown.".to_string(),
                                );
                            }
                        }
                    }
                    verified_after_leader_exit = true;
                }
                PromotionAction::ReapDeadChild(tok, maybe_child) => break (tok, maybe_child),
                PromotionAction::Done(res) => return res,
            }
        };

        drop(dead_token);
        let cleanup = match dead_child {
            Some(c) => reap_child(c),
            None => Ok(()),
        };
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.transition_after_cleanup_locked(cleanup);
        self.state_changed.notify_all();
        Err("Backend exited before becoming ready.".to_string())
    }

    fn is_startup_cancelled(&self, launch_id: u64) -> bool {
        let guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match &guard.lifecycle {
            Lifecycle::Starting {
                launch_id: id,
                cancel_requested,
                ..
            } if *id == launch_id => *cancel_requested,
            _ => true,
        }
    }

    fn abort_starting(&self, launch_id: u64) {
        let (token, child) = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let matches_launch = matches!(
                guard.lifecycle,
                Lifecycle::Starting { launch_id: id, .. } if id == launch_id
            );
            if !matches_launch {
                return;
            }
            let prev = std::mem::replace(&mut guard.lifecycle, Lifecycle::ShuttingDown);
            match prev {
                Lifecycle::Starting {
                    token, child, ..
                } => (token, child),
                _ => unreachable!(),
            }
        };

        // Never send HTTP /shutdown or the master token during aborted startup:
        // the listener has not been identity-verified. Clean up via the owned child handle.
        drop(token);
        let cleanup_result = match child {
            Some(child_proc) => reap_child(child_proc),
            None => Ok(()),
        };

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.transition_after_cleanup_locked(cleanup_result);
        self.state_changed.notify_all();
    }

    /// Execute a strictly allow-listed authenticated JSON operation from Rust.
    pub fn execute_operation(
        &self,
        operation: DesktopOperation,
    ) -> Result<DesktopApiResponse, String> {
        let (port, token) = self.active_endpoint()?;
        let (method, path, body, timeout) = resolve_operation(operation)?;

        let resp = authenticated_loopback_http_request(
            port,
            method,
            &path,
            token.as_str(),
            body.as_deref(),
            timeout,
        )
        .map_err(|err| sanitize_log_line(&err, Some(token.as_str())))?;

        // Successful business JSON should preserve benign documentation strings (e.g.
        // "Authorization: Bearer example" in catalog setup steps) while still stripping
        // any occurrence of the exact active master token.
        let clean_body = if (200..300).contains(&resp.status) {
            scrub_exact_secret(&resp.body, token.as_str())
        } else {
            sanitize_log_line(&resp.body, Some(token.as_str()))
        };

        Ok(DesktopApiResponse {
            status: resp.status,
            status_text: sanitize_log_line(&resp.status_text, Some(token.as_str())),
            body: clean_body,
        })
    }

    /// Mint a single-use, short-lived `run_stream` ticket from the backend.
    pub fn mint_run_ticket(&self) -> Result<ScopedTicketResponse, String> {
        self.mint_ticket("run_stream", None)
    }

    /// Mint a single-use, short-lived `execution_ws` ticket bound to `execution_id`.
    pub fn mint_ws_ticket(&self, execution_id: &str) -> Result<ScopedTicketResponse, String> {
        validate_identifier(execution_id, "execution_id")?;
        self.mint_ticket("execution_ws", Some(execution_id))
    }

    fn mint_ticket(
        &self,
        scope: &str,
        execution_id: Option<&str>,
    ) -> Result<ScopedTicketResponse, String> {
        let (port, token) = self.active_endpoint()?;
        let payload = match execution_id {
            Some(id) => serde_json::json!({ "scope": scope, "execution_id": id }),
            None => serde_json::json!({ "scope": scope }),
        }
        .to_string();

        let resp = authenticated_loopback_http_request(
            port,
            "POST",
            "/api/desktop/tickets",
            token.as_str(),
            Some(&payload),
            DEFAULT_HTTP_TIMEOUT,
        )
        .map_err(|err| sanitize_log_line(&err, Some(token.as_str())))?;

        if !(200..300).contains(&resp.status) {
            return Err(sanitize_log_line(
                &format!("Failed to mint desktop {scope} ticket (HTTP {}).", resp.status),
                Some(token.as_str()),
            ));
        }

        let parsed: BackendScopedTicketResponse = serde_json::from_str(&resp.body).map_err(|err| {
            sanitize_log_line(
                &format!("Invalid desktop ticket response: {err}"),
                Some(token.as_str()),
            )
        })?;

        if parsed.ticket.is_empty() || parsed.ticket == token.as_str() {
            return Err("Rejected invalid desktop ticket response.".to_string());
        }
        Ok(ScopedTicketResponse {
            ticket: parsed.ticket,
            expires_in: parsed.expires_in,
            scope: parsed.scope,
            api_url: format!("http://127.0.0.1:{port}"),
        })
    }

    /// Gracefully shut down the backend sidecar (cancelling and waiting on any in-flight
    /// startup) and clear/zero the master token before returning.
    pub fn shutdown(&self) {
        let to_stop = {
            let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                match &mut guard.lifecycle {
                    Lifecycle::Stopped | Lifecycle::CleanupFailed { .. } => return,
                    Lifecycle::Starting {
                        cancel_requested, ..
                    } => {
                        *cancel_requested = true;
                        self.state_changed.notify_all();
                        guard = self
                            .state_changed
                            .wait(guard)
                            .unwrap_or_else(|e| e.into_inner());
                    }
                    Lifecycle::ShuttingDown => {
                        guard = self
                            .state_changed
                            .wait(guard)
                            .unwrap_or_else(|e| e.into_inner());
                    }
                    Lifecycle::Running { .. } => {
                        let prev =
                            std::mem::replace(&mut guard.lifecycle, Lifecycle::ShuttingDown);
                        self.state_changed.notify_all();
                        break match prev {
                            Lifecycle::Running {
                                port, token, child, ..
                            } => (Some(port), Some(token), child),
                            _ => unreachable!(),
                        };
                    }
                }
            }
        };

        let cleanup_result = stop_process_and_token(to_stop.0, to_stop.1, to_stop.2);

        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.transition_after_cleanup_locked(cleanup_result);
        self.state_changed.notify_all();
    }

    #[cfg(test)]
    pub(crate) fn configure_for_test(&self, port: u16, token: String) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.next_launch_id += 1;
        let id = guard.next_launch_id;
        guard.lifecycle = Lifecycle::Running {
            launch_id: id,
            port,
            token: SecretToken::new(token),
            child: None,
        };
        self.state_changed.notify_all();
    }
}

fn reap_child(child_proc: SupervisedChild) -> Result<(), String> {
    child_proc.terminate_and_reap()
}

fn stop_process_and_token(
    port: Option<u16>,
    token: Option<SecretToken>,
    mut child: Option<SupervisedChild>,
) -> Result<(), String> {
    let should_send_http = match child.as_mut() {
        Some(c) => c.has_live_members(),
        None => true,
    };
    if should_send_http {
        if let (Some(port), Some(token_ref)) = (port, token.as_ref()) {
            let _ = authenticated_loopback_http_request(
                port,
                "POST",
                "/shutdown",
                token_ref.as_str(),
                None,
                SHUTDOWN_HTTP_TIMEOUT,
            );
        }
    }

    if let Some(mut child_proc) = child {
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if !child_proc.has_live_members() {
                #[cfg(unix)]
                child_proc.reap_leader();
                #[cfg(not(unix))]
                let _ = child_proc.child.wait();
                break;
            }
            if Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            } else {
                return reap_child(child_proc);
            }
        }
    }
    Ok(())
    // `token` drops here and `SecretToken::drop` zeroes its bytes.
}

/// Generate a 256-bit (64 lowercase hex characters) per-launch desktop token via OS CSPRNG.
pub fn generate_desktop_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|err| format!("CSPRNG token generation failed: {err}"))?;
    let mut hex = String::with_capacity(64);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

pub fn validate_identifier(value: &str, field: &str) -> Result<(), String> {
    if value.is_empty() || value.len() > 128 {
        return Err(format!("Invalid {field}."));
    }
    if !value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(format!("Invalid {field}."));
    }
    Ok(())
}

fn resolve_operation(
    operation: DesktopOperation,
) -> Result<(&'static str, String, Option<String>, Duration), String> {
    match operation {
        DesktopOperation::Catalog => Ok((
            "GET",
            "/api/catalog".to_string(),
            None,
            DEFAULT_HTTP_TIMEOUT,
        )),
        DesktopOperation::ProvidersStatus => Ok((
            "GET",
            "/api/providers/status".to_string(),
            None,
            DEFAULT_HTTP_TIMEOUT,
        )),
        DesktopOperation::ProvidersFreshness => Ok((
            "GET",
            "/api/providers/freshness".to_string(),
            None,
            DEFAULT_HTTP_TIMEOUT,
        )),
        DesktopOperation::Preflight { body } => Ok((
            "POST",
            "/api/preflight".to_string(),
            Some(body.to_string()),
            PREFLIGHT_HTTP_TIMEOUT,
        )),
        DesktopOperation::KeysList => {
            Ok(("GET", "/api/keys".to_string(), None, DEFAULT_HTTP_TIMEOUT))
        }
        DesktopOperation::KeysSave { provider, key } => {
            validate_identifier(&provider, "provider")?;
            // The backend treats an empty key as a delete, which has its own operation.
            if key.trim().is_empty() || key.len() > MAX_KEY_BYTES {
                return Err("Invalid key.".to_string());
            }
            Ok((
                "POST",
                "/api/keys".to_string(),
                Some(serde_json::json!({ "provider": provider, "key": key }).to_string()),
                KEYS_SAVE_HTTP_TIMEOUT,
            ))
        }
        DesktopOperation::KeysDelete { provider } => {
            validate_identifier(&provider, "provider")?;
            Ok((
                "DELETE",
                format!("/api/keys/{provider}"),
                None,
                DEFAULT_HTTP_TIMEOUT,
            ))
        }
        DesktopOperation::KeysClear => Ok((
            "DELETE",
            "/api/keys".to_string(),
            None,
            DEFAULT_HTTP_TIMEOUT,
        )),
        DesktopOperation::KeysTest { body } => Ok((
            "POST",
            "/api/keys/test".to_string(),
            Some(body.to_string()),
            PREFLIGHT_HTTP_TIMEOUT,
        )),
        DesktopOperation::ExecutionCancel { execution_id } => {
            validate_identifier(&execution_id, "execution_id")?;
            Ok((
                "POST",
                format!("/api/executions/{execution_id}/cancel"),
                None,
                DEFAULT_HTTP_TIMEOUT,
            ))
        }
        DesktopOperation::RunCancel { run_id } => {
            validate_identifier(&run_id, "run_id")?;
            Ok((
                "POST",
                format!("/api/run/{run_id}/cancel"),
                None,
                DEFAULT_HTTP_TIMEOUT,
            ))
        }
    }
}

pub fn parse_assembly_port(line: &str) -> Option<u16> {
    let trimmed = line.trim();
    let value = trimmed.strip_prefix("ASSEMBLY_PORT=")?;
    let port: u16 = value.trim().parse().ok()?;
    if port == 0 {
        return None;
    }
    Some(port)
}

/// Remove only occurrences of the exact active desktop token (for successful JSON data).
pub fn scrub_exact_secret(text: &str, secret: &str) -> String {
    if secret.is_empty() || !text.contains(secret) {
        return text.to_string();
    }
    text.replace(secret, "***")
}

/// Scrub the active desktop token and common secret markers from diagnostic text.
pub fn sanitize_log_line(line: &str, active_token: Option<&str>) -> String {
    let mut out = match active_token {
        Some(token) => scrub_exact_secret(line, token),
        None => line.to_string(),
    };
    for marker in [
        "ASSEMBLY_TOKEN=",
        "X-Assembly-Token:",
        "x-assembly-token:",
        "Authorization: Bearer ",
        "authorization: bearer ",
        "desktop_token=",
        "desktop_ticket=",
    ] {
        out = redact_after_marker(&out, marker);
    }
    out
}

fn redact_after_marker(input: &str, marker: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find(marker) {
        let prefix_end = idx + marker.len();
        result.push_str(&rest[..prefix_end]);
        let after = &rest[prefix_end..];
        let trimmed_leading = after.trim_start_matches(' ');
        let spaces = after.len() - trimmed_leading.len();
        for _ in 0..spaces {
            result.push(' ');
        }
        let val_len = trimmed_leading
            .find(|c: char| c.is_whitespace() || matches!(c, '&' | '"' | '\'' | ',' | '}' | ']'))
            .unwrap_or(trimmed_leading.len());
        if val_len > 0 {
            result.push_str("***");
        }
        rest = &trimmed_leading[val_len..];
    }
    result.push_str(rest);
    result
}

fn sidecar_binary_candidates() -> &'static [&'static str] {
    if cfg!(target_os = "windows") {
        &["backend.exe", "binaries/backend.exe"]
    } else {
        &["backend", "binaries/backend"]
    }
}

fn resolve_sidecar_binary_in_dirs(search_dirs: &[PathBuf]) -> Result<PathBuf, String> {
    let candidates = sidecar_binary_candidates();
    for dir in search_dirs {
        for rel in candidates {
            let candidate = dir.join(rel);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    Err(
        "Packaged desktop backend sidecar binary not found in Tauri resource directory or next to application executable."
            .to_string(),
    )
}

fn resolve_sidecar_binary(app: &AppHandle) -> Result<PathBuf, String> {
    let path_resolver = app.path();
    for rel in sidecar_binary_candidates() {
        if let Ok(candidate) = path_resolver.resolve(rel, BaseDirectory::Resource) {
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    let mut search_dirs = Vec::new();
    if let Ok(resource_dir) = path_resolver.resource_dir() {
        search_dirs.push(resource_dir);
    }
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            search_dirs.push(exe_dir.to_path_buf());
        }
    }
    resolve_sidecar_binary_in_dirs(&search_dirs)
}

fn constant_time_eq(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    let mut diff = 0u8;
    for (a, b) in left.iter().zip(right.iter()) {
        diff |= a ^ b;
    }
    diff == 0
}

fn hmac_sha256_hex(key: &[u8], message: &[u8]) -> String {
    const BLOCK_SIZE: usize = 64;
    let mut padded_key = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key);
        padded_key[..digest.len()].copy_from_slice(&digest);
    } else {
        padded_key[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= padded_key[i];
        opad[i] ^= padded_key[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(message);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let digest = outer.finalize();

    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

fn remaining_until(deadline: Instant) -> Result<Duration, String> {
    let now = Instant::now();
    if now >= deadline {
        Err("Loopback request timed out.".to_string())
    } else {
        Ok(deadline.saturating_duration_since(now))
    }
}

fn write_all_with_deadline(
    stream: &mut TcpStream,
    mut data: &[u8],
    deadline: Instant,
) -> Result<(), String> {
    while !data.is_empty() {
        let rem = remaining_until(deadline)?;
        let _ = stream.set_write_timeout(Some(rem));
        match stream.write(data) {
            Ok(0) => return Err("Loopback connection closed during write.".to_string()),
            Ok(n) => data = &data[n..],
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err)
                if err.kind() == std::io::ErrorKind::TimedOut
                    || err.kind() == std::io::ErrorKind::WouldBlock =>
            {
                return Err("Loopback request timed out.".to_string());
            }
            Err(err) => return Err(format!("Loopback request write failed: {err}")),
        }
    }
    let rem = remaining_until(deadline)?;
    let _ = stream.set_write_timeout(Some(rem));
    stream.flush().map_err(|err| {
        if err.kind() == std::io::ErrorKind::TimedOut
            || err.kind() == std::io::ErrorKind::WouldBlock
        {
            "Loopback request timed out.".to_string()
        } else {
            format!("Loopback request flush failed: {err}")
        }
    })
}

fn validate_loopback_path(path: &str) -> Result<(), String> {
    if !path.starts_with('/')
        || path.contains("..")
        || path.contains("://")
        || path.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("Rejected invalid loopback request path.".to_string());
    }
    Ok(())
}

struct LoopbackRequestSpec<'a> {
    port: u16,
    method: &'a str,
    path: &'a str,
    connection_header: &'a str,
    token: Option<&'a str>,
    challenge: Option<&'a str>,
    body: Option<&'a str>,
}

fn send_http_request_on_stream(
    stream: &mut TcpStream,
    spec: LoopbackRequestSpec<'_>,
    deadline: Instant,
) -> Result<(), String> {
    let body_bytes = spec.body.map(str::as_bytes).unwrap_or(&[]);
    let mut req = format!(
        "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: {}\r\nAccept: application/json\r\n",
        spec.method, spec.path, spec.port, spec.connection_header
    );
    if let Some(tok) = spec.token {
        if tok.bytes().any(|b| b == b'\r' || b == b'\n') {
            return Err("Rejected malformed desktop auth token.".to_string());
        }
        req.push_str(&format!("X-Assembly-Token: {tok}\r\n"));
    }
    if let Some(nonce) = spec.challenge {
        if nonce.bytes().any(|b| b == b'\r' || b == b'\n') {
            return Err("Rejected malformed desktop identity challenge.".to_string());
        }
        req.push_str(&format!("X-Assembly-Challenge: {nonce}\r\n"));
    }
    if spec.body.is_some() {
        req.push_str(&format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body_bytes.len()
        ));
    }
    req.push_str("\r\n");

    write_all_with_deadline(stream, req.as_bytes(), deadline)?;
    if !body_bytes.is_empty() {
        write_all_with_deadline(stream, body_bytes, deadline)?;
    }
    Ok(())
}

struct ParsedStreamResponse {
    response: LoopbackHttpResponse,
    connection_close: bool,
}

fn read_more_with_deadline(
    stream: &mut TcpStream,
    raw: &mut Vec<u8>,
    deadline: Instant,
) -> Result<usize, String> {
    let mut chunk = [0u8; 4096];
    loop {
        let rem = remaining_until(deadline)?;
        let _ = stream.set_read_timeout(Some(rem));
        match stream.read(&mut chunk) {
            Ok(0) => return Ok(0),
            Ok(n) => {
                if raw.len().saturating_add(n) > MAX_HTTP_RESPONSE_BYTES {
                    return Err("Loopback response exceeded maximum size.".to_string());
                }
                raw.extend_from_slice(&chunk[..n]);
                return Ok(n);
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(err)
                if err.kind() == std::io::ErrorKind::TimedOut
                    || err.kind() == std::io::ErrorKind::WouldBlock =>
            {
                return Err("Loopback request timed out.".to_string());
            }
            Err(err) => return Err(format!("Loopback response read failed: {err}")),
        }
    }
}

fn find_chunked_body_end(input: &[u8]) -> Result<Option<usize>, String> {
    let mut offset = 0usize;
    loop {
        let slice = &input[offset..];
        let Some(crlf) = slice.windows(2).position(|w| w == b"\r\n") else {
            return Ok(None);
        };
        let size_str = std::str::from_utf8(&slice[..crlf])
            .map_err(|_| "Invalid chunk size encoding.".to_string())?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let size = usize::from_str_radix(size_str, 16)
            .map_err(|_| "Invalid hex chunk size.".to_string())?;
        offset += crlf + 2;
        if size == 0 {
            let rest = &input[offset..];
            if rest.starts_with(b"\r\n") {
                return Ok(Some(offset + 2));
            }
            if let Some(end_trailers) = rest.windows(4).position(|w| w == b"\r\n\r\n") {
                return Ok(Some(offset + end_trailers + 4));
            }
            return Ok(None);
        }
        if size > MAX_HTTP_RESPONSE_BYTES {
            return Err("Chunked HTTP response exceeded maximum size.".to_string());
        }
        let needed = size
            .checked_add(2)
            .ok_or_else(|| "Malformed chunk size in HTTP response.".to_string())?;
        if input.len() - offset < needed {
            return Ok(None);
        }
        if &input[offset + size..offset + needed] != b"\r\n" {
            return Err("Malformed chunk terminator in HTTP response.".to_string());
        }
        offset += needed;
    }
}

fn read_http_response_from_stream(
    stream: &mut TcpStream,
    deadline: Instant,
    allow_eof_delimited: bool,
) -> Result<ParsedStreamResponse, String> {
    let mut raw = Vec::new();
    let header_end = loop {
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if read_more_with_deadline(stream, &mut raw, deadline)? == 0 {
            return Err("Malformed HTTP response from loopback backend.".to_string());
        }
    };

    let header_text = std::str::from_utf8(&raw[..header_end])
        .map_err(|_| "Non-UTF8 HTTP headers from loopback backend.".to_string())?;
    let mut lines = header_text.lines();
    let status_line = lines
        .next()
        .ok_or_else(|| "Missing HTTP status line from loopback backend.".to_string())?;
    let mut status_parts = status_line.splitn(3, ' ');
    let _version = status_parts.next();
    let status: u16 = status_parts
        .next()
        .ok_or_else(|| "Missing HTTP status code.".to_string())?
        .parse()
        .map_err(|_| "Invalid HTTP status code.".to_string())?;
    let status_text = status_parts.next().unwrap_or("").trim().to_string();

    let mut is_chunked = false;
    let mut content_length: Option<usize> = None;
    let mut connection_close = false;
    let mut identity_proof = None;

    for line in lines {
        if let Some((name, val)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("transfer-encoding")
                && val.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            } else if name.eq_ignore_ascii_case("content-length") {
                let parsed = val
                    .trim()
                    .parse::<usize>()
                    .map_err(|_| "Invalid Content-Length header.".to_string())?;
                if parsed > MAX_HTTP_RESPONSE_BYTES {
                    return Err("Loopback response exceeded maximum size.".to_string());
                }
                if let Some(prev) = content_length {
                    if prev != parsed {
                        return Err("Conflicting Content-Length headers.".to_string());
                    }
                }
                content_length = Some(parsed);
            } else if name.eq_ignore_ascii_case("connection") {
                if val
                    .split(',')
                    .any(|token| token.trim().eq_ignore_ascii_case("close"))
                {
                    connection_close = true;
                }
            } else if name.eq_ignore_ascii_case("x-assembly-identity") {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    identity_proof = Some(trimmed.to_string());
                }
            }
        }
    }

    if is_chunked && content_length.is_some() {
        return Err("Ambiguous HTTP response framing from loopback backend.".to_string());
    }

    let body_start = header_end + 4;
    let body_bytes = if (100..200).contains(&status) || status == 204 || status == 304 {
        if !allow_eof_delimited && raw.len() > body_start {
            return Err("Unexpected trailing bytes on keep-alive loopback response.".to_string());
        }
        Vec::new()
    } else if is_chunked {
        let chunked_end = loop {
            if let Some(end) = find_chunked_body_end(&raw[body_start..])? {
                break end;
            }
            if read_more_with_deadline(stream, &mut raw, deadline)? == 0 {
                return Err("Truncated chunked HTTP response.".to_string());
            }
        };
        if !allow_eof_delimited && raw.len() > body_start + chunked_end {
            return Err("Unexpected trailing bytes on keep-alive loopback response.".to_string());
        }
        decode_chunked_body(&raw[body_start..body_start + chunked_end])?
    } else if let Some(len) = content_length {
        if body_start + len > MAX_HTTP_RESPONSE_BYTES {
            return Err("Loopback response exceeded maximum size.".to_string());
        }
        while raw.len() < body_start + len {
            if read_more_with_deadline(stream, &mut raw, deadline)? == 0 {
                return Err("Truncated HTTP response from loopback backend.".to_string());
            }
        }
        if !allow_eof_delimited && raw.len() > body_start + len {
            return Err("Unexpected trailing bytes on keep-alive loopback response.".to_string());
        }
        raw[body_start..body_start + len].to_vec()
    } else if allow_eof_delimited {
        while read_more_with_deadline(stream, &mut raw, deadline)? != 0 {}
        raw[body_start..].to_vec()
    } else {
        return Err("Loopback keep-alive response lacked explicit framing.".to_string());
    };

    let body = String::from_utf8_lossy(&body_bytes).into_owned();
    Ok(ParsedStreamResponse {
        response: LoopbackHttpResponse {
            status,
            status_text,
            body,
            identity_proof,
        },
        connection_close,
    })
}

/// Loopback-only HTTP/1.1 client bound strictly to `127.0.0.1:<port>`.
#[cfg(test)]
pub fn loopback_http_request(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> Result<LoopbackHttpResponse, String> {
    loopback_http_request_with_headers(port, method, path, token, None, body, timeout)
}

fn loopback_http_request_with_headers(
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    challenge: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> Result<LoopbackHttpResponse, String> {
    validate_loopback_path(path)?;

    let deadline = Instant::now() + timeout;
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let mut stream = TcpStream::connect_timeout(&addr, remaining_until(deadline)?)
        .map_err(|err| format!("Loopback connection failed: {err}"))?;

    send_http_request_on_stream(
        &mut stream,
        LoopbackRequestSpec {
            port,
            method,
            path,
            connection_header: "close",
            token,
            challenge,
            body,
        },
        deadline,
    )?;

    Ok(read_http_response_from_stream(&mut stream, deadline, true)?.response)
}

fn verify_endpoint_health(port: u16, token: &str, timeout: Duration) -> bool {
    let Ok(challenge_nonce) = generate_desktop_token() else {
        return false;
    };
    let expected_proof = hmac_sha256_hex(
        token.as_bytes(),
        format!("{DESKTOP_IDENTITY_DOMAIN}:{challenge_nonce}").as_bytes(),
    );
    match loopback_http_request_with_headers(
        port,
        "GET",
        "/health",
        None,
        Some(&challenge_nonce),
        None,
        timeout,
    ) {
        Ok(resp) => {
            (200..300).contains(&resp.status)
                && resp
                    .identity_proof
                    .as_deref()
                    .map(|proof| constant_time_eq(proof.as_bytes(), expected_proof.as_bytes()))
                    .unwrap_or(false)
        }
        Err(_) => false,
    }
}

/// Authenticate the connected peer on the same keep-alive `TcpStream` via `/health`
/// HMAC challenge/response before transmitting `X-Assembly-Token` or any request body.
fn authenticated_loopback_http_request(
    port: u16,
    method: &str,
    path: &str,
    token: &str,
    body: Option<&str>,
    timeout: Duration,
) -> Result<LoopbackHttpResponse, String> {
    validate_loopback_path(path)?;
    if token.is_empty() || token.bytes().any(|b| b == b'\r' || b == b'\n') {
        return Err("Rejected malformed desktop auth token.".to_string());
    }

    let deadline = Instant::now() + timeout;
    let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);
    let mut stream = TcpStream::connect_timeout(&addr, remaining_until(deadline)?)
        .map_err(|err| format!("Loopback connection failed: {err}"))?;

    let challenge_nonce = generate_desktop_token()?;
    let expected_proof = hmac_sha256_hex(
        token.as_bytes(),
        format!("{DESKTOP_IDENTITY_DOMAIN}:{challenge_nonce}").as_bytes(),
    );

    send_http_request_on_stream(
        &mut stream,
        LoopbackRequestSpec {
            port,
            method: "GET",
            path: "/health",
            connection_header: "keep-alive",
            token: None,
            challenge: Some(&challenge_nonce),
            body: None,
        },
        deadline,
    )?;

    let handshake = read_http_response_from_stream(&mut stream, deadline, false)?;
    let verified = (200..300).contains(&handshake.response.status)
        && !handshake.connection_close
        && handshake
            .response
            .identity_proof
            .as_deref()
            .map(|proof| constant_time_eq(proof.as_bytes(), expected_proof.as_bytes()))
            .unwrap_or(false);
    if !verified {
        return Err("Desktop backend peer identity verification failed.".to_string());
    }

    send_http_request_on_stream(
        &mut stream,
        LoopbackRequestSpec {
            port,
            method,
            path,
            connection_header: "close",
            token: Some(token),
            challenge: None,
            body,
        },
        deadline,
    )?;

    Ok(read_http_response_from_stream(&mut stream, deadline, true)?.response)
}

fn decode_chunked_body(input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut cursor = input;
    loop {
        let crlf = cursor
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| "Malformed chunked HTTP response.".to_string())?;
        let size_str = std::str::from_utf8(&cursor[..crlf])
            .map_err(|_| "Invalid chunk size encoding.".to_string())?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let size = usize::from_str_radix(size_str, 16)
            .map_err(|_| "Invalid hex chunk size.".to_string())?;
        cursor = &cursor[crlf + 2..];
        if size == 0 {
            if !cursor.starts_with(b"\r\n") && !cursor.windows(4).any(|w| w == b"\r\n\r\n") {
                return Err("Malformed terminating chunk in HTTP response.".to_string());
            }
            break;
        }
        if size > MAX_HTTP_RESPONSE_BYTES
            || out
                .len()
                .checked_add(size)
                .is_none_or(|total| total > MAX_HTTP_RESPONSE_BYTES)
        {
            return Err("Chunked HTTP response exceeded maximum size.".to_string());
        }
        let needed = size
            .checked_add(2)
            .ok_or_else(|| "Malformed chunk size in HTTP response.".to_string())?;
        if cursor.len() < needed {
            return Err("Truncated chunked HTTP response.".to_string());
        }
        if &cursor[size..needed] != b"\r\n" {
            return Err("Malformed chunk terminator in HTTP response.".to_string());
        }
        out.extend_from_slice(&cursor[..size]);
        cursor = &cursor[needed..];
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn keys_save_sends_only_a_named_provider_with_a_key() {
        let save = |provider: &str, key: &str| {
            resolve_operation(DesktopOperation::KeysSave {
                provider: provider.to_string(),
                key: key.to_string(),
            })
        };
        let (method, path, body, timeout) = save("groq", "fake-key").unwrap();
        assert_eq!((method, path.as_str()), ("POST", "/api/keys"));
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&body.unwrap()).unwrap(),
            serde_json::json!({ "provider": "groq", "key": "fake-key" })
        );
        assert_eq!(timeout, KEYS_SAVE_HTTP_TIMEOUT);

        for (provider, key) in [
            ("../shutdown", "fake-key"),
            ("", "fake-key"),
            ("groq", ""),
            ("groq", " \n"),
        ] {
            assert!(save(provider, key).is_err());
        }
        // The error must not repeat the key.
        let long_key = "k".repeat(MAX_KEY_BYTES + 1);
        assert_eq!(save("groq", &long_key).unwrap_err(), "Invalid key.");
    }

    #[test]
    fn run_cancel_is_allow_listed_and_validates_the_run_id() {
        let (method, path, body, _) = resolve_operation(DesktopOperation::RunCancel {
            run_id: "run-0123456789ab".to_string(),
        })
        .unwrap();
        assert_eq!(method, "POST");
        assert_eq!(path, "/api/run/run-0123456789ab/cancel");
        assert!(body.is_none());
        assert!(resolve_operation(DesktopOperation::RunCancel {
            run_id: "../shutdown".to_string(),
        })
        .is_err());
    }

    fn read_http_request(stream: &mut TcpStream) -> String {
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("set read timeout");
        let mut raw = Vec::new();
        let mut buf = [0u8; 1024];
        let header_end = loop {
            if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
            let n = stream.read(&mut buf).expect("read request headers");
            if n == 0 {
                break raw.len();
            }
            raw.extend_from_slice(&buf[..n]);
            assert!(raw.len() <= 64 * 1024, "request headers too large");
        };

        let header_text = String::from_utf8_lossy(&raw[..header_end]);
        let content_length: usize = header_text
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                if k.eq_ignore_ascii_case("content-length") {
                    v.trim().parse::<usize>().ok()
                } else {
                    None
                }
            })
            .unwrap_or(0);

        while raw.len() < header_end + content_length {
            let n = stream.read(&mut buf).expect("read request body");
            if n == 0 {
                break;
            }
            raw.extend_from_slice(&buf[..n]);
            assert!(raw.len() <= 128 * 1024, "request too large");
        }
        String::from_utf8_lossy(&raw).into_owned()
    }

    fn test_python_bin() -> PathBuf {
        if Path::new("/usr/bin/python3").is_file() {
            PathBuf::from("/usr/bin/python3")
        } else {
            PathBuf::from("python3")
        }
    }

    #[test]
    fn generates_unique_256_bit_hex_tokens() {
        let t1 = generate_desktop_token().expect("token 1");
        let t2 = generate_desktop_token().expect("token 2");
        assert_eq!(t1.len(), 64);
        assert_eq!(t2.len(), 64);
        assert_ne!(t1, t2);
        assert!(t1.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[test]
    fn secret_token_debug_never_exposes_raw_value() {
        let raw = generate_desktop_token().expect("token");
        let secret = SecretToken::new(raw.clone());
        let rendered = format!("{secret:?}");
        assert_eq!(rendered, "SecretToken(***)");
        assert!(!rendered.contains(&raw));
    }

    #[test]
    fn sanitizes_active_token_and_auth_headers_from_logs() {
        let tok = generate_desktop_token().expect("token");
        assert_eq!(
            sanitize_log_line(&format!("raw {tok} leak"), Some(&tok)),
            "raw *** leak"
        );
        let synthetic = "a".repeat(16);
        assert_eq!(
            sanitize_log_line(&format!("ASSEMBLY_TOKEN={synthetic} ok"), None),
            "ASSEMBLY_TOKEN=*** ok"
        );
        assert_eq!(
            sanitize_log_line("X-Assembly-Token: mytokenvalue\n", None),
            "X-Assembly-Token: ***\n"
        );
        assert_eq!(
            sanitize_log_line("Authorization: Bearer topsecretvalue", None),
            "Authorization: Bearer ***"
        );
    }

    #[test]
    fn identifier_validation_blocks_path_traversal_and_crlf() {
        assert!(validate_identifier("exec_123-abc", "execution_id").is_ok());
        assert!(validate_identifier("../shutdown", "execution_id").is_err());
        assert!(validate_identifier("foo/bar", "provider").is_err());
        assert!(validate_identifier("foo?token=1", "provider").is_err());
        assert!(validate_identifier("foo\r\nX-Injected: 1", "provider").is_err());
        assert!(validate_identifier("", "provider").is_err());
    }

    #[test]
    fn loopback_request_rejects_traversal_and_scheme_injection() {
        assert!(loopback_http_request(
            1,
            "GET",
            "http://evil.example/",
            None,
            None,
            Duration::from_secs(1)
        )
        .is_err());
        assert!(loopback_http_request(
            1,
            "GET",
            "/api/../shutdown",
            None,
            None,
            Duration::from_secs(1)
        )
        .is_err());
        assert!(loopback_http_request(
            1,
            "GET",
            "/api/catalog\r\nEvil: 1",
            None,
            None,
            Duration::from_secs(1)
        )
        .is_err());
    }

    fn serve_authenticated_keepalive_connection(stream: &mut TcpStream, token: &str) -> String {
        let health_req = read_http_request(stream);
        assert!(
            health_req.starts_with("GET /health HTTP/1.1"),
            "expected keep-alive /health peer verification, got: {health_req}"
        );
        assert!(
            !health_req.to_ascii_lowercase().contains("x-assembly-token"),
            "master token must not be sent during /health handshake"
        );
        let nonce = health_req
            .lines()
            .find_map(|line| {
                let (k, v) = line.split_once(':')?;
                if k.eq_ignore_ascii_case("x-assembly-challenge") {
                    Some(v.trim().to_string())
                } else {
                    None
                }
            })
            .expect("X-Assembly-Challenge header");
        let proof = hmac_sha256_hex(
            token.as_bytes(),
            format!("{DESKTOP_IDENTITY_DOMAIN}:{nonce}").as_bytes(),
        );
        let health_body = br#"{"status":"healthy"}"#;
        let health_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\nX-Assembly-Identity: {}\r\n\r\n",
            health_body.len(),
            proof
        );
        stream.write_all(health_resp.as_bytes()).expect("write health headers");
        stream.write_all(health_body).expect("write health body");
        stream.flush().expect("flush health");

        read_http_request(stream)
    }

    #[test]
    fn execute_operation_attaches_master_token_preserves_catalog_docs_and_shutdown_revokes() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("addr").port();
        let expected_token = generate_desktop_token().expect("token");
        let expected_clone = expected_token.clone();

        let server = std::thread::spawn(move || {
            let mut seen_paths = Vec::new();
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().expect("accept");
                let req = serve_authenticated_keepalive_connection(&mut stream, &expected_clone);
                let first_line = req.lines().next().unwrap_or("").to_string();
                seen_paths.push(first_line.clone());
                assert!(
                    req.contains(&format!("X-Assembly-Token: {expected_clone}")),
                    "expected master token header in request"
                );
                let body = if first_line.starts_with("GET /api/catalog ") {
                    r#"{"providers":[{"key_steps":["Send Authorization: Bearer example"]}],"families":[]}"#
                } else {
                    r#"{"detail":"Shutting down"}"#
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(resp.as_bytes()).expect("write");
            }
            seen_paths
        });

        let manager = SidecarManager::new();
        manager.configure_for_test(port, expected_token.clone());

        let resp = manager
            .execute_operation(DesktopOperation::Catalog)
            .expect("catalog call");
        assert_eq!(resp.status, 200);
        assert!(resp.body.contains("Send Authorization: Bearer example"));
        assert!(!resp.body.contains(&expected_token));

        manager.shutdown();
        assert!(!manager.info().running);
        assert!(manager.info().port.is_none());

        // Post-shutdown calls must fail closed.
        let after_shutdown = manager.execute_operation(DesktopOperation::Catalog);
        assert!(after_shutdown.is_err());

        let paths = server.join().expect("server thread");
        assert_eq!(paths.len(), 2);
        assert!(paths[0].starts_with("GET /api/catalog "));
        assert!(paths[1].starts_with("POST /shutdown "));
    }

    #[test]
    fn mint_ws_ticket_never_exposes_master_token_even_on_error() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("addr").port();
        let master_token = generate_desktop_token().expect("token");
        let master_clone = master_token.clone();

        let server = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().expect("accept");
                let req = serve_authenticated_keepalive_connection(&mut stream, &master_clone);
                assert!(req.contains("POST /api/desktop/tickets HTTP/1.1"));
                assert!(req.contains(&format!("X-Assembly-Token: {master_clone}")));
                let (status_line, body) = if idx == 0 {
                    (
                        "HTTP/1.1 200 OK",
                        r#"{"ticket":"scoped-ws-ticket-0000000000000000","expires_in":30,"scope":"execution_ws"}"#
                            .to_string(),
                    )
                } else {
                    // Simulate a misbehaving server echoing the master token back.
                    (
                        "HTTP/1.1 200 OK",
                        format!(
                            r#"{{"ticket":"{}","expires_in":30,"scope":"run_stream"}}"#,
                            master_clone
                        ),
                    )
                };
                let resp = format!(
                    "{status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(resp.as_bytes()).expect("write");
            }
        });

        let manager = SidecarManager::new();
        manager.configure_for_test(port, master_token.clone());

        let ws_ticket = manager.mint_ws_ticket("exec_42").expect("ws ticket");
        assert_eq!(ws_ticket.ticket, "scoped-ws-ticket-0000000000000000");
        assert_eq!(ws_ticket.api_url, format!("http://127.0.0.1:{port}"));
        assert_ne!(ws_ticket.ticket, master_token);

        // If backend ever echoed master token as a ticket, Rust rejects it.
        let rejected = manager.mint_run_ticket();
        assert!(rejected.is_err());
        assert!(!rejected.unwrap_err().contains(&master_token));

        server.join().expect("server thread");
    }

    #[test]
    fn sidecar_spawn_delivers_token_via_stdin_coalesces_starts_and_recovers_after_exit() {
        let manager = Arc::new(SidecarManager::new());
        let script = r#"
import hashlib, hmac, http.server, os, socketserver, sys, threading, time
token = sys.stdin.readline().strip()
assert len(token) == 64, "bad token length"
assert token not in " ".join(sys.argv)
assert token not in "\n".join(f"{k}={v}" for k, v in os.environ.items())

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, format, *args): pass
    def do_GET(self):
        if self.path == "/health":
            body = b'{"status":"healthy"}'
            self.send_response(200)
            nonce = self.headers.get("X-Assembly-Challenge", "").strip()
            if nonce:
                proof = hmac.new(token.encode("utf-8"), f"assembly-desktop-identity-v1:{nonce}".encode("utf-8"), hashlib.sha256).hexdigest()
                self.send_header("X-Assembly-Identity", proof)
        elif self.path == "/api/catalog" and self.headers.get("X-Assembly-Token") == token:
            body = b'{"providers":[],"families":[]}'
            self.send_response(200)
        else:
            body = b'{"detail":"Unauthorized"}'
            self.send_response(401)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        if self.path == "/shutdown" and self.headers.get("X-Assembly-Token") == token:
            body = b'{"detail":"Shutting down"}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            threading.Thread(target=self.server.shutdown, daemon=True).start()
        else:
            self.send_response(401)
            self.end_headers()

server = socketserver.TCPServer(("127.0.0.1", 0), Handler)
port = server.server_address[1]
print(f"ASSEMBLY_PORT={port}", flush=True)
time.sleep(0.15)
server.serve_forever()
"#;
        let python = test_python_bin();
        let mgr1 = Arc::clone(&manager);
        let mgr2 = Arc::clone(&manager);
        let py1 = python.clone();
        let py2 = python.clone();
        let script1 = script.to_string();
        let script2 = script.to_string();

        // Two concurrent start calls must coalesce onto the same launch.
        let t1 = std::thread::spawn(move || {
            mgr1.start_with_command(
                &py1,
                &["-u", "-c", &script1],
                Duration::from_secs(5),
                Duration::from_secs(5),
            )
        });
        let t2 = std::thread::spawn(move || {
            mgr2.start_with_command(
                &py2,
                &["-u", "-c", &script2],
                Duration::from_secs(5),
                Duration::from_secs(5),
            )
        });

        let info1 = t1.join().expect("thread 1").expect("start 1");
        let info2 = t2.join().expect("thread 2").expect("start 2");
        assert!(info1.running);
        assert_eq!(info1.port, info2.port);

        let logs = manager.sanitized_logs();
        assert!(logs.contains("ASSEMBLY_PORT="));
        assert!(!logs.contains("ASSEMBLY_TOKEN="));

        let resp = manager
            .execute_operation(DesktopOperation::Catalog)
            .expect("authenticated catalog");
        assert_eq!(resp.status, 200);

        manager.shutdown();
        assert!(!manager.info().running);
    }

    #[test]
    fn shutdown_cancels_pending_startup_and_allows_subsequent_start() {
        let manager = Arc::new(SidecarManager::new());
        // Child reads stdin and sleeps without printing ASSEMBLY_PORT so startup stays in Starting.
        let slow_script = "import sys, time; sys.stdin.readline(); time.sleep(10)";
        let python = test_python_bin();

        let mgr_start = Arc::clone(&manager);
        let py_start = python.clone();
        let start_handle = std::thread::spawn(move || {
            mgr_start.start_with_command(
                &py_start,
                &["-u", "-c", slow_script],
                Duration::from_secs(5),
                Duration::from_secs(5),
            )
        });

        // Wait until manager enters Starting.
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            let guard = manager.state.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(guard.lifecycle, Lifecycle::Starting { .. }) {
                break;
            }
            drop(guard);
            std::thread::sleep(Duration::from_millis(10));
        }

        // Shutdown must cancel the pending startup and reap its child before returning.
        manager.shutdown();
        let start_result = start_handle.join().expect("start join");
        assert!(start_result.is_err());
        assert!(!manager.info().running);

        // A later explicit start must still succeed cleanly.
        let ready_script = r#"
import hashlib, hmac, http.server, socketserver, sys, threading
token = sys.stdin.readline().strip()
class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_GET(self):
        self.send_response(200)
        nonce = self.headers.get("X-Assembly-Challenge", "").strip()
        if nonce:
            proof = hmac.new(token.encode("utf-8"), f"assembly-desktop-identity-v1:{nonce}".encode("utf-8"), hashlib.sha256).hexdigest()
            self.send_header("X-Assembly-Identity", proof)
        self.send_header("Content-Length", "2"); self.end_headers(); self.wfile.write(b"{}")
    def do_POST(self):
        if self.headers.get("X-Assembly-Token") == token:
            self.send_response(200); self.send_header("Content-Length", "2"); self.end_headers(); self.wfile.write(b"{}")
            threading.Thread(target=self.server.shutdown, daemon=True).start()
        else:
            self.send_response(401); self.end_headers()
s = socketserver.TCPServer(("127.0.0.1", 0), H)
print(f"ASSEMBLY_PORT={s.server_address[1]}", flush=True)
s.serve_forever()
"#;
        let restarted = manager
            .start_with_command(
                &python,
                &["-u", "-c", ready_script],
                Duration::from_secs(5),
                Duration::from_secs(5),
            )
            .expect("restart after cancelled startup");
        assert!(restarted.running);
        manager.shutdown();
        assert!(!manager.info().running);
    }

    #[test]
    fn decode_chunked_body_rejects_overflow_and_malformed_terminators() {
        let valid = decode_chunked_body(b"5\r\nhello\r\n0\r\n\r\n").expect("valid chunked");
        assert_eq!(valid, b"hello");

        assert!(decode_chunked_body(b"ffffffffffffffff\r\nhello\r\n0\r\n\r\n").is_err());
        assert!(decode_chunked_body(b"fffffffffffffffe\r\nhello\r\n0\r\n\r\n").is_err());
        assert!(decode_chunked_body(b"5\r\nhel").is_err());
        assert!(decode_chunked_body(b"5\r\nhelloXX0\r\n\r\n").is_err());
        assert!(decode_chunked_body(b"5\r\nhello\r\n0\r\n").is_err());
    }

    #[test]
    fn loopback_request_enforces_overall_deadline_against_slow_drip_server() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().expect("addr").port();

        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let _ = read_http_request(&mut stream);
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n");
            for _ in 0..30 {
                if stream.write_all(b"x").is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        });

        let started = Instant::now();
        let result = loopback_http_request(
            port,
            "GET",
            "/health",
            None,
            None,
            Duration::from_millis(250),
        );
        let elapsed = started.elapsed();

        assert!(result.is_err(), "expected slow drip to exceed overall deadline");
        assert!(
            elapsed < Duration::from_secs(1),
            "overall deadline took too long: {elapsed:?}"
        );
        let _ = server.join();
    }

    #[test]
    fn startup_rejects_unverified_listener_without_sending_master_token() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind impostor");
        let impostor_port = listener.local_addr().expect("addr").port();
        let saw_token = Arc::new(AtomicBool::new(false));
        let saw_token_srv = Arc::clone(&saw_token);
        let stop_srv = Arc::new(AtomicBool::new(false));
        let stop_srv_flag = Arc::clone(&stop_srv);
        listener.set_nonblocking(true).expect("nonblocking");

        let impostor = std::thread::spawn(move || {
            while !stop_srv_flag.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let req = read_http_request(&mut stream);
                        if req.to_ascii_lowercase().contains("x-assembly-token") {
                            saw_token_srv.store(true, Ordering::SeqCst);
                        }
                        let body = br#"{"status":"healthy"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.write_all(body);
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(15));
                    }
                    Err(_) => break,
                }
            }
        });

        let manager = Arc::new(SidecarManager::new());
        let python = test_python_bin();
        let fake_script = format!(
            "import sys, time; sys.stdin.readline(); print('ASSEMBLY_PORT={impostor_port}', flush=True); time.sleep(5)"
        );

        let res = manager.start_with_command(
            &python,
            &["-u", "-c", &fake_script],
            Duration::from_secs(3),
            Duration::from_millis(450),
        );

        stop_srv.store(true, Ordering::Relaxed);
        let _ = impostor.join();

        assert!(res.is_err(), "unverified /health must be rejected");
        assert!(!manager.info().running);
        assert!(
            !saw_token.load(Ordering::SeqCst),
            "master token must never be sent to an unverified listener"
        );
    }

    #[test]
    fn authenticated_request_rejects_impostor_without_sending_token_or_body() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind impostor");
        let port = listener.local_addr().expect("addr").port();
        let master_token = generate_desktop_token().expect("token");
        let master_clone = master_token.clone();

        let server = std::thread::spawn(move || {
            let mut captured = Vec::new();
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().expect("accept");
                let req = read_http_request(&mut stream);
                captured.push(req);
                let body = br#"{"status":"healthy"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.write_all(body);
            }
            captured
        });

        let manager = SidecarManager::new();
        manager.configure_for_test(port, master_token.clone());

        let sensitive_payload = "sk-test-payload-never-send";
        let op_err = manager
            .execute_operation(DesktopOperation::KeysTest {
                body: serde_json::json!({ "provider": "openai", "key": sensitive_payload }),
            })
            .expect_err("unverified peer must fail execute_operation");
        assert!(op_err.contains("verification failed"));

        let ticket_err = manager
            .mint_run_ticket()
            .expect_err("unverified peer must fail mint_run_ticket");
        assert!(ticket_err.contains("verification failed"));

        let captured = server.join().expect("server thread");
        assert_eq!(captured.len(), 2);
        for req in captured {
            assert!(req.starts_with("GET /health HTTP/1.1"));
            assert!(!req.to_ascii_lowercase().contains("x-assembly-token"));
            assert!(!req.contains(&master_clone));
            assert!(!req.contains(sensitive_payload));
        }
    }

    #[cfg(unix)]
    #[test]
    fn shutdown_cancels_pending_startup_reaps_process_tree_and_allows_cleanup() {
        let manager = Arc::new(SidecarManager::new());
        let python = test_python_bin();
        let unique = format!(
            "assembly-tree-test-{}-{}",
            std::process::id(),
            Instant::now().elapsed().as_nanos()
        );
        let marker_dir = std::env::temp_dir().join(unique);
        let pid_file = marker_dir.join("child.pid");
        let dir_str = marker_dir.to_string_lossy().replace('\\', "\\\\");
        let pid_str = pid_file.to_string_lossy().replace('\\', "\\\\");

        let parent_script = format!(
            r#"
import os, shutil, signal, subprocess, sys, time
sys.stdin.readline()
os.makedirs("{dir_str}", exist_ok=True)
child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"])

def _cleanup(signum, frame):
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=1)
        except Exception:
            child.kill()
            child.wait()
    shutil.rmtree("{dir_str}", ignore_errors=True)
    sys.exit(0)

signal.signal(signal.SIGTERM, _cleanup)
signal.signal(signal.SIGINT, _cleanup)
with open("{pid_str}.tmp", "w", encoding="utf-8") as fh:
    fh.write(str(child.pid))
os.replace("{pid_str}.tmp", "{pid_str}")
while True:
    time.sleep(0.2)
"#
        );

        let mgr_start = Arc::clone(&manager);
        let py_start = python.clone();
        let start_handle = std::thread::spawn(move || {
            mgr_start.start_with_command(
                &py_start,
                &["-u", "-c", &parent_script],
                Duration::from_secs(5),
                Duration::from_secs(5),
            )
        });

        let wait_deadline = Instant::now() + Duration::from_secs(3);
        let grandchild_pid: libc::pid_t = loop {
            if let Ok(raw) = std::fs::read_to_string(&pid_file) {
                if let Ok(parsed) = raw.trim().parse::<libc::pid_t>() {
                    break parsed;
                }
            }
            assert!(
                Instant::now() < wait_deadline,
                "timed out waiting for child process tree fixture"
            );
            std::thread::sleep(Duration::from_millis(20));
        };

        manager.shutdown();
        let start_res = start_handle.join().expect("start join");
        assert!(start_res.is_err());
        assert!(!manager.info().running);

        // Grandchild must be reaped and parent cleanup must have removed the temp dir.
        let alive = unsafe { libc::kill(grandchild_pid, 0) } == 0;
        let dir_still_exists = marker_dir.exists();
        let _ = std::fs::remove_dir_all(&marker_dir);
        assert!(!alive, "grandchild process {grandchild_pid} survived shutdown");
        assert!(!dir_still_exists, "temp dir should be cleaned up on SIGTERM");
    }

    #[cfg(unix)]
    struct BootloaderFixture {
        marker_dir: PathBuf,
        bootloader_pid: libc::pid_t,
        worker_pid: libc::pid_t,
        exit_bootloader_flag: PathBuf,
        crash_worker_flag: PathBuf,
        http_shutdown_marker: PathBuf,
        bootloader_exit_rx: std::sync::mpsc::Receiver<()>,
        worker_exit_rx: std::sync::mpsc::Receiver<()>,
    }

    #[cfg(unix)]
    impl BootloaderFixture {
        fn wait_bootloader_exited(&self, timeout: Duration) {
            self.bootloader_exit_rx
                .recv_timeout(timeout)
                .expect("bootloader process should exit and close its exit-observer socket");
        }

        fn wait_worker_exited(&self, timeout: Duration) {
            self.worker_exit_rx
                .recv_timeout(timeout)
                .expect("worker process should exit and close its exit-observer socket");
        }
    }

    #[cfg(unix)]
    impl Drop for BootloaderFixture {
        fn drop(&mut self) {
            if self.worker_pid > 0 {
                unsafe {
                    libc::kill(self.worker_pid, libc::SIGKILL);
                }
            }
            if self.bootloader_pid > 0 {
                unsafe {
                    libc::kill(self.bootloader_pid, libc::SIGKILL);
                }
            }
            let _ = std::fs::remove_dir_all(&self.marker_dir);
        }
    }

    #[cfg(unix)]
    fn start_bootloader_and_worker_fixture(
        manager: &Arc<SidecarManager>,
        name: &str,
        allow_http_shutdown: bool,
        ignore_sigterm: bool,
        exit_during_startup: bool,
    ) -> (BackendInfo, BootloaderFixture) {
        use std::io::{BufRead, BufReader, Read};
        use std::os::unix::net::UnixListener;

        let unique = format!(
            "asm-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let marker_dir = std::env::temp_dir().join(unique);
        std::fs::create_dir_all(&marker_dir).expect("create marker dir");

        let sock_path = marker_dir.join("exit.sock");
        let listener = UnixListener::bind(&sock_path).expect("bind exit observer socket");
        let (boot_tx, bootloader_exit_rx) = std::sync::mpsc::channel();
        let (worker_tx, worker_exit_rx) = std::sync::mpsc::channel();
        let (boot_seen_tx, boot_seen_rx) = std::sync::mpsc::channel();
        let (worker_seen_tx, worker_seen_rx) = std::sync::mpsc::channel();

        std::thread::spawn(move || {
            for _ in 0..2 {
                let Ok((stream, _)) = listener.accept() else {
                    break;
                };
                let b_tx = boot_tx.clone();
                let w_tx = worker_tx.clone();
                let bs_tx = boot_seen_tx.clone();
                let ws_tx = worker_seen_tx.clone();
                std::thread::spawn(move || {
                    let mut reader = BufReader::new(stream);
                    let mut role = String::new();
                    if reader.read_line(&mut role).is_ok() {
                        let role = role.trim();
                        if role == "bootloader" {
                            let _ = bs_tx.send(());
                        } else if role == "worker" {
                            let _ = ws_tx.send(());
                        }
                        let mut buf = [0u8; 64];
                        while matches!(reader.read(&mut buf), Ok(n) if n > 0) {}
                        if role == "bootloader" {
                            let _ = b_tx.send(());
                        } else if role == "worker" {
                            let _ = w_tx.send(());
                        }
                    }
                });
            }
        });

        let dir_str = marker_dir.to_string_lossy().replace('\\', "\\\\");
        let sock_str = sock_path.to_string_lossy().replace('\\', "\\\\");
        let bootloader_pid_file = marker_dir.join("bootloader.pid");
        let worker_pid_file = marker_dir.join("worker.pid");
        let exit_bootloader_flag = marker_dir.join("exit_bootloader");
        let crash_worker_flag = marker_dir.join("crash_worker");
        let http_shutdown_marker = marker_dir.join("http_shutdown");
        let allow_flag = if allow_http_shutdown { "True" } else { "False" };
        let ignore_term_flag = if ignore_sigterm { "True" } else { "False" };
        let startup_delay = if exit_during_startup { "0.15" } else { "0.0" };
        let exit_immediately = if exit_during_startup { "True" } else { "False" };

        let worker_script = format!(
            r#"
import hashlib, hmac, http.server, os, shutil, signal, socket, socketserver, sys, threading, time
token = sys.stdin.readline().strip()
allow_http_shutdown = {allow_flag}

_exit_watch = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
_exit_watch.connect("{sock_str}")
_exit_watch.sendall(b"worker\n")

if {ignore_term_flag}:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
else:
    def _on_term(signum, frame):
        shutil.rmtree("{dir_str}", ignore_errors=True)
        os._exit(0)
    signal.signal(signal.SIGTERM, _on_term)

class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == "/health":
            body = b'{{"status":"healthy"}}'
            self.send_response(200)
            nonce = self.headers.get("X-Assembly-Challenge", "").strip()
            if nonce:
                proof = hmac.new(token.encode("utf-8"), f"assembly-desktop-identity-v1:{{nonce}}".encode("utf-8"), hashlib.sha256).hexdigest()
                self.send_header("X-Assembly-Identity", proof)
        elif self.path == "/api/catalog" and self.headers.get("X-Assembly-Token") == token:
            body = b'{{"providers":[],"families":[]}}'
            self.send_response(200)
        else:
            body = b'{{"detail":"Unauthorized"}}'
            self.send_response(401)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def do_POST(self):
        if self.path == "/shutdown" and self.headers.get("X-Assembly-Token") == token:
            if allow_http_shutdown:
                with open("{dir_str}/http_shutdown", "w", encoding="utf-8") as fh:
                    fh.write("ok")
                body = b'{{"detail":"Shutting down"}}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                threading.Thread(target=self.server.shutdown, daemon=True).start()
            else:
                body = b'{{"detail":"Refusing HTTP shutdown"}}'
                self.send_response(500)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        else:
            self.send_response(401)
            self.end_headers()

server = socketserver.TCPServer(("127.0.0.1", 0), Handler)
port = server.server_address[1]
with open("{dir_str}/worker.port.tmp", "w", encoding="utf-8") as fh:
    fh.write(str(port))
os.replace("{dir_str}/worker.port.tmp", "{dir_str}/worker.port")
with open("{dir_str}/worker.pid.tmp", "w", encoding="utf-8") as fh:
    fh.write(str(os.getpid()))
os.replace("{dir_str}/worker.pid.tmp", "{dir_str}/worker.pid")
def _watch_crash():
    while not os.path.exists("{dir_str}/crash_worker"):
        time.sleep(0.02)
    server.server_close()
    os._exit(1)
threading.Thread(target=_watch_crash, daemon=True).start()
if {startup_delay} > 0:
    time.sleep({startup_delay})
server.serve_forever()
"#
        );

        let bootloader_script = format!(
            r#"
import os, socket, subprocess, sys, time
token = sys.stdin.readline().strip()
_exit_watch = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
_exit_watch.connect("{sock_str}")
_exit_watch.sendall(b"bootloader\n")
with open("{dir_str}/bootloader.pid.tmp", "w", encoding="utf-8") as fh:
    fh.write(str(os.getpid()))
os.replace("{dir_str}/bootloader.pid.tmp", "{dir_str}/bootloader.pid")
worker = subprocess.Popen(
    [sys.executable, "-u", "-c", {worker_script:?}],
    stdin=subprocess.PIPE,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
worker.stdin.write((token + "\n").encode("utf-8"))
worker.stdin.flush()
worker.stdin.close()
while not os.path.exists("{dir_str}/worker.port"):
    time.sleep(0.01)
with open("{dir_str}/worker.port", "r", encoding="utf-8") as fh:
    port = fh.read().strip()
print(f"ASSEMBLY_PORT={{port}}", flush=True)
if not {exit_immediately}:
    while not os.path.exists("{dir_str}/exit_bootloader"):
        time.sleep(0.02)
sys.stdout.close()
sys.stderr.close()
os._exit(0)
"#
        );

        let python = test_python_bin();
        let info = manager
            .start_with_command(
                &python,
                &["-u", "-c", &bootloader_script],
                Duration::from_secs(5),
                Duration::from_secs(5),
            )
            .expect("start bootloader+worker fixture");

        boot_seen_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("bootloader exit-observer registered");
        worker_seen_rx
            .recv_timeout(Duration::from_secs(3))
            .expect("worker exit-observer registered");

        let wait_pid = |path: &Path| -> libc::pid_t {
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                if let Ok(raw) = std::fs::read_to_string(path) {
                    if let Ok(pid) = raw.trim().parse::<libc::pid_t>() {
                        return pid;
                    }
                }
                assert!(Instant::now() < deadline, "timed out reading {}", path.display());
                std::thread::sleep(Duration::from_millis(10));
            }
        };

        let bootloader_pid = wait_pid(&bootloader_pid_file);
        let worker_pid = wait_pid(&worker_pid_file);
        let fixture = BootloaderFixture {
            marker_dir,
            bootloader_pid,
            worker_pid,
            exit_bootloader_flag,
            crash_worker_flag,
            http_shutdown_marker,
            bootloader_exit_rx,
            worker_exit_rx,
        };
        (info, fixture)
    }

    #[cfg(unix)]
    #[test]
    fn bootloader_exit_while_worker_alive_preserves_running_and_cooperative_shutdown() {
        let manager = Arc::new(SidecarManager::new());
        let (info, fixture) =
            start_bootloader_and_worker_fixture(&manager, "coop-boot-exit", true, false, false);
        assert!(info.running);

        // Trigger bootloader exit (closing stdout/stderr) while worker stays alive in same pgid.
        std::fs::write(&fixture.exit_bootloader_flag, "exit").expect("write exit flag");
        fixture.wait_bootloader_exited(Duration::from_secs(3));
        // Allow stdout/stderr EOF threads to run after bootloader exits.
        std::thread::sleep(Duration::from_millis(50));

        // Readiness invalidation paths must keep Running and retain token/port/pgid ownership.
        let after_bootloader_exit = manager.info();
        assert!(
            after_bootloader_exit.running,
            "bootloader exit alone must not set lifecycle to Stopped while worker is alive"
        );
        assert_eq!(after_bootloader_exit.port, info.port);
        let resp = manager
            .execute_operation(DesktopOperation::Catalog)
            .expect("worker must remain reachable after bootloader exit");
        assert_eq!(resp.status, 200);

        // Cooperative HTTP /shutdown must still run and finish well before the 2s reap fallback.
        let shutdown_started = Instant::now();
        manager.shutdown();
        let shutdown_elapsed = shutdown_started.elapsed();
        assert!(!manager.info().running);
        assert!(
            fixture.http_shutdown_marker.exists(),
            "cooperative HTTP /shutdown should be sent to surviving worker"
        );
        assert!(
            shutdown_elapsed < Duration::from_millis(1500),
            "cooperative shutdown took too long ({shutdown_elapsed:?}); should not wait for reap fallback"
        );

        fixture.wait_worker_exited(Duration::from_secs(2));
    }

    #[cfg(unix)]
    #[test]
    fn bootloader_exit_while_worker_alive_still_reaps_unresponsive_worker_on_shutdown() {
        let manager = Arc::new(SidecarManager::new());
        let (info, fixture) =
            start_bootloader_and_worker_fixture(&manager, "reap-boot-exit", false, false, false);
        assert!(info.running);

        std::fs::write(&fixture.exit_bootloader_flag, "exit").expect("write exit flag");
        fixture.wait_bootloader_exited(Duration::from_secs(3));
        std::thread::sleep(Duration::from_millis(50));

        assert!(manager.info().running);

        // Worker refuses HTTP /shutdown, so shutdown() must retain pgid ownership and reap via SIGTERM.
        manager.shutdown();
        assert!(!manager.info().running);

        fixture.wait_worker_exited(Duration::from_secs(2));
        assert!(
            !fixture.marker_dir.exists(),
            "worker SIGTERM cleanup should remove marker_dir before SIGKILL"
        );
    }

    #[cfg(unix)]
    #[test]
    fn bootloader_exit_while_worker_ignores_sigterm_escalates_to_sigkill_and_confirms_exit() {
        let manager = Arc::new(SidecarManager::new());
        let (info, fixture) =
            start_bootloader_and_worker_fixture(&manager, "kill-boot-exit", false, true, false);
        assert!(info.running);

        std::fs::write(&fixture.exit_bootloader_flag, "exit").expect("write exit flag");
        fixture.wait_bootloader_exited(Duration::from_secs(3));
        std::thread::sleep(Duration::from_millis(50));
        assert!(manager.info().running);

        // Worker refuses HTTP /shutdown AND ignores SIGTERM; shutdown must escalate to SIGKILL
        // while keeping pgid pinned and confirm exit before publishing Stopped.
        manager.shutdown();
        assert!(!manager.info().running);
        fixture.wait_worker_exited(Duration::from_millis(250));
    }

    #[cfg(unix)]
    #[test]
    fn bootloader_exit_during_startup_promotes_to_running_while_worker_alive() {
        let manager = Arc::new(SidecarManager::new());
        let (info, fixture) =
            start_bootloader_and_worker_fixture(&manager, "start-boot-exit", true, false, true);
        assert!(info.running);
        fixture.wait_bootloader_exited(Duration::from_secs(3));

        assert!(manager.info().running);
        let resp = manager
            .execute_operation(DesktopOperation::Catalog)
            .expect("worker must be usable when bootloader exited during startup");
        assert_eq!(resp.status, 200);

        manager.shutdown();
        assert!(!manager.info().running);
        assert!(fixture.http_shutdown_marker.exists());
        fixture.wait_worker_exited(Duration::from_secs(2));
    }

    #[cfg(unix)]
    #[test]
    fn bootloader_exit_followed_by_worker_exit_invalidates_running_and_allows_restart() {
        let manager = Arc::new(SidecarManager::new());
        let (info, fixture) =
            start_bootloader_and_worker_fixture(&manager, "dead-after-boot", true, false, false);
        assert!(info.running);

        std::fs::write(&fixture.exit_bootloader_flag, "exit").expect("write exit flag");
        fixture.wait_bootloader_exited(Duration::from_secs(3));
        assert!(manager.info().running);

        // Crash worker after bootloader already exited; endpoint is now dead even though
        // bootloader remained unreaped as zombie / pgid pinned. info() must invalidate to Stopped.
        std::fs::write(&fixture.crash_worker_flag, "crash").expect("write crash flag");
        fixture.wait_worker_exited(Duration::from_secs(3));

        let after_worker_crash = manager.info();
        assert!(
            !after_worker_crash.running,
            "dead worker after bootloader exit must invalidate Running instead of serving dead port"
        );
        assert!(manager.execute_operation(DesktopOperation::Catalog).is_err());

        // Starting again must spawn a new working backend rather than returning the dead port.
        let (restarted, fixture2) =
            start_bootloader_and_worker_fixture(&manager, "restart-after-dead", true, false, false);
        assert!(restarted.running);
        assert_ne!(restarted.port, info.port);
        let resp = manager
            .execute_operation(DesktopOperation::Catalog)
            .expect("restarted backend should serve catalog");
        assert_eq!(resp.status, 200);

        manager.shutdown();
        fixture2.wait_worker_exited(Duration::from_secs(2));
    }

    #[cfg(unix)]
    #[test]
    fn parse_ps_live_pgrp_descendant_excludes_leader_and_zombies() {
        let leader_only_zombie = "\
  100   100 Z
  101   100 Z+
  200   200 S
";
        assert!(!parse_ps_live_pgrp_descendant(leader_only_zombie, 100, 100));

        let live_descendant = "\
  100   100 Z
  102   100 S
";
        assert!(parse_ps_live_pgrp_descendant(live_descendant, 100, 100));
    }

    #[test]
    fn resolve_sidecar_binary_in_dirs_checks_resource_and_exe_dirs() {
        let temp_root = std::env::temp_dir().join(format!(
            "assembly-sidecar-resolve-{}",
            std::process::id()
        ));
        let resource_dir = temp_root.join("resources");
        let exe_dir = temp_root.join("bin");
        std::fs::create_dir_all(resource_dir.join("binaries")).expect("create resource binaries");
        std::fs::create_dir_all(&exe_dir).expect("create exe dir");

        let sidecar_name = if cfg!(target_os = "windows") {
            "backend.exe"
        } else {
            "backend"
        };
        let resource_sidecar = resource_dir.join("binaries").join(sidecar_name);
        std::fs::write(&resource_sidecar, b"binary").expect("write mock sidecar");

        let resolved =
            resolve_sidecar_binary_in_dirs(&[resource_dir.clone(), exe_dir.clone()])
                .expect("should resolve sidecar from resource dir");
        assert_eq!(resolved, resource_sidecar);

        let _ = std::fs::remove_dir_all(&temp_root);
    }
}
