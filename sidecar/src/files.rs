//! Uploaded files: stored under random ids in a private directory, visible
//! to whoever can read the conversation they were uploaded to.
//!
//! The display name is sanitized and only ever used in JSON and in
//! `Content-Disposition`, never as a path. Downloads are served with
//! `nosniff`, `Content-Security-Policy: sandbox`, and `inline` disposition
//! only for raster image types detected from magic bytes.

use std::fs::{OpenOptions, Permissions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

use anyhow::{Context, Result};
use axum::body::Body;
use axum::extract::{Path as UrlPath, Query, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
    X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing;
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{caller, clamp_limit, parse_conv, with_db, ApiError, ApiResult, Shared};
use crate::clock;
use crate::store::Conv;

/// Longest stored display name, in bytes.
pub const MAX_FILE_NAME: usize = 255;
/// Random bytes in a file id (hex encoded, so twice as many characters).
const ID_BYTES: usize = 16;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS files (
    n INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    conv TEXT NOT NULL,
    name TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime TEXT NOT NULL,
    uploader TEXT NOT NULL,
    uploader_key TEXT NOT NULL,
    ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS files_conv ON files (conv, n);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// An uploaded file as returned by the API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileInfo {
    pub id: String,
    /// `#channel` or `@peer`, as seen by the requesting account.
    pub conv: String,
    pub name: String,
    pub size: i64,
    pub mime: String,
    pub uploader: String,
    pub ts: String,
    pub url: String,
    #[serde(skip)]
    pub conv_key: String,
    #[serde(skip)]
    pub uploader_key: String,
}

/// Create the upload directory if needed and force it to `0700`.
pub fn prepare_dir(dir: &Path) -> Result<()> {
    std::fs::create_dir_all(dir)
        .with_context(|| format!("create files directory {}", dir.display()))?;
    std::fs::set_permissions(dir, Permissions::from_mode(0o700))
        .with_context(|| format!("chmod 700 {}", dir.display()))?;
    Ok(())
}

/// MIME type from magic bytes. Only a few types are recognized; everything
/// else is `application/octet-stream`.
pub fn detect_mime(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.starts_with(b"%PDF-") {
        "application/pdf"
    } else {
        "application/octet-stream"
    }
}

/// Whether a detected type may be shown inline.
pub fn is_inline(mime: &str) -> bool {
    matches!(
        mime,
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    )
}

fn is_bidi_control(c: char) -> bool {
    matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
}

/// Display name: last path component, no control or bidi characters, no
/// leading dots, at most [`MAX_FILE_NAME`] bytes. Empty becomes `file`.
pub fn sanitize_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !is_bidi_control(*c))
        .collect();
    let mut out = cleaned.trim().trim_start_matches('.').trim().to_string();
    if out.len() > MAX_FILE_NAME {
        let mut cut = MAX_FILE_NAME;
        while !out.is_char_boundary(cut) {
            cut -= 1;
        }
        out.truncate(cut);
    }
    if out.is_empty() {
        "file".to_string()
    } else {
        out
    }
}

/// `Content-Disposition` for a download: `inline` only for image types.
pub fn content_disposition(mime: &str, name: &str) -> String {
    let kind = if is_inline(mime) {
        "inline"
    } else {
        "attachment"
    };
    let ascii: String = name
        .chars()
        .map(|c| {
            if (c.is_ascii_graphic() && c != '"' && c != '\\') || c == ' ' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let mut encoded = String::new();
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&b) {
            encoded.push(b as char);
        } else {
            encoded.push_str(&format!("%{b:02X}"));
        }
    }
    format!("{kind}; filename=\"{ascii}\"; filename*=UTF-8''{encoded}")
}

/// A fresh random file id (32 lowercase hex characters).
pub fn new_id() -> Result<String> {
    let mut buf = [0u8; ID_BYTES];
    getrandom::fill(&mut buf).map_err(|e| anyhow::anyhow!("random file id: {e}"))?;
    Ok(crate::auth::hex(&buf))
}

/// Whether `id` has the shape of a file id. Checked before any path use.
pub fn valid_id(id: &str) -> bool {
    id.len() == ID_BYTES * 2 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

const FILE_COLS: &str = "id, conv, name, size, mime, uploader, uploader_key, ts";

fn row_to_file(r: &rusqlite::Row<'_>, viewer: &str) -> rusqlite::Result<FileInfo> {
    let id: String = r.get(0)?;
    let conv_key: String = r.get(1)?;
    Ok(FileInfo {
        url: format!("/v1/files/{id}"),
        id,
        conv: Conv::from_key(&conv_key)
            .map(|c| c.label(viewer))
            .unwrap_or_default(),
        name: r.get(2)?,
        size: r.get(3)?,
        mime: r.get(4)?,
        uploader: r.get(5)?,
        uploader_key: r.get(6)?,
        ts: r.get(7)?,
        conv_key,
    })
}

/// File metadata by id, labelled for `viewer`. Does not check visibility.
pub fn get(conn: &Connection, id: &str, viewer: &str) -> Result<Option<FileInfo>> {
    Ok(conn
        .query_row(
            &format!("SELECT {FILE_COLS} FROM files WHERE id = ?1"),
            params![id],
            |r| row_to_file(r, viewer),
        )
        .optional()?)
}

/// Store `bytes` as a new file in `conv` uploaded by `uploader`.
pub fn create(
    conn: &Connection,
    dir: &Path,
    conv: &Conv,
    uploader: &str,
    name: &str,
    bytes: &[u8],
) -> Result<FileInfo> {
    let id = new_id()?;
    let path = dir.join(&id);
    let written = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .and_then(|mut f| {
            f.set_permissions(Permissions::from_mode(0o600))?;
            f.write_all(bytes)?;
            f.sync_all()
        });
    if let Err(e) = written {
        let _ = std::fs::remove_file(&path);
        return Err(anyhow::Error::new(e).context("write upload"));
    }
    let mime = detect_mime(bytes);
    let ts = clock::now_ts();
    let inserted = conn.execute(
        "INSERT INTO files (id, conv, name, size, mime, uploader, uploader_key, ts)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            id,
            conv.key(),
            name,
            bytes.len() as i64,
            mime,
            uploader,
            uploader.to_ascii_lowercase(),
            ts
        ],
    );
    if let Err(e) = inserted {
        let _ = std::fs::remove_file(&path);
        return Err(e.into());
    }
    Ok(FileInfo {
        url: format!("/v1/files/{id}"),
        id,
        conv: conv.label(uploader),
        name: name.to_string(),
        size: bytes.len() as i64,
        mime: mime.to_string(),
        uploader: uploader.to_string(),
        ts,
        conv_key: conv.key(),
        uploader_key: uploader.to_ascii_lowercase(),
    })
}

/// Files in `conv`, newest first, and whether there are more.
pub fn list(
    conn: &Connection,
    conv: &Conv,
    viewer: &str,
    limit: u32,
) -> Result<(Vec<FileInfo>, bool)> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {FILE_COLS} FROM files WHERE conv = ?1 ORDER BY n DESC LIMIT ?2"
    ))?;
    let mut rows = stmt
        .query_map(params![conv.key(), i64::from(limit) + 1], |r| {
            row_to_file(r, viewer)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let more = rows.len() > limit as usize;
    rows.truncate(limit as usize);
    Ok((rows, more))
}

/// Remove a file's row, its message associations, and its bytes.
pub fn remove(conn: &Connection, dir: &Path, id: &str) -> Result<()> {
    conn.execute(
        "UPDATE messages SET file_id = NULL WHERE file_id = ?1",
        params![id],
    )?;
    conn.execute("DELETE FROM files WHERE id = ?1", params![id])?;
    if valid_id(id) {
        match std::fs::remove_file(dir.join(id)) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
    }
    Ok(())
}

/// Ingest: link message `msgid` to `file_id` if that file exists in the
/// same conversation and was uploaded by `sender`. Returns whether it did.
pub fn attach(
    conn: &Connection,
    msgid: &str,
    file_id: &str,
    conv_key: &str,
    sender: &str,
) -> Result<bool> {
    let n = conn.execute(
        "UPDATE messages SET file_id = ?1
          WHERE msgid = ?2
            AND EXISTS (SELECT 1 FROM files
                        WHERE id = ?1 AND conv = ?3 AND uploader_key = ?4)",
        params![file_id, msgid, conv_key, sender.to_ascii_lowercase()],
    )?;
    Ok(n == 1)
}

/// A file visible to `me`, with its bytes.
fn read_visible(
    conn: &Connection,
    dir: &Path,
    id: &str,
    me: &str,
) -> Result<Option<(FileInfo, Vec<u8>)>> {
    let Some(info) = visible(conn, id, me)? else {
        return Ok(None);
    };
    match std::fs::read(dir.join(&info.id)) {
        Ok(bytes) => Ok(Some((info, bytes))),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// File metadata if the id is well formed, the file exists, and `me` can
/// see its conversation.
fn visible(conn: &Connection, id: &str, me: &str) -> Result<Option<FileInfo>> {
    if !valid_id(id) {
        return Ok(None);
    }
    let Some(info) = get(conn, id, me)? else {
        return Ok(None);
    };
    let Some(conv) = Conv::from_key(&info.conv_key) else {
        return Ok(None);
    };
    Ok(conv.visible_to(conn, me)?.then_some(info))
}

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/files", routing::get(list_files).post(upload))
        .route("/v1/files/{id}", routing::get(download).delete(delete_file))
}

#[derive(Deserialize)]
struct UploadQuery {
    conv: Option<String>,
    name: Option<String>,
}

async fn upload(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<UploadQuery>,
    body: Body,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let me = caller(&st, &headers)?;
    let conv = parse_conv(q.conv.as_deref(), &me)?;
    let name = sanitize_name(q.name.as_deref().unwrap_or(""));
    let (c2, m2) = (conv.clone(), me.clone());
    let allowed = with_db(&st, move |c| {
        if !c2.visible_to(c, &m2)? {
            return Ok(Err(ApiError::not_found()));
        }
        if crate::channel_meta::conv_archived(c, &c2)? {
            return Ok(Err(crate::channel_meta::ARCHIVED));
        }
        Ok(Ok(()))
    })
    .await?;
    allowed?;
    let cap = usize::try_from(st.max_upload_bytes).unwrap_or(usize::MAX);
    let bytes = axum::body::to_bytes(body, cap)
        .await
        .map_err(|_| ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "file too large"))?;
    if bytes.is_empty() {
        return Err(ApiError::bad_request("empty file"));
    }
    let dir = st.files_dir.clone();
    let info = with_db(&st, move |c| create(c, &dir, &conv, &me, &name, &bytes)).await?;
    tracing::info!(id = %info.id, size = info.size, "file uploaded");
    Ok((StatusCode::CREATED, Json(json!(info))))
}

#[derive(Deserialize)]
struct ListQuery {
    conv: Option<String>,
    limit: Option<String>,
}

async fn list_files(
    State(st): State<Shared>,
    headers: HeaderMap,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<Value>> {
    let me = caller(&st, &headers)?;
    let conv = parse_conv(q.conv.as_deref(), &me)?;
    let limit = clamp_limit(q.limit.as_deref())?;
    let label = conv.label(&me);
    let found = with_db(&st, move |c| {
        if !conv.visible_to(c, &me)? {
            return Ok(None);
        }
        list(c, &conv, &me, limit).map(Some)
    })
    .await?;
    let (files, has_more) = found.ok_or_else(ApiError::not_found)?;
    Ok(Json(
        json!({ "conv": label, "files": files, "has_more": has_more }),
    ))
}

async fn download(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<Response> {
    let me = caller(&st, &headers)?;
    let dir = st.files_dir.clone();
    let (info, bytes) = with_db(&st, move |c| read_visible(c, &dir, &id, &me))
        .await?
        .ok_or_else(ApiError::not_found)?;
    let disposition = content_disposition(&info.mime, &info.name);
    let mut resp = (StatusCode::OK, bytes).into_response();
    let h = resp.headers_mut();
    h.insert(
        CONTENT_TYPE,
        HeaderValue::from_static(detect_static(&info.mime)),
    );
    h.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox"));
    h.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    let value = HeaderValue::from_str(&disposition).map_err(|_| ApiError::internal())?;
    h.insert(CONTENT_DISPOSITION, value);
    Ok(resp)
}

/// The stored MIME string as one of the known static values.
fn detect_static(mime: &str) -> &'static str {
    [
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "application/pdf",
    ]
    .into_iter()
    .find(|m| *m == mime)
    .unwrap_or("application/octet-stream")
}

enum Removal {
    Done,
    NotFound,
    Forbidden,
    Archived,
}

async fn delete_file(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(id): UrlPath<String>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    let dir = st.files_dir.clone();
    let outcome = with_db(&st, move |c| {
        let Some(info) = visible(c, &id, &me)? else {
            return Ok(Removal::NotFound);
        };
        let archived = Conv::from_key(&info.conv_key)
            .map(|conv| crate::channel_meta::conv_archived(c, &conv))
            .transpose()?
            .unwrap_or(false);
        if archived {
            return Ok(Removal::Archived);
        }
        if info.uploader_key != me.to_ascii_lowercase() {
            return Ok(Removal::Forbidden);
        }
        remove(c, &dir, &id)?;
        Ok(Removal::Done)
    })
    .await?;
    match outcome {
        Removal::Done => Ok(StatusCode::NO_CONTENT),
        Removal::NotFound => Err(ApiError::not_found()),
        Removal::Forbidden => Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "only the uploader can delete a file",
        )),
        Removal::Archived => Err(crate::channel_meta::ARCHIVED),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::{rec, Fx, TEST_MAX_UPLOAD};
    use axum::http::Request;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n rest of image";

    #[test]
    fn mime_detection() {
        assert_eq!(detect_mime(PNG), "image/png");
        assert_eq!(detect_mime(b"\xff\xd8\xff\xe0"), "image/jpeg");
        assert_eq!(detect_mime(b"GIF87a..."), "image/gif");
        assert_eq!(detect_mime(b"GIF89a..."), "image/gif");
        assert_eq!(detect_mime(b"RIFF\0\0\0\0WEBPVP8 "), "image/webp");
        assert_eq!(detect_mime(b"RIFF\0\0\0\0WAVE"), "application/octet-stream");
        assert_eq!(detect_mime(b"RIFF"), "application/octet-stream");
        assert_eq!(detect_mime(b"%PDF-1.7"), "application/pdf");
        assert_eq!(detect_mime(b"<svg onload=x>"), "application/octet-stream");
        assert!(is_inline("image/webp"));
        assert!(!is_inline("application/pdf"));
        for m in ["image/png", "application/pdf", "text/html"] {
            let s = detect_static(m);
            assert!(s == m || s == "application/octet-stream");
        }
        assert_eq!(detect_static("text/html"), "application/octet-stream");
    }

    #[test]
    fn names_are_sanitized() {
        assert_eq!(sanitize_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_name("C:\\Users\\x\\report.pdf"), "report.pdf");
        assert_eq!(sanitize_name("  .hidden "), "hidden");
        assert_eq!(sanitize_name("a\u{0}b\nc\u{202e}gpj.exe"), "abcgpj.exe");
        assert_eq!(sanitize_name(""), "file");
        assert_eq!(sanitize_name("dir/"), "file");
        assert_eq!(sanitize_name("..."), "file");
        let long = "é".repeat(200);
        let cut = sanitize_name(&long);
        assert!(cut.len() <= MAX_FILE_NAME);
        assert!(cut.chars().all(|c| c == 'é'));
    }

    #[test]
    fn dispositions_are_safe_header_values() {
        let d = content_disposition("image/png", "cat \"x\".png");
        assert_eq!(
            d,
            "inline; filename=\"cat _x_.png\"; filename*=UTF-8''cat%20%22x%22.png"
        );
        let d = content_disposition("application/pdf", "résumé.pdf");
        assert!(d.starts_with("attachment; filename=\"r_sum_.pdf\""));
        assert!(d.ends_with("r%C3%A9sum%C3%A9.pdf"));
        assert!(HeaderValue::from_str(&d).is_ok());
    }

    #[test]
    fn ids_are_random_hex() {
        let a = new_id().unwrap();
        assert!(valid_id(&a));
        assert_ne!(a, new_id().unwrap());
        assert!(!valid_id("../x"));
        assert!(!valid_id(&a.to_uppercase()));
        assert!(!valid_id(&a[..30]));
    }

    #[test]
    fn prepare_dir_is_private() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a").join("files");
        prepare_dir(&p).unwrap();
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
        let file = dir.path().join("plain");
        std::fs::write(&file, b"x").unwrap();
        assert!(prepare_dir(&file.join("sub")).is_err());
    }

    #[test]
    fn create_attach_remove() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        let conn = fx.state.db.lock().unwrap();
        let dir = &fx.state.files_dir;
        let lab = Conv::channel("#lab");
        let f = create(&conn, dir, &lab, "Alice", "cat.png", PNG).unwrap();
        assert_eq!(f.mime, "image/png");
        assert_eq!(f.conv, "#lab");
        assert_eq!(f.url, format!("/v1/files/{}", f.id));
        let path = dir.join(&f.id);
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(get(&conn, &f.id, "bob").unwrap().unwrap().uploader, "Alice");
        let (all, more) = list(&conn, &lab, "alice", 10).unwrap();
        assert_eq!(all.len(), 1);
        assert!(!more);

        // A failed insert leaves no file behind.
        conn.execute_batch("ALTER TABLE files RENAME TO files_x")
            .unwrap();
        assert!(create(&conn, dir, &lab, "alice", "x", b"x").is_err());
        conn.execute_batch("ALTER TABLE files_x RENAME TO files")
            .unwrap();
        assert_eq!(std::fs::read_dir(dir).unwrap().count(), 1);
        // An unwritable directory fails cleanly.
        assert!(create(&conn, &dir.join("missing"), &lab, "alice", "x", b"x").is_err());

        remove(&conn, dir, &f.id).unwrap();
        assert!(get(&conn, &f.id, "alice").unwrap().is_none());
        assert!(!path.exists());
        remove(&conn, dir, &f.id).unwrap();
        remove(&conn, dir, "not-an-id").unwrap();
    }

    async fn upload_req(fx: &Fx, uri: &str, token: &str, body: Vec<u8>) -> (StatusCode, Value) {
        fx.request("POST", uri, Some(token), Body::from(body)).await
    }

    #[tokio::test]
    async fn upload_fetch_list_delete() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let carol = fx.login("carol").await;

        let uri = "/v1/files?conv=%23lab&name=..%2Fcat.png";
        let (s, f) = upload_req(&fx, uri, &alice, PNG.to_vec()).await;
        assert_eq!(s, StatusCode::CREATED, "{f}");
        assert_eq!(f["name"], "cat.png");
        assert_eq!(f["mime"], "image/png");
        assert_eq!(f["size"], PNG.len());
        assert_eq!(f["uploader"], "alice");
        assert_eq!(f["conv"], "#lab");
        let id = f["id"].as_str().unwrap().to_string();
        let url = f["url"].as_str().unwrap().to_string();

        // Another member fetches it with safe headers.
        let req = Request::builder()
            .uri(&url)
            .header("authorization", format!("Bearer {bob}"))
            .body(Body::empty())
            .unwrap();
        let (s, h, bytes) = fx.raw(req).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(bytes, PNG);
        assert_eq!(h[CONTENT_TYPE], "image/png");
        assert_eq!(h[X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(h[CONTENT_SECURITY_POLICY], "sandbox");
        assert!(h[CONTENT_DISPOSITION]
            .to_str()
            .unwrap()
            .starts_with("inline;"));

        // A PDF in a DM is an attachment, and carol sees neither.
        let uri = "/v1/files?conv=%40bob&name=a.pdf";
        let (s, pdf) = upload_req(&fx, uri, &alice, b"%PDF-1.4".to_vec()).await;
        assert_eq!(s, StatusCode::CREATED);
        assert_eq!(pdf["conv"], "@bob");
        let req = Request::builder()
            .uri(pdf["url"].as_str().unwrap())
            .header("authorization", format!("Bearer {bob}"))
            .body(Body::empty())
            .unwrap();
        let (_, h, _) = fx.raw(req).await;
        assert!(h[CONTENT_DISPOSITION]
            .to_str()
            .unwrap()
            .starts_with("attachment;"));
        for u in [url.as_str(), pdf["url"].as_str().unwrap()] {
            assert_eq!(fx.get(u, Some(&carol)).await.0, StatusCode::NOT_FOUND);
        }
        assert_eq!(
            fx.get("/v1/files/nope", Some(&bob)).await.0,
            StatusCode::NOT_FOUND
        );

        // Listing.
        let (s, b) = fx.get("/v1/files?conv=%23lab", Some(&bob)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["files"][0]["id"], id);
        assert_eq!(b["has_more"], false);
        let (_, b) = fx.get("/v1/files?conv=%40alice", Some(&bob)).await;
        assert_eq!(b["files"][0]["conv"], "@alice");
        assert_eq!(
            fx.get("/v1/files?conv=%23lab", Some(&carol)).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.get("/v1/files", Some(&bob)).await.0,
            StatusCode::BAD_REQUEST
        );

        // Upload errors.
        let (s, _) = upload_req(&fx, "/v1/files?conv=%23lab", &alice, Vec::new()).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let big = vec![b'x'; TEST_MAX_UPLOAD as usize + 1];
        let (s, _) = upload_req(&fx, "/v1/files?conv=%23lab", &alice, big).await;
        assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);
        let exact = vec![b'x'; TEST_MAX_UPLOAD as usize];
        let (s, b) = upload_req(&fx, "/v1/files?conv=%23lab", &alice, exact).await;
        assert_eq!(s, StatusCode::CREATED);
        assert_eq!(b["name"], "file");
        assert_eq!(b["mime"], "application/octet-stream");
        let (s, _) = upload_req(&fx, "/v1/files?conv=%23lab", &carol, PNG.to_vec()).await;
        assert_eq!(s, StatusCode::NOT_FOUND);
        let (s, _) = upload_req(&fx, "/v1/files?conv=lab", &alice, PNG.to_vec()).await;
        assert_eq!(s, StatusCode::BAD_REQUEST);
        let (s, _) = fx
            .request("POST", "/v1/files?conv=%23lab", None, Body::from("x"))
            .await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);

        // Delete: uploader only.
        let del = format!("/v1/files/{id}");
        assert_eq!(
            fx.send("DELETE", &del, Some(&bob), None).await.0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            fx.send("DELETE", &del, Some(&carol), None).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            fx.send("DELETE", &del, Some(&alice), None).await.0,
            StatusCode::NO_CONTENT
        );
        assert_eq!(fx.get(&del, Some(&alice)).await.0, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn file_on_disk_missing_is_404() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        let alice = fx.login("alice").await;
        let (_, f) = upload_req(&fx, "/v1/files?conv=%23lab", &alice, b"hi".to_vec()).await;
        let id = f["id"].as_str().unwrap();
        std::fs::remove_file(fx.state.files_dir.join(id)).unwrap();
        assert_eq!(
            fx.get(&format!("/v1/files/{id}"), Some(&alice)).await.0,
            StatusCode::NOT_FOUND
        );
        // A directory where the file should be is a server error.
        std::fs::create_dir(fx.state.files_dir.join(id)).unwrap();
        assert_eq!(
            fx.get(&format!("/v1/files/{id}"), Some(&alice)).await.0,
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

    #[tokio::test]
    async fn ingest_links_files_to_messages() {
        let fx = Fx::new();
        fx.feed(rec("j1", "JOIN", "alice", "#lab", "", json!({})));
        fx.feed(rec("j2", "JOIN", "bob", "#lab", "", json!({})));
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;
        let uri = "/v1/files?conv=%23lab&name=c.png";
        let (_, f) = upload_req(&fx, uri, &alice, PNG.to_vec()).await;
        let id = f["id"].as_str().unwrap().to_string();
        let url = f["url"].as_str().unwrap().to_string();
        let tag = json!({ "+dsc/file": id });
        fx.feed(rec("m1", "PRIVMSG", "alice", "#lab", &url, tag.clone()));
        // Wrong sender, wrong conversation, unknown id: no link.
        fx.feed(rec("m2", "PRIVMSG", "bob", "#lab", &url, tag.clone()));
        fx.feed(rec("m3", "PRIVMSG", "alice", "bob", &url, tag));
        fx.feed(rec(
            "m4",
            "PRIVMSG",
            "alice",
            "#lab",
            "x",
            json!({"+dsc/file": "zz"}),
        ));

        let (s, b) = fx
            .get("/v1/channels/%23lab/tags?msgids=m1,m2,m4", Some(&bob))
            .await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["messages"][0]["file"]["id"], id.as_str());
        assert_eq!(b["messages"][0]["file"]["name"], "c.png");
        assert!(b["messages"][1]["file"].is_null());
        assert!(b["messages"][2]["file"].is_null());
        let (_, b) = fx.get("/v1/messages?conv=%40alice", Some(&bob)).await;
        assert!(b["messages"][0]["file"].is_null());
        let (_, b) = fx.get("/v1/messages?conv=%23lab", Some(&bob)).await;
        assert_eq!(b["messages"][0]["file"]["conv"], "#lab");
    }
}
