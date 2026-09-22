//! Reading and writing a vault document through directory descriptors.
//!
//! `vault::paths::resolve_in_root` checks a path at the operation boundary:
//! lexically, then with `symlink_metadata` on every component. That is a check,
//! not a lock. A directory swapped for a symbolic link between the check and
//! the `open` would carry the read or write wherever the link points (review
//! 2026-09-22, stage 3). This module closes that window for the two operations
//! the writer's text goes through — reading a document and saving it:
//!
//! * the vault root is opened once, as a directory;
//! * every component below it is opened with `openat(…, O_NOFOLLOW |
//!   O_DIRECTORY)` relative to the one above, so the walk holds a descriptor
//!   for each real directory and a link anywhere on the way fails with `ELOOP`
//!   instead of being followed;
//! * the file itself is opened, created (`O_CREAT | O_EXCL`) and renamed
//!   (`renameat`) relative to its parent's descriptor. Renaming over a name
//!   that has meanwhile become a link replaces the link, never its target.
//!
//! **Symlink policy**, unchanged from `paths.rs` and now enforced at use: the
//! root may itself be a link (a writer may choose one as their vault); nothing
//! below it may be. Missing parent folders are created with `mkdirat` under the
//! same rule.
//!
//! Metadata files under `.aquarius/`, the registry and renames/moves/trash
//! still use path-based calls after `resolve_in_root`; those are the app's own
//! files or operations that re-check their target, and are listed as open in
//! docs/reviews/2026-09-22/work-plan.md.

use super::atomic::{WriteOutcome, TMP_PREFIX};
use std::ffi::{CString, OsStr};
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path};

/// The components of a vault-relative path, `.` dropped. Anything that is not
/// a plain name is refused: callers have already been through
/// `resolve_in_root`, so this is a second line, not the first.
fn components(rel: &str) -> io::Result<Vec<&OsStr>> {
    let mut out = Vec::new();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("not a vault-relative path: {rel}"),
                ))
            }
        }
    }
    if out.is_empty() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "empty relative path"));
    }
    Ok(out)
}

fn cstr(name: &OsStr) -> io::Result<CString> {
    CString::new(name.as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "a path contains a NUL byte"))
}

fn check(ret: libc::c_int) -> io::Result<libc::c_int> {
    if ret < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(ret)
    }
}

/// A link met on the way reads as what it is, not as "too many levels of
/// symbolic links".
fn explain_loop(e: io::Error, name: &OsStr) -> io::Error {
    if e.raw_os_error() == Some(libc::ELOOP) || e.raw_os_error() == Some(libc::ENOTDIR) {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "path goes through a symbolic link or a non-folder, which a vault path may not: {}",
                name.to_string_lossy()
            ),
        )
    } else {
        e
    }
}

fn open_root(root: &Path) -> io::Result<OwnedFd> {
    let c = CString::new(root.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "a path contains a NUL byte"))?;
    // The root may be a link — deliberately no O_NOFOLLOW here.
    let fd = check(unsafe {
        libc::open(c.as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC)
    })?;
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

fn open_dir_at(dir: &OwnedFd, name: &OsStr) -> io::Result<OwnedFd> {
    let c = cstr(name)?;
    let fd = check(unsafe {
        libc::openat(
            dir.as_raw_fd(),
            c.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    })
    .map_err(|e| explain_loop(e, name))?;
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

/// Walk to the parent of `rel`, holding a descriptor at every level. With
/// `create`, missing folders are made on the way (`create_dir_all`, confined).
fn open_parent<'a>(root: &Path, rel: &'a str, create: bool) -> io::Result<(OwnedFd, &'a OsStr)> {
    let parts = components(rel)?;
    let (name, dirs) = parts.split_last().expect("components is never empty");
    let mut dir = open_root(root)?;
    for part in dirs {
        dir = match open_dir_at(&dir, part) {
            Ok(next) => next,
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                let c = cstr(part)?;
                let made = unsafe { libc::mkdirat(dir.as_raw_fd(), c.as_ptr(), 0o777) };
                if made < 0 {
                    let err = io::Error::last_os_error();
                    // Somebody else made it first — fine, the open decides.
                    if err.kind() != io::ErrorKind::AlreadyExists {
                        return Err(err);
                    }
                }
                open_dir_at(&dir, part)?
            }
            Err(e) => return Err(e),
        };
    }
    Ok((dir, name))
}

fn open_file_at(dir: &OwnedFd, name: &OsStr, flags: libc::c_int) -> io::Result<File> {
    let c = cstr(name)?;
    let fd = check(unsafe {
        libc::openat(dir.as_raw_fd(), c.as_ptr(), flags | libc::O_NOFOLLOW | libc::O_CLOEXEC, 0o666)
    })
    .map_err(|e| explain_loop(e, name))?;
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn read_regular(dir: &OwnedFd, name: &OsStr) -> io::Result<Vec<u8>> {
    let mut f = open_file_at(dir, name, libc::O_RDONLY)?;
    if !f.metadata()?.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("not a document: {}", name.to_string_lossy()),
        ));
    }
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Read a vault document without following a link anywhere below the root.
pub fn read(root: &Path, rel: &str) -> io::Result<Vec<u8>> {
    let (dir, name) = open_parent(root, rel, false)?;
    read_regular(&dir, name)
}

/// `atomic::write_atomic`, confined: same byte-for-byte skip, same temp file
/// in the same folder, same rename — every step relative to the parent's
/// descriptor, and the folder itself synced after the rename so the new name
/// survives a power cut as well as the new bytes do.
pub fn write_atomic(root: &Path, rel: &str, bytes: &[u8]) -> io::Result<WriteOutcome> {
    let (dir, name) = open_parent(root, rel, true)?;
    match read_regular(&dir, name) {
        Ok(existing) if existing == bytes => return Ok(WriteOutcome::Unchanged),
        Ok(_) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }

    let tmp = write_temp(&dir, bytes)?;
    let name_c = cstr(name)?;
    let renamed = unsafe {
        libc::renameat(dir.as_raw_fd(), tmp.as_ptr(), dir.as_raw_fd(), name_c.as_ptr())
    };
    if renamed < 0 {
        let err = io::Error::last_os_error();
        unlink_at(&dir, &tmp);
        return Err(err);
    }
    sync_dir(&dir);
    Ok(WriteOutcome::Written)
}

/// Create a document that must not exist yet, atomically and exclusively.
///
/// `path.exists()` followed by a rename is a check-then-use: a file that
/// appears in between is silently replaced. Here the finished temp file is
/// published with `linkat`, which fails with `EEXIST` instead of replacing
/// anything, and the temp name is then removed.
pub fn create_new(root: &Path, rel: &str, bytes: &[u8]) -> io::Result<()> {
    let (dir, name) = open_parent(root, rel, true)?;
    let tmp = write_temp(&dir, bytes)?;
    let name_c = cstr(name)?;
    let linked = unsafe {
        libc::linkat(dir.as_raw_fd(), tmp.as_ptr(), dir.as_raw_fd(), name_c.as_ptr(), 0)
    };
    let err = (linked < 0).then(io::Error::last_os_error);
    unlink_at(&dir, &tmp);
    if let Some(e) = err {
        return Err(e);
    }
    sync_dir(&dir);
    Ok(())
}

/// Write `bytes` to a fresh `.aq-tmp-*` file in `dir`, synced. Returns its name.
fn write_temp(dir: &OwnedFd, bytes: &[u8]) -> io::Result<CString> {
    let tmp_name = format!("{TMP_PREFIX}{}", uuid::Uuid::new_v4().simple());
    let tmp_c = cstr(OsStr::new(&tmp_name))?;
    let written = (|| {
        let mut f = open_file_at(dir, OsStr::new(&tmp_name), libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL)?;
        f.write_all(bytes)?;
        // Flush to the device before publishing, so a power cut right after
        // cannot leave an empty file under the real name.
        f.sync_all()
    })();
    if let Err(e) = written {
        unlink_at(dir, &tmp_c);
        return Err(e);
    }
    Ok(tmp_c)
}

fn unlink_at(dir: &OwnedFd, name: &CString) {
    unsafe {
        libc::unlinkat(dir.as_raw_fd(), name.as_ptr(), 0);
    }
}

/// Best effort: some filesystems refuse fsync on a directory.
fn sync_dir(dir: &OwnedFd) {
    unsafe {
        libc::fsync(dir.as_raw_fd());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::TempDir;
    use std::os::unix::fs::symlink;

    #[test]
    fn reads_and_writes_inside_the_vault() {
        let t = TempDir::new("confined");
        assert_eq!(write_atomic(t.path(), "Drafts/Ch_01.md", b"one").unwrap(), WriteOutcome::Written);
        assert_eq!(read(t.path(), "Drafts/Ch_01.md").unwrap(), b"one");
        assert_eq!(write_atomic(t.path(), "Drafts/Ch_01.md", b"one").unwrap(), WriteOutcome::Unchanged);
        assert_eq!(write_atomic(t.path(), "./Drafts/Ch_01.md", b"two").unwrap(), WriteOutcome::Written);
        assert_eq!(std::fs::read(t.path().join("Drafts/Ch_01.md")).unwrap(), b"two");
    }

    #[test]
    fn creates_missing_folders() {
        let t = TempDir::new("confined");
        write_atomic(t.path(), "a/b/c.md", b"deep").unwrap();
        assert_eq!(std::fs::read(t.path().join("a/b/c.md")).unwrap(), b"deep");
    }

    #[test]
    fn leaves_no_temporaries_behind() {
        let t = TempDir::new("confined");
        write_atomic(t.path(), "x.md", b"1").unwrap();
        write_atomic(t.path(), "x.md", b"2").unwrap();
        let names: Vec<_> = std::fs::read_dir(t.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["x.md".to_string()]);
    }

    #[test]
    fn a_folder_link_is_not_followed_for_reads_or_writes() {
        let t = TempDir::new("confined");
        let outside = TempDir::new("confined");
        std::fs::write(outside.path().join("secret.md"), "outside").unwrap();
        // The race this module closes: a real folder at check time, a link at
        // use time. Planting the link directly is the same state at use.
        symlink(outside.path(), t.path().join("Drafts")).unwrap();
        assert!(read(t.path(), "Drafts/secret.md").is_err());
        assert!(write_atomic(t.path(), "Drafts/secret.md", b"overwritten").is_err());
        assert_eq!(std::fs::read(outside.path().join("secret.md")).unwrap(), b"outside");
    }

    #[test]
    fn a_file_link_is_not_followed() {
        let t = TempDir::new("confined");
        let outside = TempDir::new("confined");
        std::fs::write(outside.path().join("target.md"), "outside").unwrap();
        symlink(outside.path().join("target.md"), t.path().join("note.md")).unwrap();
        assert!(read(t.path(), "note.md").is_err());
        // A write refuses to read through the link to compare, so the target
        // is never touched.
        assert!(write_atomic(t.path(), "note.md", b"overwritten").is_err());
        assert_eq!(std::fs::read(outside.path().join("target.md")).unwrap(), b"outside");
    }

    #[test]
    fn the_root_itself_may_be_a_link() {
        let real = TempDir::new("confined");
        let links = TempDir::new("confined");
        let root = links.path().join("vault");
        symlink(real.path(), &root).unwrap();
        write_atomic(&root, "a.md", b"via link").unwrap();
        assert_eq!(std::fs::read(real.path().join("a.md")).unwrap(), b"via link");
        assert_eq!(read(&root, "a.md").unwrap(), b"via link");
    }

    #[test]
    fn a_read_only_folder_fails_the_write_and_keeps_the_file() {
        let t = TempDir::new("confined");
        write_atomic(t.path(), "d/a.md", b"kept").unwrap();
        let dir = t.path().join("d");
        let mut perms = std::fs::metadata(&dir).unwrap().permissions();
        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o555);
        std::fs::set_permissions(&dir, perms.clone()).unwrap();
        let result = write_atomic(t.path(), "d/a.md", b"lost?");
        std::os::unix::fs::PermissionsExt::set_mode(&mut perms, 0o755);
        std::fs::set_permissions(&dir, perms).unwrap();
        // Root can write anywhere; the assertion only means something as a user.
        if unsafe { libc::geteuid() } != 0 {
            assert!(result.is_err());
        }
        assert_eq!(std::fs::read(dir.join("a.md")).unwrap(), b"kept");
    }

    #[test]
    fn create_new_never_replaces_an_existing_file() {
        let t = TempDir::new("confined");
        create_new(t.path(), "n/new.md", b"first").unwrap();
        let e = create_new(t.path(), "n/new.md", b"second").unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(t.path().join("n/new.md")).unwrap(), b"first");
        assert_eq!(std::fs::read_dir(t.path().join("n")).unwrap().count(), 1);
    }

    #[test]
    fn missing_files_read_as_not_found() {
        let t = TempDir::new("confined");
        let e = read(t.path(), "nope/none.md").unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::NotFound);
    }
}
