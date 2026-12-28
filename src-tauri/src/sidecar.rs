//! Runs the LINE sidecar (a Deno program built on linejs) and talks to it over stdin/stdout,
//! one JSON object per line. Replies are matched to requests by id; lines without an id are
//! events and are forwarded to the UI. Lines sent without an id are notices, which get no reply.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_shell::ShellExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tokio::sync::oneshot;

/// Events pushed by the sidecar: `{"event": "...", "data": ...}`.
pub const EVENT_CHANNEL: &str = "line://event";
/// Lines the sidecar writes to stderr (debug output).
pub const LOG_CHANNEL: &str = "line://log";
/// The sidecar process ended without being asked to.
pub const EXIT_CHANNEL: &str = "line://exit";

/// How long the sidecar gets to hang up a call when the app closes. Without one it exits at once.
const SHUTDOWN_LIMIT: Duration = Duration::from_millis(900);

type Reply = Result<Value, String>;

struct Running {
    child: CommandChild,
    exited: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct Sidecar {
    running: Mutex<Option<Running>>,
    /// Notices waiting to be written.
    notices: OnceLock<mpsc::Sender<Vec<u8>>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    next_id: AtomicU64,
    /// Bumped on every start and stop, so a late exit notice from an old process is ignored.
    generation: AtomicU64,
}

impl Sidecar {
    /// Starts the sidecar unless it is already running.
    pub fn start(&self, app: &AppHandle) -> Result<(), String> {
        let mut slot = self.running.lock().unwrap();
        if slot.is_some() {
            return Ok(());
        }
        let data_dir = app
            .path()
            .app_data_dir()
            .map_err(|e| format!("找不到資料夾：{e}"))?;
        std::fs::create_dir_all(&data_dir).map_err(|e| format!("無法建立資料夾：{e}"))?;
        // Downloaded pictures and files; the UI shows them through the asset protocol,
        // whose scope in tauri.conf.json is $APPCACHE/media.
        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("找不到快取資料夾：{e}"))?;
        std::fs::create_dir_all(cache_dir.join("media"))
            .map_err(|e| format!("無法建立快取資料夾：{e}"))?;

        let mut command = app
            .shell()
            .sidecar("line-sidecar")
            .map_err(|e| format!("找不到 LINE 連線程式：{e}"))?
            .env("LINE_DATA_DIR", &data_dir)
            .env("LINE_CACHE_DIR", &cache_dir);
        for key in ["LINE_DEVICE", "LINE_VERSION", "LINE_LEGY_ENCRYPTED"] {
            if let Ok(value) = std::env::var(key) {
                command = command.env(key, value);
            }
        }

        let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let (mut events, child) = command
            .spawn()
            .map_err(|e| format!("無法啟動 LINE 連線程式：{e}"))?;
        let exited = Arc::new(AtomicBool::new(false));
        *slot = Some(Running {
            child,
            exited: exited.clone(),
        });
        drop(slot);

        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            while let Some(event) = events.recv().await {
                match event {
                    CommandEvent::Stdout(line) => handle_line(&app, &line),
                    CommandEvent::Stderr(line) => {
                        let text = String::from_utf8_lossy(&line);
                        let text = text.trim_end();
                        eprintln!("[sidecar] {text}");
                        let _ = app.emit(LOG_CHANNEL, text);
                    }
                    CommandEvent::Error(err) => eprintln!("[sidecar] {err}"),
                    CommandEvent::Terminated(status) => {
                        eprintln!("[sidecar] exited (code {:?})", status.code);
                        exited.store(true, Ordering::SeqCst);
                        let state = app.state::<Sidecar>();
                        if state.generation.load(Ordering::SeqCst) == generation {
                            state.running.lock().unwrap().take();
                            state.fail_pending("LINE 連線程式已結束");
                            let _ = app.emit(EXIT_CHANNEL, json!({ "code": status.code }));
                        }
                        break;
                    }
                    _ => {}
                }
            }
        });
        Ok(())
    }

    /// Stops the sidecar if it is running; requests still waiting get an error.
    pub fn stop(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        if let Some(running) = self.running.lock().unwrap().take() {
            let _ = running.child.kill();
        }
        self.fail_pending("LINE 連線程式已停止");
    }

    /// Stops the sidecar for good, after giving it a moment to hang up a call: otherwise the
    /// other side would be left listening to nothing, or their phone would go on ringing.
    pub fn shut_down(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        let Some(mut running) = self.running.lock().unwrap().take() else {
            return;
        };
        if running.child.write(b"{\"method\":\"shutdown\"}\n").is_ok() {
            let limit = Instant::now() + SHUTDOWN_LIMIT;
            while !running.exited.load(Ordering::SeqCst) && Instant::now() < limit {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        let _ = running.child.kill();
    }

    /// Sends a notice; it is dropped if the sidecar is not running. A thread of its own writes
    /// them in order, so the UI never waits for the sidecar to read its input.
    pub fn notify(&self, app: &AppHandle, method: &str, params: Value) {
        let mut line = json!({ "method": method, "params": params })
            .to_string()
            .into_bytes();
        line.push(b'\n');
        let queue = self.notices.get_or_init(|| {
            let (queue, waiting) = mpsc::channel::<Vec<u8>>();
            let app = app.clone();
            std::thread::spawn(move || {
                for line in waiting {
                    if let Some(running) = app.state::<Sidecar>().running.lock().unwrap().as_mut() {
                        let _ = running.child.write(&line);
                    }
                }
            });
            queue
        });
        let _ = queue.send(line);
    }

    pub fn restart(&self, app: &AppHandle) -> Result<(), String> {
        self.stop();
        self.start(app)
    }

    /// Sends one request and waits for the matching reply.
    pub async fn request(
        &self,
        app: &AppHandle,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Reply {
        self.start(app)?;
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let mut line = serde_json::to_vec(&json!({ "id": id, "method": method, "params": params }))
            .map_err(|e| e.to_string())?;
        line.push(b'\n');

        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let written = match self.running.lock().unwrap().as_mut() {
            Some(running) => running
                .child
                .write(&line)
                .map_err(|e| format!("無法傳送給 LINE 連線程式：{e}")),
            None => Err("LINE 連線程式沒有在執行".to_string()),
        };
        if let Err(err) = written {
            self.pending.lock().unwrap().remove(&id);
            return Err(err);
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(_)) => Err("LINE 連線程式沒有回應".to_string()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err(format!("{method} 逾時，請再試一次"))
            }
        }
    }

    fn fail_pending(&self, reason: &str) {
        let waiting: Vec<_> = self.pending.lock().unwrap().drain().map(|(_, tx)| tx).collect();
        for tx in waiting {
            let _ = tx.send(Err(reason.to_string()));
        }
    }
}

fn handle_line(app: &AppHandle, line: &[u8]) {
    let text = String::from_utf8_lossy(line);
    let text = text.trim();
    if text.is_empty() {
        return;
    }
    let message: Value = match serde_json::from_str(text) {
        Ok(value) => value,
        Err(err) => {
            let head: String = text.chars().take(200).collect();
            eprintln!("[sidecar] unreadable output ({err}): {head}");
            return;
        }
    };
    if let Some(id) = message.get("id").and_then(Value::as_u64) {
        let waiting = app.state::<Sidecar>().pending.lock().unwrap().remove(&id);
        if let Some(tx) = waiting {
            let reply = if message.get("ok").and_then(Value::as_bool) == Some(true) {
                Ok(message.get("result").cloned().unwrap_or(Value::Null))
            } else {
                Err(message
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("LINE 連線程式發生錯誤")
                    .to_string())
            };
            let _ = tx.send(reply);
        }
    } else if message.get("event").is_some() {
        let _ = app.emit(EVENT_CHANNEL, message);
    }
}
