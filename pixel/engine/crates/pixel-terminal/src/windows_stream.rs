use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Shutdown, TcpStream};
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::Duration;

pub(crate) enum Input {
    Bytes(Vec<u8>),
    Closed,
    Error(io::Error),
    Wake,
}

pub(crate) struct Stream {
    socket: TcpStream,
    sender: Sender<Input>,
    receiver: Receiver<Input>,
    pending: VecDeque<u8>,
    closed: bool,
}

impl Stream {
    pub(crate) fn connect(endpoint: &str) -> io::Result<Self> {
        let (port, token) = endpoint
            .split_once('/')
            .ok_or(io::ErrorKind::InvalidInput)?;
        let port: u16 = port.parse().map_err(|_| io::ErrorKind::InvalidInput)?;
        if port == 0 || token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let mut socket = TcpStream::connect_timeout(
            &(Ipv4Addr::LOCALHOST, port).into(),
            Duration::from_secs(2),
        )?;
        socket.set_nodelay(true)?;
        socket.set_write_timeout(Some(Duration::from_secs(3)))?;
        socket.write_all(token.as_bytes())?;
        let mut reader = socket.try_clone()?;
        let (sender, receiver) = mpsc::channel();
        let incoming = sender.clone();
        std::thread::Builder::new()
            .name("pixel-terminal-input".into())
            .spawn(move || {
                let mut buffer = [0; 4096];
                loop {
                    let event = match reader.read(&mut buffer) {
                        Ok(0) => Input::Closed,
                        Ok(n) => Input::Bytes(buffer[..n].to_vec()),
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                        Err(e) => Input::Error(e),
                    };
                    let finished = matches!(event, Input::Closed | Input::Error(_));
                    if incoming.send(event).is_err() || finished {
                        break;
                    }
                }
            })?;
        Ok(Self {
            socket,
            sender,
            receiver,
            pending: VecDeque::new(),
            closed: false,
        })
    }

    pub(crate) fn sender(&self) -> Sender<Input> {
        self.sender.clone()
    }

    pub(crate) fn try_clone(&self) -> io::Result<TcpStream> {
        self.socket.try_clone()
    }

    pub(crate) fn wait(&mut self, timeout: Option<Duration>) -> io::Result<bool> {
        if !self.pending.is_empty() || self.closed {
            return Ok(true);
        }
        let event = match timeout {
            Some(timeout) => self.receiver.recv_timeout(timeout),
            None => self
                .receiver
                .recv()
                .map_err(|_| mpsc::RecvTimeoutError::Disconnected),
        };
        match event {
            Ok(Input::Bytes(bytes)) => {
                self.pending.extend(bytes);
                Ok(true)
            }
            Ok(Input::Closed) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                self.closed = true;
                Ok(true)
            }
            Ok(Input::Error(error)) => Err(error),
            Ok(Input::Wake) | Err(mpsc::RecvTimeoutError::Timeout) => Ok(false),
        }
    }

    pub(crate) fn wait_for_wake(&self, timeout: Option<Duration>) {
        match timeout {
            Some(timeout) => {
                let _ = self.receiver.recv_timeout(timeout);
            }
            None => {
                let _ = self.receiver.recv();
            }
        }
    }

    pub(crate) fn read_pending(&mut self, bytes: &mut [u8]) -> usize {
        let count = bytes.len().min(self.pending.len());
        for (out, input) in bytes.iter_mut().zip(self.pending.drain(..count)) {
            *out = input;
        }
        count
    }
}

impl Write for Stream {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.socket.write(bytes)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.socket.flush()
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let _ = self.socket.shutdown(Shutdown::Both);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn terminal_bridge_exchanges_bytes_and_wakes_blocked_reads() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let token = "f".repeat(64);
        let endpoint = format!("{}/{token}", listener.local_addr().unwrap().port());
        let server = std::thread::spawn(move || {
            let (mut connection, _) = listener.accept().unwrap();
            let mut received = [0; 64];
            connection.read_exact(&mut received).unwrap();
            assert_eq!(received, token.as_bytes());
            connection.write_all(b"key").unwrap();
            let mut reply = [0; 3];
            connection.read_exact(&mut reply).unwrap();
            assert_eq!(&reply, b"ack");
        });
        let mut stream = Stream::connect(&endpoint).unwrap();
        assert!(stream.wait(Some(Duration::from_secs(2))).unwrap());
        let mut key = [0; 3];
        let mut used = 0;
        while used < key.len() {
            assert!(stream.wait(Some(Duration::from_secs(2))).unwrap());
            used += stream.read_pending(&mut key[used..]);
        }
        assert_eq!(&key, b"key");
        stream.sender().send(Input::Wake).unwrap();
        assert!(!stream.wait(Some(Duration::from_secs(2))).unwrap());
        stream.write_all(b"ack").unwrap();
        assert!(stream.wait(Some(Duration::from_secs(2))).unwrap());
        assert_eq!(stream.read_pending(&mut key), 0);
        server.join().unwrap();
    }
}
