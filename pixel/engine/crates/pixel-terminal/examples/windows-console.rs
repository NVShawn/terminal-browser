#[cfg(windows)]
#[path = "../src/windows_console.rs"]
mod windows_console;

#[cfg(windows)]
fn main() -> std::io::Result<()> {
    use std::io::{Read, Write};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let console = windows_console::Console::enter()?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let mut buf = [0; 1024];
        while let Ok(count) = stdin.read(&mut buf) {
            if count == 0 || tx.send(buf[..count].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut output = std::io::stdout().lock();
    let mut last_size = None;
    write!(output, "\x1b_Ga=q,t=d,f=24,s=1,v=1,i=8272;/wAA\x1b\\")?;
    output.flush()?;
    let deadline = Instant::now() + Duration::from_secs(90);
    while Instant::now() < deadline {
        let size = console.size()?;
        if last_size != Some(size) {
            writeln!(output, "size {}x{}", size.0, size.1)?;
            output.flush()?;
            last_size = Some(size);
        }
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(bytes) => {
                writeln!(output, "input {bytes:02x?}")?;
                output.flush()?;
                if bytes.contains(&b'q') {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn main() {
    eprintln!("This probe requires Windows");
}
