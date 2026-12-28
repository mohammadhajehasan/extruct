#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, OpenOptions};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

struct BackendProcess(Mutex<Option<Child>>);

/// اختيار منفذ محلي حر على 127.0.0.1 كي لا يتعارض مع أي خدمة أخرى.
fn pick_free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(8000)
}

/// تحديد مكان ملف خدمة الاستخراج (py-extractor.exe):
/// 1) متغير البيئة EXTRACTOR_BACKEND_EXE (تشخيص/تطوير)
/// 2) مجلد الموارد بجانب التطبيق: <resource_dir>/py-extractor/py-extractor.exe
/// 3) مسار التطوير داخل المستودع
fn resolve_backend_exe(app: &tauri::App) -> Option<PathBuf> {
    if let Ok(p) = std::env::var("EXTRACTOR_BACKEND_EXE") {
        let p = PathBuf::from(p);
        if p.is_file() {
            return Some(p);
        }
    }

    if let Ok(res) = app.path().resource_dir() {
        let cand = res.join("py-extractor").join("py-extractor.exe");
        if cand.is_file() {
            return Some(cand);
        }
    }

    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("mini-services")
        .join("py-extractor")
        .join("dist")
        .join("py-extractor")
        .join("py-extractor.exe");
    if dev.is_file() {
        return Some(dev);
    }

    None
}

fn spawn_backend(app: &tauri::App, port: u16) -> Option<Child> {
    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("al-mustakhrij"))
        .join("data");
    let _ = fs::create_dir_all(&data_dir);

    let log_path = data_dir.join("backend.log");
    let _ = fs::write(
        &log_path,
        format!("[tauri] starting py-extractor on 127.0.0.1:{port}\n"),
    );

    let exe = resolve_backend_exe(app)?;

    // فتح السجل بوضع الإلحاق حتى لا يُمحى سطر البداية عند إعادة التوجيه
    let (stdout, stderr) = match OpenOptions::new().create(true).append(true).open(&log_path) {
        Ok(f) => {
            let clone = f.try_clone().ok();
            (
                Stdio::from(f),
                clone.map(Stdio::from).unwrap_or_else(Stdio::null),
            )
        }
        Err(_) => (Stdio::null(), Stdio::null()),
    };

    let mut cmd = Command::new(&exe);
    cmd.env("EXTRACTOR_HOST", "127.0.0.1")
        .env("EXTRACTOR_PORT", port.to_string())
        .env("EXTRACTOR_DATA_DIR", &data_dir)
        .env("EXTRACTOR_PARENT_WATCHDOG", "1")
        .env("EXTRACTOR_DESKTOP", "1")
        .stdin(Stdio::null())
        .stdout(stdout)
        .stderr(stderr);

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd.spawn().ok()
}

/// الانتظار حتى تفتح الخدمة منفذها أو يخرج العملية أو تنتهي المهلة.
fn wait_until_ready(port: u16, backend: &Arc<BackendProcess>, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    while Instant::now() < deadline {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok() {
            return;
        }
        if let Ok(mut guard) = backend.0.lock() {
            if let Some(child) = guard.as_mut() {
                if let Ok(Some(_)) = child.try_wait() {
                    // الخدمة خرجت مبكراً (ملف ناقص/خطأ إقلاع) — لا داعي لانتظار المهلة
                    return;
                }
            }
        }
        std::thread::sleep(Duration::from_millis(120));
    }
}

/// تثبيت تحديث سطح المكتب: يشغّل ملف المثبّت (وضع صامت /S) ثم يغلق التطبيق
/// بعد لحظة كي يتمكن المثبّت من استبدال ملفات البرنامج.
#[tauri::command]
fn install_update(app: tauri::AppHandle, installer_path: String) -> Result<(), String> {
    let path = PathBuf::from(&installer_path);
    let is_exe = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("exe"))
        .unwrap_or(false);
    if !path.is_file() || !is_exe {
        return Err("ملف التحديث غير موجود أو غير صالح".into());
    }
    Command::new(&path)
        .arg("/S")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("تعذر تشغيل مثبّت التحديث: {e}"))?;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(1200));
        app.exit(0);
    });
    Ok(())
}

fn main() {
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![install_update])
        .setup(|app| {
            let port = pick_free_port();
            let child = spawn_backend(app, port);
            let has_backend = child.is_some();
            let backend = Arc::new(BackendProcess(Mutex::new(child)));
            app.manage(backend.clone());

            let script = format!(
                "window.__EXTRACTOR_BACKEND_URL__ = 'http://127.0.0.1:{port}/api';"
            );

            let handle = app.handle().clone();
            // نُنشئ النافذة بعد جاهزية الخدمة كي ينجح أول فحص صحة من الواجهة مباشرة.
            std::thread::spawn(move || {
                if has_backend {
                    wait_until_ready(port, &backend, Duration::from_secs(30));
                }

                let builder =
                    WebviewWindowBuilder::new(&handle, "main", WebviewUrl::App("index.html".into()))
                        .title("المستخرج الأسطوري v7.2.4")
                        .inner_size(1400.0, 900.0)
                        .min_inner_size(1024.0, 700.0)
                        .resizable(true)
                        .center()
                        .visible(false)
                        .disable_drag_drop_handler()
                        .initialization_script(script);

                if let Ok(window) = builder.build() {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Al-Mustakhrij desktop app");

    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<Arc<BackendProcess>>() {
                if let Ok(mut guard) = state.0.lock() {
                    if let Some(mut child) = guard.take() {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                }
            }
        }
    });
}
