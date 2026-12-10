use std::env;
use std::io::{self, Read, Write};
use std::path::Path;
use std::process::{Command, ExitCode, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[path = "../pixel/engine/crates/pixel-terminal/src/windows_console.rs"]
mod windows_console;

fn console_output(mut stream: impl Read) -> io::Result<()> {
    const APC: &[u8] = b"\x1b_G";
    const END: &[u8] = b"\x1b\\";
    let mut pending = Vec::new();
    let mut chunk = [0; 16384];
    loop {
        let count = stream.read(&mut chunk)?;
        pending.extend_from_slice(&chunk[..count]);
        let mut used = 0;
        while used < pending.len() {
            let bytes = &pending[used..];
            let available = if bytes.starts_with(APC) {
                match bytes[APC.len()..]
                    .windows(END.len())
                    .position(|part| part == END)
                {
                    Some(end) => APC.len() + end + END.len(),
                    None if count > 0 && bytes.len() <= 65536 => break,
                    None => bytes.len(),
                }
            } else if let Some(apc) = bytes.windows(APC.len()).position(|part| part == APC) {
                apc
            } else if count > 0 {
                let suffix = (1..APC.len())
                    .rev()
                    .find(|&n| bytes.ends_with(&APC[..n]))
                    .unwrap_or(0);
                let end = bytes.len() - suffix;
                match std::str::from_utf8(&bytes[..end]) {
                    Err(error) if error.error_len().is_none() => error.valid_up_to(),
                    _ => end,
                }
            } else {
                bytes.len()
            };
            if available == 0 {
                break;
            }
            windows_console::write_output(&String::from_utf8_lossy(&bytes[..available]))?;
            used += available;
        }
        pending.drain(..used);
        if count == 0 {
            return Ok(());
        }
    }
}

fn launch() -> io::Result<i32> {
    let executable = env::current_exe()?;
    let root = executable.parent().and_then(Path::parent).ok_or_else(|| {
        io::Error::other("terminal-browser.exe must be installed in the bundle's bin directory")
    })?;
    let args: Vec<_> = env::args_os().skip(1).collect();
    let console = args
        .first()
        .filter(|arg| *arg == "open" || *arg == "new-tab")
        .and_then(|_| windows_console::Console::enter().ok());
    let mut command = Command::new(root.join("electron").join("pixel.exe"));
    command
        .arg(root.join("cli").join("dist").join("main.js"))
        .args(&args)
        .env("ELECTRON_RUN_AS_NODE", "1")
        .env("TERMINAL_BROWSER_DIST_ROOT", root)
        .env("TERMINAL_BROWSER_LAUNCHER", executable)
        .env_remove("TERMINAL_BROWSER_WIN_CONSOLE")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(console) = &console {
        let (cols, rows) = console.size()?;
        command
            .stdin(Stdio::piped())
            .env("TERMINAL_BROWSER_WIN_CONSOLE", format!("{cols}x{rows}"));
    }
    let mut child = command.spawn()?;
    if let Some(input) = child.stdin.take() {
        let input = Arc::new(Mutex::new(input));
        let keyboard = Arc::clone(&input);
        std::thread::spawn(move || {
            let mut console_input = io::stdin().lock();
            let mut bytes = [0; 4096];
            while let Ok(n) = console_input.read(&mut bytes) {
                if n == 0 || keyboard.lock().unwrap().write_all(&bytes[..n]).is_err() {
                    break;
                }
            }
        });
        std::thread::spawn(move || {
            let mut last = None;
            while let Ok(size) = windows_console::size() {
                if last != Some(size) {
                    let (cols, rows) = size;
                    if write!(input.lock().unwrap(), "\x1b[48;{rows};{cols};0;0t").is_err() {
                        break;
                    }
                    last = Some(size);
                }
                std::thread::sleep(Duration::from_millis(100));
            }
        });
    }
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let console_attached = console.is_some();
    let output = std::thread::spawn(move || {
        if console_attached {
            console_output(stdout)
        } else {
            io::copy(&mut stdout, &mut io::stdout()).map(|_| ())
        }
    });
    let errors = std::thread::spawn(move || io::copy(&mut stderr, &mut io::stderr()));
    let status = child.wait()?;
    let _ = output.join();
    let _ = errors.join();
    Ok(status.code().unwrap_or(1))
}

fn main() -> ExitCode {
    match launch() {
        Ok(code) => std::process::exit(code),
        Err(error) => {
            eprintln!("terminal-browser: {error}");
            ExitCode::FAILURE
        }
    }
}
