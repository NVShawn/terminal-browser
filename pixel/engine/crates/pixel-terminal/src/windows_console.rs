use std::ffi::c_void;
use std::io;
use std::mem::MaybeUninit;

const STD_INPUT_HANDLE: u32 = -10i32 as u32;
const STD_OUTPUT_HANDLE: u32 = -11i32 as u32;
const ENABLE_PROCESSED_INPUT: u32 = 0x0001;
const ENABLE_LINE_INPUT: u32 = 0x0002;
const ENABLE_ECHO_INPUT: u32 = 0x0004;
const ENABLE_QUICK_EDIT_MODE: u32 = 0x0040;
const ENABLE_EXTENDED_FLAGS: u32 = 0x0080;
const ENABLE_VIRTUAL_TERMINAL_INPUT: u32 = 0x0200;
const ENABLE_PROCESSED_OUTPUT: u32 = 0x0001;
const ENABLE_VIRTUAL_TERMINAL_PROCESSING: u32 = 0x0004;

type Handle = *mut c_void;

#[repr(C)]
struct Coord {
    x: i16,
    y: i16,
}

#[repr(C)]
struct Rect {
    left: i16,
    top: i16,
    right: i16,
    bottom: i16,
}

#[repr(C)]
struct ScreenBufferInfo {
    size: Coord,
    cursor: Coord,
    attributes: u16,
    window: Rect,
    max_size: Coord,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetStdHandle(which: u32) -> Handle;
    fn GetConsoleMode(handle: Handle, mode: *mut u32) -> i32;
    fn SetConsoleMode(handle: Handle, mode: u32) -> i32;
    fn GetConsoleScreenBufferInfo(handle: Handle, info: *mut ScreenBufferInfo) -> i32;
    fn WriteConsoleW(
        handle: Handle,
        text: *const u16,
        count: u32,
        written: *mut u32,
        reserved: *mut c_void,
    ) -> i32;
}

struct ConsoleMode {
    which: u32,
    saved: u32,
}

impl ConsoleMode {
    fn acquire(which: u32, configure: impl FnOnce(u32) -> u32) -> io::Result<Self> {
        let handle = unsafe { GetStdHandle(which) };
        let mut saved = 0;
        if unsafe { GetConsoleMode(handle, &mut saved) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if unsafe { SetConsoleMode(handle, configure(saved)) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Self { which, saved })
    }
}

impl Drop for ConsoleMode {
    fn drop(&mut self) {
        unsafe { SetConsoleMode(GetStdHandle(self.which), self.saved) };
    }
}

pub struct Console {
    _input: ConsoleMode,
    _output: ConsoleMode,
}

impl Console {
    pub fn enter() -> io::Result<Self> {
        let input = ConsoleMode::acquire(STD_INPUT_HANDLE, |mode| {
            (mode
                & !(ENABLE_PROCESSED_INPUT
                    | ENABLE_LINE_INPUT
                    | ENABLE_ECHO_INPUT
                    | ENABLE_QUICK_EDIT_MODE))
                | ENABLE_EXTENDED_FLAGS
                | ENABLE_VIRTUAL_TERMINAL_INPUT
        })?;
        let output = ConsoleMode::acquire(STD_OUTPUT_HANDLE, |mode| {
            mode | ENABLE_PROCESSED_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING
        })?;
        Ok(Self {
            _input: input,
            _output: output,
        })
    }

    pub fn size(&self) -> io::Result<(u32, u32)> {
        size()
    }
}

pub fn write_output(text: &str) -> io::Result<()> {
    let utf16: Vec<u16> = text.encode_utf16().collect();
    let mut remaining = utf16.as_slice();
    let handle = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    while !remaining.is_empty() {
        let mut written = 0;
        if unsafe {
            WriteConsoleW(
                handle,
                remaining.as_ptr(),
                remaining.len() as u32,
                &mut written,
                std::ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        if written == 0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        remaining = &remaining[written as usize..];
    }
    Ok(())
}

pub fn size() -> io::Result<(u32, u32)> {
    let mut info = MaybeUninit::<ScreenBufferInfo>::uninit();
    if unsafe { GetConsoleScreenBufferInfo(GetStdHandle(STD_OUTPUT_HANDLE), info.as_mut_ptr()) }
        == 0
    {
        return Err(io::Error::last_os_error());
    }
    let info = unsafe { info.assume_init() };
    let cols = i32::from(info.window.right) - i32::from(info.window.left) + 1;
    let rows = i32::from(info.window.bottom) - i32::from(info.window.top) + 1;
    Ok((cols.max(1) as u32, rows.max(1) as u32))
}
