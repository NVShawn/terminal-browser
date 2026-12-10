use std::env;
use std::io;
use std::path::Path;
use std::process::{Command, ExitCode};

fn launch() -> io::Result<i32> {
    let executable = env::current_exe()?;
    let root = executable.parent().and_then(Path::parent).ok_or_else(|| {
        io::Error::other("terminal-browser.exe must be installed in the bundle's bin directory")
    })?;
    let status = Command::new(root.join("electron").join("pixel.exe"))
        .arg(root.join("cli").join("dist").join("main.js"))
        .args(env::args_os().skip(1))
        .env("ELECTRON_RUN_AS_NODE", "1")
        .env("TERMINAL_BROWSER_DIST_ROOT", root)
        .env("TERMINAL_BROWSER_LAUNCHER", executable)
        .status()?;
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
