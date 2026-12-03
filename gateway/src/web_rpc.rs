//! 已鉴权 Web RPC 的固定本机 UDS 转发；配置和内部凭据不接受客户端覆盖。

use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;

pub const MAX_REQUEST_BODY: usize = 8192;
const MAX_RESPONSE_BODY: usize = 1024 * 1024;
const MAX_HEADERS: usize = 16 * 1024;
const MAX_FRAMING: usize = 64 * 1024;
const TIMEOUT: Duration = Duration::from_secs(10);
const SSH_TIMEOUT: Duration = Duration::from_secs(45);

fn timeout_for_scope(scope: &str) -> Duration {
    if scope == "ssh_web" {
        SSH_TIMEOUT
    } else {
        TIMEOUT
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    InvalidRequest,
    RequestTooLarge,
    Unavailable,
    InvalidConfig,
    Timeout,
    InvalidResponse,
    ResponseTooLarge,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidRequest => "无效的 Web RPC 请求",
            Self::RequestTooLarge => "Web RPC 请求超限",
            Self::Unavailable => "Web RPC 内部服务不可用",
            Self::InvalidConfig => "Web RPC 内部配置无效",
            Self::Timeout => "Web RPC 内部服务超时",
            Self::InvalidResponse => "Web RPC 内部响应无效",
            Self::ResponseTooLarge => "Web RPC 内部响应超限",
        })
    }
}
impl std::error::Error for Error {}

// 不派生 Debug，避免未来的诊断代码意外打印凭据。
struct HostConfig {
    socket_path: PathBuf,
    key: String,
}

/// 调用方必须先鉴权；scope 必须从网关启动模式得出，而非请求头或正文。
pub async fn forward(
    origin: &str,
    authority: &str,
    scope: &str,
    body: &[u8],
) -> Result<(u16, Vec<u8>), Error> {
    validate_request(origin, authority, scope, body)?;
    with_timeout(timeout_for_scope(scope), async {
        let config = tokio::task::spawn_blocking(|| {
            let home = std::env::var_os("HOME").ok_or(Error::Unavailable)?;
            // macOS 的 /var 是系统到 /private/var 的标准别名；先解析 HOME，
            // 之后逐层禁止配置目录和文件符号链接，避免把合法临时 HOME 全拒绝。
            let home = std::fs::canonicalize(home).map_err(|_| Error::Unavailable)?;
            read_config(
                &home.join(".gemini/antigravity/plugin_data/agy-powertools/web-host.json"),
            )
        })
        .await
        .map_err(|_| Error::Unavailable)??;
        exchange(&config, origin, authority, scope, body).await
    })
    .await
}

async fn with_timeout<F>(duration: Duration, operation: F) -> Result<(u16, Vec<u8>), Error>
where
    F: std::future::Future<Output = Result<(u16, Vec<u8>), Error>>,
{
    tokio::time::timeout(duration, operation)
        .await
        .map_err(|_| Error::Timeout)?
}

fn validate_request(origin: &str, authority: &str, scope: &str, body: &[u8]) -> Result<(), Error> {
    if body.len() > MAX_REQUEST_BODY {
        return Err(Error::RequestTooLarge);
    }
    if !matches!(scope, "web" | "ssh_web")
        || authority.is_empty()
        || authority.len() > 512
        || authority
            .bytes()
            .any(|b| !b.is_ascii_graphic() || b == b'@')
        || authority.parse::<http::uri::Authority>().is_err()
        || origin != format!("https://{authority}")
        || http::HeaderValue::from_str(origin).is_err()
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

// 对每个目录使用 openat + O_NOFOLLOW，避免配置末端或父目录的符号链接绕过检查。
fn read_config(path: &Path) -> Result<HostConfig, Error> {
    if !path.is_absolute() {
        return Err(Error::InvalidConfig);
    }
    let mut dir = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open("/")
        .map_err(|_| Error::Unavailable)?;
    let parts: Vec<_> = path.components().collect();
    for (index, part) in parts.iter().enumerate().skip(1) {
        let Component::Normal(name) = part else {
            return Err(Error::InvalidConfig);
        };
        let name = std::ffi::CString::new(name.as_bytes()).map_err(|_| Error::InvalidConfig)?;
        let last = index == parts.len() - 1;
        let flags = libc::O_RDONLY
            | libc::O_NOFOLLOW
            | libc::O_CLOEXEC
            | if last {
                libc::O_NONBLOCK
            } else {
                libc::O_DIRECTORY
            };
        let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(Error::Unavailable);
        }
        let file = unsafe { File::from_raw_fd(fd) };
        if !last {
            dir = file;
            continue;
        }
        let metadata = file.metadata().map_err(|_| Error::InvalidConfig)?;
        if !metadata.is_file()
            || metadata.uid() != unsafe { libc::getuid() }
            || metadata.mode() & 0o7777 != 0o600
            || metadata.len() > 4096
        {
            return Err(Error::InvalidConfig);
        }
        let mut data = Vec::new();
        file.take(4097)
            .read_to_end(&mut data)
            .map_err(|_| Error::InvalidConfig)?;
        if data.len() > 4096 {
            return Err(Error::InvalidConfig);
        }
        let value: serde_json::Value =
            serde_json::from_slice(&data).map_err(|_| Error::InvalidConfig)?;
        let socket = value
            .get("socketPath")
            .and_then(|v| v.as_str())
            .ok_or(Error::InvalidConfig)?;
        let key = value
            .get("key")
            .and_then(|v| v.as_str())
            .ok_or(Error::InvalidConfig)?;
        let socket_path = PathBuf::from(socket);
        // Darwin 的 sun_path 为 104 字节；使用跨 Unix 的保守上限并留出终止符。
        if !socket_path.is_absolute()
            || socket.len() >= 104
            || socket.bytes().any(|b| b == 0 || b.is_ascii_control())
            || socket_path
                .components()
                .any(|p| matches!(p, Component::ParentDir | Component::CurDir))
            || key.len() != 64
            || !key.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(Error::InvalidConfig);
        }
        return Ok(HostConfig {
            socket_path,
            key: key.to_owned(),
        });
    }
    Err(Error::InvalidConfig)
}

async fn exchange(
    config: &HostConfig,
    origin: &str,
    authority: &str,
    scope: &str,
    body: &[u8],
) -> Result<(u16, Vec<u8>), Error> {
    let mut stream = UnixStream::connect(&config.socket_path)
        .await
        .map_err(|_| Error::Unavailable)?;
    let headers = format!(
        "POST /__agy/powertools/rpc HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nx-agy-internal-key: {}\r\nx-agy-internal-scope: {}\r\norigin: {}\r\nx-agy-internal-authority: {}\r\nx-agy-powertools: web\r\ncontent-type: application/json\r\nContent-Length: {}\r\n\r\n",
        config.key, scope, origin, authority, body.len()
    );
    stream
        .write_all(headers.as_bytes())
        .await
        .map_err(|_| Error::Unavailable)?;
    stream
        .write_all(body)
        .await
        .map_err(|_| Error::Unavailable)?;
    read_response(BufReader::new(stream)).await
}

async fn line(reader: &mut BufReader<UnixStream>, budget: &mut usize) -> Result<Vec<u8>, Error> {
    let mut result = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|_| Error::InvalidResponse)?;
        if available.is_empty() {
            return Err(Error::InvalidResponse);
        }
        let n = available
            .iter()
            .position(|b| *b == b'\n')
            .map_or(available.len(), |p| p + 1);
        if n > *budget {
            return Err(Error::ResponseTooLarge);
        }
        *budget -= n;
        result.extend_from_slice(&available[..n]);
        reader.consume(n);
        if result.last() == Some(&b'\n') {
            if !result.ends_with(b"\r\n") {
                return Err(Error::InvalidResponse);
            }
            result.truncate(result.len() - 2);
            return Ok(result);
        }
    }
}

fn header(line: &[u8]) -> Result<(&str, &str), Error> {
    let text = std::str::from_utf8(line).map_err(|_| Error::InvalidResponse)?;
    let (name, value) = text.split_once(':').ok_or(Error::InvalidResponse)?;
    if name.is_empty()
        || http::header::HeaderName::from_bytes(name.as_bytes()).is_err()
        || value.bytes().any(|b| b.is_ascii_control() && b != b'\t')
        || http::HeaderValue::from_bytes(value.as_bytes()).is_err()
    {
        return Err(Error::InvalidResponse);
    }
    Ok((name, value.trim_matches([' ', '\t'])))
}

async fn read_response(mut reader: BufReader<UnixStream>) -> Result<(u16, Vec<u8>), Error> {
    let mut budget = MAX_HEADERS;
    let status = line(&mut reader, &mut budget).await?;
    let status = std::str::from_utf8(&status).map_err(|_| Error::InvalidResponse)?;
    let mut parts = status.splitn(3, ' ');
    if !matches!(parts.next(), Some("HTTP/1.1" | "HTTP/1.0")) {
        return Err(Error::InvalidResponse);
    }
    let code = parts.next().ok_or(Error::InvalidResponse)?;
    if code.len() != 3
        || !code.bytes().all(|b| b.is_ascii_digit())
        || status.bytes().any(|b| b.is_ascii_control())
    {
        return Err(Error::InvalidResponse);
    }
    let code: u16 = code.parse().map_err(|_| Error::InvalidResponse)?;
    if !(200..=599).contains(&code) {
        return Err(Error::InvalidResponse);
    }
    let mut length = None;
    let mut chunked = false;
    let mut has_transfer = false;
    loop {
        let data = line(&mut reader, &mut budget).await?;
        if data.is_empty() {
            break;
        }
        let (name, value) = header(&data)?;
        if name.eq_ignore_ascii_case("content-length") {
            if length.is_some() || value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
                return Err(Error::InvalidResponse);
            }
            let n = value
                .parse::<usize>()
                .map_err(|_| Error::ResponseTooLarge)?;
            if n > MAX_RESPONSE_BODY {
                return Err(Error::ResponseTooLarge);
            }
            length = Some(n);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            if has_transfer || !value.eq_ignore_ascii_case("chunked") {
                return Err(Error::InvalidResponse);
            }
            has_transfer = true;
            chunked = true;
        }
    }
    if chunked && length.is_some() {
        return Err(Error::InvalidResponse);
    }
    if matches!(code, 204 | 304) {
        if chunked || length.is_some_and(|n| n != 0) {
            return Err(Error::InvalidResponse);
        }
        return Ok((code, Vec::new()));
    }
    let mut body = Vec::new();
    if chunked {
        let mut framing = MAX_FRAMING;
        loop {
            let size_line = line(&mut reader, &mut framing).await?;
            let text = std::str::from_utf8(&size_line).map_err(|_| Error::InvalidResponse)?;
            let (size, extensions) = text
                .split_once(';')
                .map_or((text, None), |(s, e)| (s, Some(e)));
            if size.is_empty()
                || !size.bytes().all(|b| b.is_ascii_hexdigit())
                || extensions.is_some_and(|s| s.bytes().any(|b| !b.is_ascii_graphic() && b != b' '))
            {
                return Err(Error::InvalidResponse);
            }
            let n = usize::from_str_radix(size, 16).map_err(|_| Error::ResponseTooLarge)?;
            if n > MAX_RESPONSE_BODY - body.len() {
                return Err(Error::ResponseTooLarge);
            }
            if n == 0 {
                loop {
                    let trailer = line(&mut reader, &mut framing).await?;
                    if trailer.is_empty() {
                        break;
                    }
                    let (name, _) = header(&trailer)?;
                    if [
                        "content-length",
                        "transfer-encoding",
                        "host",
                        "connection",
                        "trailer",
                    ]
                    .iter()
                    .any(|n| name.eq_ignore_ascii_case(n))
                    {
                        return Err(Error::InvalidResponse);
                    }
                }
                break;
            }
            let start = body.len();
            body.resize(start + n, 0);
            reader
                .read_exact(&mut body[start..])
                .await
                .map_err(|_| Error::InvalidResponse)?;
            if !line(&mut reader, &mut framing).await?.is_empty() {
                return Err(Error::InvalidResponse);
            }
        }
    } else if let Some(n) = length {
        body.resize(n, 0);
        reader
            .read_exact(&mut body)
            .await
            .map_err(|_| Error::InvalidResponse)?;
    } else {
        reader
            .take((MAX_RESPONSE_BODY + 1) as u64)
            .read_to_end(&mut body)
            .await
            .map_err(|_| Error::InvalidResponse)?;
        if body.len() > MAX_RESPONSE_BODY {
            return Err(Error::ResponseTooLarge);
        }
    }
    Ok((code, body))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::UnixListener;

    static NEXT: AtomicUsize = AtomicUsize::new(0);
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            // /tmp 在 macOS 是符号链接；先规范化测试目录，生产路径不跟随链接。
            let base = std::env::temp_dir().canonicalize().unwrap();
            let path = base.join(format!(
                "agy-rpc-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn config(&self) -> PathBuf {
            let path = self.0.join("config.json");
            let value = serde_json::json!({"socketPath": self.0.join("s"), "key": "a".repeat(64)});
            std::fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
            path
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn config_permissions_links_and_missing() {
        let f = Fixture::new();
        let path = f.config();
        assert!(read_config(&path).is_ok());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(matches!(read_config(&path), Err(Error::InvalidConfig)));
        let link = f.0.join("link");
        symlink(&path, &link).unwrap();
        assert!(read_config(&link).is_err());
        assert!(matches!(
            read_config(&f.0.join("missing")),
            Err(Error::Unavailable)
        ));
        let parent_link = f.0.join("parent-link");
        symlink(&f.0, &parent_link).unwrap();
        assert!(read_config(&parent_link.join("config.json")).is_err());
    }

    #[test]
    fn config_rejects_bad_key_socket_and_size() {
        let f = Fixture::new();
        let path = f.config();
        for (socket, key) in [
            ("relative", "a".repeat(64)),
            ("/tmp/s", "z".repeat(64)),
            ("/tmp/s", "a".repeat(63)),
            ("/tmp/../s", "a".repeat(64)),
            ("/tmp/s\n", "a".repeat(64)),
        ] {
            std::fs::write(
                &path,
                serde_json::to_vec(&serde_json::json!({"socketPath":socket,"key":key})).unwrap(),
            )
            .unwrap();
            assert!(matches!(read_config(&path), Err(Error::InvalidConfig)));
        }
        std::fs::write(&path, vec![b' '; 4097]).unwrap();
        assert!(matches!(read_config(&path), Err(Error::InvalidConfig)));
    }

    #[test]
    fn scope_timeout_budgets() {
        assert_eq!(timeout_for_scope("web"), Duration::from_secs(10));
        assert_eq!(timeout_for_scope("ssh_web"), Duration::from_secs(45));
        assert_eq!(timeout_for_scope("desktop"), Duration::from_secs(10));
    }

    #[test]
    fn request_validation() {
        assert!(validate_request("https://localhost:8898", "localhost:8898", "web", b"{}").is_ok());
        assert!(validate_request("https://[::1]:8898", "[::1]:8898", "ssh_web", b"{}").is_ok());
        for (origin, authority, scope) in [
            ("http://localhost", "localhost", "web"),
            ("https://user@localhost", "user@localhost", "web"),
            ("https://localhost/", "localhost", "web"),
            ("https://localhost", "localhost", "desktop"),
            ("https://localhost\r\nx: y", "localhost\r\nx: y", "web"),
        ] {
            assert_eq!(
                validate_request(origin, authority, scope, b"{}"),
                Err(Error::InvalidRequest)
            );
        }
        assert_eq!(
            validate_request("https://localhost", "localhost", "web", &vec![0; 8193]),
            Err(Error::RequestTooLarge)
        );
    }

    async fn mock(response: Vec<u8>) -> Result<(u16, Vec<u8>), Error> {
        let f = Fixture::new();
        let config = read_config(&f.config()).unwrap();
        let listener = UnixListener::bind(&config.socket_path).unwrap();
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(stream);
            let mut budget = MAX_HEADERS;
            let request = line(&mut reader, &mut budget).await.unwrap();
            assert_eq!(request, b"POST /__agy/powertools/rpc HTTP/1.1");
            let mut found = [false; 7];
            loop {
                let data = line(&mut reader, &mut budget).await.unwrap();
                if data.is_empty() {
                    break;
                }
                let (name, value) = header(&data).unwrap();
                let checks = [
                    ("x-agy-internal-key", "a".repeat(64)),
                    ("x-agy-internal-scope", "ssh_web".into()),
                    ("origin", "https://localhost:8898".into()),
                    ("x-agy-internal-authority", "localhost:8898".into()),
                    ("x-agy-powertools", "web".into()),
                    ("content-type", "application/json".into()),
                    ("content-length", "2".into()),
                ];
                for (i, (expected_name, expected_value)) in checks.iter().enumerate() {
                    if name.eq_ignore_ascii_case(expected_name) {
                        // 不用 assert_eq，避免失败时打印内部 key。
                        assert!(value == expected_value);
                        found[i] = true;
                    }
                }
            }
            assert!(found.into_iter().all(|v| v));
            let mut body = [0; 2];
            reader.read_exact(&mut body).await.unwrap();
            assert_eq!(&body, b"{}");
            reader.get_mut().write_all(&response).await.unwrap();
        });
        let result = exchange(
            &config,
            "https://localhost:8898",
            "localhost:8898",
            "ssh_web",
            b"{}",
        )
        .await;
        task.await.unwrap();
        result
    }

    #[tokio::test]
    async fn forwards_headers_and_content_length() {
        assert_eq!(
            mock(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}".to_vec())
                .await
                .unwrap(),
            (200, b"{}".to_vec())
        );
    }

    #[tokio::test]
    async fn chunked_and_close_delimited() {
        assert_eq!(mock(b"HTTP/1.1 201 Created\r\nTransfer-Encoding: chunked\r\n\r\n1;foo=bar\r\n{\r\n1\r\n}\r\n0\r\nX-Result: ok\r\n\r\n".to_vec()).await.unwrap(), (201, b"{}".to_vec()));
        assert_eq!(
            mock(b"HTTP/1.0 200 OK\r\n\r\n{}".to_vec()).await.unwrap(),
            (200, b"{}".to_vec())
        );
    }

    #[tokio::test]
    async fn rejects_response_limits_and_ambiguous_headers() {
        for response in [
            b"HTTP/1.1 200 OK\r\nContent-Length: 1048577\r\n\r\n".to_vec(),
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n100001\r\n".to_vec(),
            format!("HTTP/1.1 200 OK\r\nX: {}\r\n\r\n", "a".repeat(MAX_HEADERS)).into_bytes(),
        ] {
            assert_eq!(mock(response).await, Err(Error::ResponseTooLarge));
        }
        for response in [
            "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nContent-Length: 0\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nTransfer-Encoding: chunked\r\n\r\n",
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip, chunked\r\n\r\n",
            "HTTP/1.1 200 OK\r\n X: folded\r\n\r\n",
            "HTTP/1.1 200 OK\r\nX: evil\u{0000}\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n{}",
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n1\r\naX\r\n",
        ] {
            assert_eq!(
                mock(response.as_bytes().to_vec()).await,
                Err(Error::InvalidResponse)
            );
        }
    }

    #[tokio::test]
    async fn stalled_host_times_out_without_credentials_in_errors() {
        let f = Fixture::new();
        let config = read_config(&f.config()).unwrap();
        let listener = UnixListener::bind(&config.socket_path).unwrap();
        let task = tokio::spawn(async move {
            let (_stream, _) = listener.accept().await.unwrap();
            std::future::pending::<()>().await;
        });
        let result = with_timeout(
            Duration::from_millis(25),
            exchange(&config, "https://localhost", "localhost", "web", b"{}"),
        )
        .await;
        assert_eq!(result, Err(Error::Timeout));
        task.abort();
        for error in [Error::Unavailable, Error::InvalidConfig, Error::Timeout] {
            let text = format!("{error:?} {error}");
            assert!(!text.contains(&config.key));
            assert!(!text.contains(config.socket_path.to_str().unwrap()));
        }
    }
}
