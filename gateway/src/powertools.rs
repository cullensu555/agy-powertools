//! Powertools 手机资源边界。这里只交付固定 bundle，不代理 RPC、文件或命令。
//! 后续 Unix socket RPC 应另设鉴权后的显式方法路由，不能复用资源读取接口。

use std::fs::{File, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

pub const BUNDLE_ROUTE: &str = "/__agy/powertools.js";
pub const BUNDLE_CONTENT_TYPE: &str = "application/javascript; charset=utf-8";
const MAX_BUNDLE_BYTES: u64 = 4 * 1024 * 1024;

fn bundle_path(exe: &Path, ssh_web: bool) -> io::Result<PathBuf> {
    let root = exe
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "无法定位网关安装目录"))?;
    // 两种 main.js 声明不同，当前 scope 缺失时不能回退到另一份资源。
    Ok(root.join(if ssh_web {
        "web/powertools-ssh_web.js"
    } else {
        "web/powertools-web.js"
    }))
}

fn open_bundle(path: &Path) -> io::Result<Option<File>> {
    let web = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "缺少资源目录"))?;
    let metadata = match std::fs::symlink_metadata(web) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "资源目录必须是本地目录",
        ));
    }
    // 禁止符号链接和 FIFO 阻塞；安装目录由本机管理，不接受请求路径或配置覆盖。
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "资源必须是普通文件",
        ));
    }
    if metadata.len() == 0 || metadata.len() > MAX_BUNDLE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "资源为空或超出大小限制",
        ));
    }
    Ok(Some(file))
}

fn read_bundle(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let Some(file) = open_bundle(path)? else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    file.take(MAX_BUNDLE_BYTES + 1).read_to_end(&mut bytes)?;
    // 读取期间文件可能被更新，因此不能只相信读取前的 metadata。
    if bytes.is_empty() || bytes.len() as u64 > MAX_BUNDLE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "资源为空或超出大小限制",
        ));
    }
    Ok(Some(bytes))
}

/// 仅供 server 在访问口令校验通过之后调用；没有任意路径参数。
pub async fn load_bundle() -> io::Result<Option<Vec<u8>>> {
    let ssh_web = crate::upstream::remote_port().is_some();
    tokio::task::spawn_blocking(move || {
        read_bundle(&bundle_path(&std::env::current_exe()?, ssh_web)?)
    })
    .await
    .map_err(io::Error::other)?
}

/// 缺失、不安全或超限时保持旧页面；文件 IO 不阻塞 HTTP/2 工作线程。
pub async fn bundle_available() -> bool {
    let ssh_web = crate::upstream::remote_port().is_some();
    tokio::task::spawn_blocking(move || {
        bundle_path(&std::env::current_exe()?, ssh_web).and_then(|path| open_bundle(&path))
    })
    .await
    .ok()
    .and_then(Result::ok)
    .flatten()
    .is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let dir = std::env::temp_dir().join(format!(
                "agy-bundle-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir(&dir).unwrap();
            Self(dir)
        }
        fn bundle(&self, ssh_web: bool) -> PathBuf {
            bundle_path(&self.0.join("bin/agyhub"), ssh_web).unwrap()
        }
        fn write(&self, bytes: &[u8]) {
            std::fs::create_dir(self.0.join("web")).unwrap();
            std::fs::write(self.bundle(false), bytes).unwrap();
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn installation_path_is_fixed() {
        assert_eq!(
            bundle_path(Path::new("/install/gateway/bin/agyhub"), false).unwrap(),
            Path::new("/install/gateway/web/powertools-web.js")
        );
        assert_eq!(
            bundle_path(Path::new("/install/gateway/bin/agyhub"), true).unwrap(),
            Path::new("/install/gateway/web/powertools-ssh_web.js")
        );
        assert!(bundle_path(Path::new("/agyhub"), false).is_err());
    }

    #[test]
    fn missing_bundle_is_optional() {
        let fixture = Fixture::new();
        assert!(read_bundle(&fixture.bundle(false)).unwrap().is_none());
    }

    #[test]
    fn scopes_never_read_or_report_the_other_bundle() {
        let fixture = Fixture::new();
        fixture.write(b"local bundle");
        std::fs::write(fixture.bundle(true), b"ssh bundle").unwrap();
        for ssh_web in [false, true] {
            let expected: &[u8] = if ssh_web {
                b"ssh bundle"
            } else {
                b"local bundle"
            };
            assert_eq!(
                read_bundle(&fixture.bundle(ssh_web)).unwrap().unwrap(),
                expected
            );
            std::fs::remove_file(fixture.bundle(ssh_web)).unwrap();
            assert!(read_bundle(&fixture.bundle(ssh_web)).unwrap().is_none());
            assert!(open_bundle(&fixture.bundle(ssh_web)).unwrap().is_none());
            assert!(read_bundle(&fixture.bundle(!ssh_web)).unwrap().is_some());
            std::fs::write(fixture.bundle(ssh_web), expected).unwrap();
        }
    }

    #[test]
    fn reads_bundle_and_enforces_limit() {
        let fixture = Fixture::new();
        fixture.write(b"window.powertools = true;");
        assert_eq!(
            read_bundle(&fixture.bundle(false)).unwrap().unwrap(),
            b"window.powertools = true;"
        );
        let file = OpenOptions::new()
            .write(true)
            .open(fixture.bundle(false))
            .unwrap();
        file.set_len(MAX_BUNDLE_BYTES + 1).unwrap();
        assert_eq!(
            read_bundle(&fixture.bundle(false)).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
        file.set_len(0).unwrap();
        assert_eq!(
            read_bundle(&fixture.bundle(false)).unwrap_err().kind(),
            io::ErrorKind::InvalidData
        );
    }

    #[test]
    fn rejects_file_and_directory_symlink_escape() {
        let fixture = Fixture::new();
        fixture.write(b"bundle");
        let outside = fixture.0.join("outside.js");
        std::fs::write(&outside, b"not a bundle").unwrap();
        std::fs::remove_file(fixture.bundle(false)).unwrap();
        std::os::unix::fs::symlink(&outside, fixture.bundle(false)).unwrap();
        assert!(read_bundle(&fixture.bundle(false)).is_err());
        std::fs::remove_dir_all(fixture.0.join("web")).unwrap();
        std::os::unix::fs::symlink(&fixture.0, fixture.0.join("web")).unwrap();
        assert!(read_bundle(&fixture.bundle(false)).is_err());
    }
}
