//! Custom emoji: small images under a short name, shared by every account.
//!
//! - Names match `[a-z0-9_-]{2,32}` and are checked before any lookup.
//! - Images are at most [`MAX_EMOJI_BYTES`] and must be PNG, JPEG, GIF, or
//!   WebP by magic bytes (the client's declared type is ignored).
//! - Bytes are stored `0600` under a random id in `emoji_dir` (`0700`); the
//!   name is never used as a path.
//! - Images are served only with a bearer token, with `nosniff` and
//!   `Content-Security-Policy: sandbox`.
//! - Only the uploader can delete an emoji.
//!
//! Uploads are `multipart/form-data` with a `name` field and an `image`
//! file field. The parser here is deliberately small and strict: one body,
//! no nesting, no transfer encodings inside parts.

use std::fs::{OpenOptions, Permissions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::Path;

use anyhow::Result;
use axum::body::Body;
use axum::extract::{Path as UrlPath, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_SECURITY_POLICY, CONTENT_TYPE,
    X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing;
use axum::{Json, Router};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};

use crate::api::{caller, with_db, ApiError, ApiResult, Shared};
use crate::clock;
use crate::files::{detect_mime, is_inline, new_id, valid_id};

/// Largest accepted emoji image, in bytes (256 KiB).
pub const MAX_EMOJI_BYTES: usize = 256 * 1024;
/// Room for multipart framing and the name field on top of the image.
const FORM_OVERHEAD: usize = 8 * 1024;
/// Most parts accepted in one upload form.
const MAX_PARTS: usize = 8;
/// Shortest and longest emoji name.
pub const MIN_NAME: usize = 2;
pub const MAX_NAME: usize = 32;

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS emoji (
    name TEXT PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    uploader TEXT NOT NULL,
    uploader_key TEXT NOT NULL,
    ts TEXT NOT NULL
);
";

pub fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    Ok(())
}

/// Create the emoji directory if needed and force it to `0700`.
pub fn prepare_dir(dir: &Path) -> Result<()> {
    crate::files::prepare_dir(dir)
}

/// Whether `name` is a valid emoji name: `[a-z0-9_-]{2,32}`.
pub fn valid_name(name: &str) -> bool {
    (MIN_NAME..=MAX_NAME).contains(&name.len())
        && name
            .bytes()
            .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'))
}

/// A custom emoji as returned by the API.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Emoji {
    pub name: String,
    pub mime: String,
    pub size: i64,
    pub uploader: String,
    pub ts: String,
    pub url: String,
    #[serde(skip)]
    pub id: String,
    #[serde(skip)]
    pub uploader_key: String,
}

const COLS: &str = "name, id, mime, size, uploader, uploader_key, ts";

fn row_to_emoji(r: &rusqlite::Row<'_>) -> rusqlite::Result<Emoji> {
    let name: String = r.get(0)?;
    Ok(Emoji {
        url: format!("/v1/emoji/{name}/image"),
        name,
        id: r.get(1)?,
        mime: r.get(2)?,
        size: r.get(3)?,
        uploader: r.get(4)?,
        uploader_key: r.get(5)?,
        ts: r.get(6)?,
    })
}

/// Every custom emoji, by name.
pub fn list(conn: &Connection) -> Result<Vec<Emoji>> {
    let mut stmt = conn.prepare(&format!("SELECT {COLS} FROM emoji ORDER BY name"))?;
    let rows = stmt
        .query_map([], row_to_emoji)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(rows)
}

/// One emoji by name, if the name is valid and taken.
pub fn get(conn: &Connection, name: &str) -> Result<Option<Emoji>> {
    if !valid_name(name) {
        return Ok(None);
    }
    Ok(conn
        .query_row(
            &format!("SELECT {COLS} FROM emoji WHERE name = ?1"),
            params![name],
            row_to_emoji,
        )
        .optional()?)
}

/// Why an upload was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    BadName,
    Empty,
    TooLarge,
    NotImage,
    Taken,
}

impl Refused {
    fn api_error(self) -> ApiError {
        match self {
            Refused::BadName => ApiError::bad_request("name must match [a-z0-9_-]{2,32}"),
            Refused::Empty => ApiError::bad_request("empty image"),
            Refused::TooLarge => {
                ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "emoji image too large")
            }
            Refused::NotImage => ApiError::new(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "image must be PNG, JPEG, GIF, or WebP",
            ),
            Refused::Taken => ApiError::new(StatusCode::CONFLICT, "emoji name already taken"),
        }
    }
}

/// Store `bytes` as emoji `name` uploaded by `uploader`.
pub fn create(
    conn: &Connection,
    dir: &Path,
    name: &str,
    uploader: &str,
    bytes: &[u8],
) -> Result<Result<Emoji, Refused>> {
    if !valid_name(name) {
        return Ok(Err(Refused::BadName));
    }
    if bytes.is_empty() {
        return Ok(Err(Refused::Empty));
    }
    if bytes.len() > MAX_EMOJI_BYTES {
        return Ok(Err(Refused::TooLarge));
    }
    let mime = detect_mime(bytes);
    if !is_inline(mime) {
        return Ok(Err(Refused::NotImage));
    }
    if get(conn, name)?.is_some() {
        return Ok(Err(Refused::Taken));
    }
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
        return Err(anyhow::Error::new(e).context("write emoji"));
    }
    let ts = clock::now_ts();
    let key = uploader.to_ascii_lowercase();
    let inserted = conn.execute(
        "INSERT INTO emoji (name, id, mime, size, uploader, uploader_key, ts)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![name, id, mime, bytes.len() as i64, uploader, key, ts],
    );
    if let Err(e) = inserted {
        let _ = std::fs::remove_file(&path);
        if let rusqlite::Error::SqliteFailure(f, _) = &e {
            if f.code == rusqlite::ErrorCode::ConstraintViolation {
                return Ok(Err(Refused::Taken));
            }
        }
        return Err(e.into());
    }
    Ok(Ok(Emoji {
        url: format!("/v1/emoji/{name}/image"),
        name: name.to_string(),
        id,
        mime: mime.to_string(),
        size: bytes.len() as i64,
        uploader: uploader.to_string(),
        uploader_key: key,
        ts,
    }))
}

/// Remove an emoji's row and its bytes.
pub fn remove(conn: &Connection, dir: &Path, emoji: &Emoji) -> Result<()> {
    conn.execute("DELETE FROM emoji WHERE name = ?1", params![emoji.name])?;
    if valid_id(&emoji.id) {
        match std::fs::remove_file(dir.join(&emoji.id)) {
            Err(e) if e.kind() != ErrorKind::NotFound => return Err(e.into()),
            _ => {}
        }
    }
    Ok(())
}

/// An emoji and its bytes, if it exists and its file is present.
fn read(conn: &Connection, dir: &Path, name: &str) -> Result<Option<(Emoji, Vec<u8>)>> {
    let Some(e) = get(conn, name)? else {
        return Ok(None);
    };
    if !valid_id(&e.id) {
        return Ok(None);
    }
    match std::fs::read(dir.join(&e.id)) {
        Ok(bytes) => Ok(Some((e, bytes))),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}

// ---------------------------------------------------------------- multipart

/// One `multipart/form-data` part.
#[derive(Debug, PartialEq, Eq)]
pub struct Part<'a> {
    /// The `name` parameter of `Content-Disposition`.
    pub name: String,
    /// Whether the part declared a `filename` (a file field).
    pub is_file: bool,
    pub data: &'a [u8],
}

/// The `boundary` parameter of a `multipart/form-data` content type.
pub fn form_boundary(content_type: &str) -> Option<String> {
    let mut it = content_type.split(';');
    let kind = it.next()?.trim();
    if !kind.eq_ignore_ascii_case("multipart/form-data") {
        return None;
    }
    for param in it {
        let Some((k, v)) = param.split_once('=') else {
            continue;
        };
        if !k.trim().eq_ignore_ascii_case("boundary") {
            continue;
        }
        let v = v.trim();
        let v = v
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .unwrap_or(v);
        // RFC 2046: 1 to 70 characters, no trailing space.
        let ok = (1..=70).contains(&v.len())
            && !v.ends_with(' ')
            && v.bytes().all(|b| b.is_ascii_graphic() || b == b' ');
        return ok.then(|| v.to_string());
    }
    None
}

fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from > hay.len() {
        return None;
    }
    hay[from..]
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| p + from)
}

/// A parameter (`name="x"`) from a `Content-Disposition` value.
fn disposition_param(value: &str, key: &str) -> Option<String> {
    for param in value.split(';').skip(1) {
        let Some((k, v)) = param.split_once('=') else {
            continue;
        };
        if k.trim().eq_ignore_ascii_case(key) {
            let v = v.trim();
            let v = v
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
                .unwrap_or(v);
            return Some(v.to_string());
        }
    }
    None
}

/// Split a `multipart/form-data` body into parts. Errors are short reasons
/// suitable for a 400 response.
pub fn parse_form<'a>(boundary: &str, body: &'a [u8]) -> Result<Vec<Part<'a>>, &'static str> {
    let delim = format!("--{boundary}").into_bytes();
    let mut close = b"\r\n".to_vec();
    close.extend_from_slice(&delim);
    // The first delimiter starts the body or follows a preamble line.
    let first = if body.starts_with(&delim) {
        0
    } else {
        find(body, &close, 0).ok_or("malformed multipart body")? + 2
    };
    let mut pos = first + delim.len();
    let mut parts = Vec::new();
    loop {
        let rest = &body[pos..];
        if rest.starts_with(b"--") {
            return Ok(parts);
        }
        if !rest.starts_with(b"\r\n") {
            return Err("malformed multipart body");
        }
        pos += 2;
        if parts.len() >= MAX_PARTS {
            return Err("too many form parts");
        }
        let head_end = find(body, b"\r\n\r\n", pos).ok_or("malformed multipart body")?;
        let head = std::str::from_utf8(&body[pos..head_end]).map_err(|_| "malformed part header")?;
        let mut name = None;
        let mut is_file = false;
        for line in head.split("\r\n") {
            let Some((k, v)) = line.split_once(':') else {
                return Err("malformed part header");
            };
            if k.trim().eq_ignore_ascii_case("content-disposition") {
                let v = v.trim();
                let kind = v.split(';').next().unwrap_or("").trim();
                if !kind.eq_ignore_ascii_case("form-data") {
                    return Err("malformed part header");
                }
                name = disposition_param(v, "name");
                is_file = disposition_param(v, "filename").is_some();
            }
        }
        let name = name.ok_or("form part without a name")?;
        let data_start = head_end + 4;
        let data_end = find(body, &close, data_start).ok_or("malformed multipart body")?;
        parts.push(Part {
            name,
            is_file,
            data: &body[data_start..data_end],
        });
        pos = data_end + close.len();
    }
}

/// The `name` and `image` fields of an upload form.
fn upload_fields<'a>(parts: &[Part<'a>]) -> Result<(String, &'a [u8]), &'static str> {
    let mut name = None;
    let mut image = None;
    for p in parts {
        match p.name.as_str() {
            "name" if name.is_none() && !p.is_file => {
                name = Some(std::str::from_utf8(p.data).map_err(|_| "bad name field")?);
            }
            "image" if image.is_none() => image = Some(p.data),
            "name" | "image" => return Err("duplicate form field"),
            _ => {}
        }
    }
    let name = name.ok_or("missing name field")?.trim().to_string();
    let image = image.ok_or("missing image field")?;
    Ok((name, image))
}

// ---------------------------------------------------------------- routes

pub fn routes() -> Router<Shared> {
    Router::new()
        .route("/v1/emoji", routing::get(list_emoji).post(upload))
        .route("/v1/emoji/{name}", routing::delete(delete_emoji))
        .route("/v1/emoji/{name}/image", routing::get(image))
}

async fn list_emoji(State(st): State<Shared>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    caller(&st, &headers)?;
    let all = with_db(&st, list).await?;
    Ok(Json(json!({ "emoji": all })))
}

async fn upload(
    State(st): State<Shared>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult<(StatusCode, Json<Value>)> {
    let me = caller(&st, &headers)?;
    let boundary = headers
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(form_boundary)
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "expected multipart/form-data",
            )
        })?;
    let bytes = axum::body::to_bytes(body, MAX_EMOJI_BYTES + FORM_OVERHEAD)
        .await
        .map_err(|_| Refused::TooLarge.api_error())?;
    let parts = parse_form(&boundary, &bytes).map_err(ApiError::bad_request)?;
    let (name, image) = upload_fields(&parts).map_err(ApiError::bad_request)?;
    let image = image.to_vec();
    let dir = st.emoji_dir.clone();
    let made = with_db(&st, move |c| create(c, &dir, &name, &me, &image))
        .await?
        .map_err(Refused::api_error)?;
    tracing::info!(name = %made.name, size = made.size, "emoji uploaded");
    Ok((StatusCode::CREATED, Json(json!(made))))
}

async fn image(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(name): UrlPath<String>,
) -> ApiResult<Response> {
    caller(&st, &headers)?;
    if !valid_name(&name) {
        return Err(ApiError::not_found());
    }
    let dir = st.emoji_dir.clone();
    let (_, bytes) = with_db(&st, move |c| read(c, &dir, &name))
        .await?
        .ok_or_else(ApiError::not_found)?;
    // Re-detect from the bytes on disk; only the four image types are served.
    let mime = match detect_mime(&bytes) {
        m if is_inline(m) => m,
        _ => return Err(ApiError::not_found()),
    };
    let mut resp = (StatusCode::OK, bytes).into_response();
    let h = resp.headers_mut();
    h.insert(CONTENT_TYPE, HeaderValue::from_static(mime));
    h.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox"));
    h.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    h.insert(CONTENT_DISPOSITION, HeaderValue::from_static("inline"));
    Ok(resp)
}

enum Removal {
    Done,
    NotFound,
    Forbidden,
}

async fn delete_emoji(
    State(st): State<Shared>,
    headers: HeaderMap,
    UrlPath(name): UrlPath<String>,
) -> ApiResult<StatusCode> {
    let me = caller(&st, &headers)?;
    let dir = st.emoji_dir.clone();
    let outcome = with_db(&st, move |c| {
        let Some(e) = get(c, &name)? else {
            return Ok(Removal::NotFound);
        };
        if e.uploader_key != me.to_ascii_lowercase() {
            return Ok(Removal::Forbidden);
        }
        remove(c, &dir, &e)?;
        Ok(Removal::Done)
    })
    .await?;
    match outcome {
        Removal::Done => Ok(StatusCode::NO_CONTENT),
        Removal::NotFound => Err(ApiError::not_found()),
        Removal::Forbidden => Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "only the uploader can delete an emoji",
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testutil::Fx;
    use axum::http::header::AUTHORIZATION;
    use axum::http::Request;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR emoji";
    const GIF: &[u8] = b"GIF89a tiny";
    const B: &str = "----emojiBoundary7x";

    /// A form body: (field, filename, bytes).
    fn form(parts: &[(&str, Option<&str>, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        for (field, file, data) in parts {
            out.extend_from_slice(format!("--{B}\r\n").as_bytes());
            let disp = match file {
                Some(f) => format!(
                    "Content-Disposition: form-data; name=\"{field}\"; filename=\"{f}\"\r\n\
                     Content-Type: image/svg+xml\r\n"
                ),
                None => format!("Content-Disposition: form-data; name=\"{field}\"\r\n"),
            };
            out.extend_from_slice(disp.as_bytes());
            out.extend_from_slice(b"\r\n");
            out.extend_from_slice(data);
            out.extend_from_slice(b"\r\n");
        }
        out.extend_from_slice(format!("--{B}--\r\n").as_bytes());
        out
    }

    fn emoji_form(name: &str, image: &[u8]) -> Vec<u8> {
        form(&[("name", None, name.as_bytes()), ("image", Some("x.png"), image)])
    }

    async fn post(fx: &Fx, token: Option<&str>, ct: &str, body: Vec<u8>) -> (StatusCode, Value) {
        let mut b = Request::builder()
            .method("POST")
            .uri("/v1/emoji")
            .header(CONTENT_TYPE, ct);
        if let Some(t) = token {
            b = b.header(AUTHORIZATION, format!("Bearer {t}"));
        }
        let (s, _, bytes) = fx.raw(b.body(Body::from(body)).unwrap()).await;
        (s, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
    }

    fn ct() -> String {
        format!("multipart/form-data; boundary={B}")
    }

    #[test]
    fn names() {
        let (z32, z33) = ("z".repeat(32), "z".repeat(33));
        for ok in ["ok", "party_parrot", "a-b", "x9", z32.as_str()] {
            assert!(valid_name(ok), "{ok}");
        }
        for bad in ["a", "", "Caps", "has space", "dot.dot", "../x", "é_x", z33.as_str(), ":x:"] {
            assert!(!valid_name(bad), "{bad}");
        }
    }

    #[test]
    fn boundaries() {
        assert_eq!(form_boundary(&ct()).as_deref(), Some(B));
        assert_eq!(
            form_boundary("Multipart/Form-Data; charset=utf-8; boundary=\"a b\"").as_deref(),
            Some("a b")
        );
        assert!(form_boundary("application/json").is_none());
        assert!(form_boundary("multipart/form-data").is_none());
        assert!(form_boundary("multipart/form-data; boundary=").is_none());
        let long = format!("multipart/form-data; boundary={}", "x".repeat(71));
        assert!(form_boundary(&long).is_none());
    }

    #[test]
    fn form_parsing() {
        let body = emoji_form("wave", PNG);
        let parts = parse_form(B, &body).unwrap();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].name, "name");
        assert!(!parts[0].is_file);
        assert_eq!(parts[0].data, b"wave");
        assert_eq!(parts[1].name, "image");
        assert!(parts[1].is_file);
        assert_eq!(parts[1].data, PNG);
        assert_eq!(upload_fields(&parts).unwrap(), ("wave".to_string(), PNG));

        // A preamble before the first delimiter is skipped.
        let mut pre = b"ignored preamble\r\n".to_vec();
        pre.extend_from_slice(&body);
        assert_eq!(parse_form(B, &pre).unwrap().len(), 2);

        // Image bytes containing CRLF and dashes survive.
        let tricky = b"\x89PNG\r\n\x1a\n\r\n--not-the-boundary\r\n";
        let tricky_body = emoji_form("x1", tricky);
        let parts = parse_form(B, &tricky_body).unwrap();
        assert_eq!(parts[1].data, tricky);

        for bad in [
            b"no delimiter at all".to_vec(),
            format!("--{B}\r\nContent-Disposition: form-data; name=\"a\"\r\n\r\nunterminated").into_bytes(),
            format!("--{B}\r\nno colon here\r\n\r\nx\r\n--{B}--").into_bytes(),
            format!("--{B}\r\nContent-Disposition: attachment; name=\"a\"\r\n\r\nx\r\n--{B}--").into_bytes(),
            format!("--{B}\r\nContent-Type: text/plain\r\n\r\nx\r\n--{B}--").into_bytes(),
            format!("--{B}garbage").into_bytes(),
        ] {
            assert!(parse_form(B, &bad).is_err(), "{}", String::from_utf8_lossy(&bad));
        }
        let many: Vec<(&str, Option<&str>, &[u8])> = (0..9).map(|_| ("x", None, &b"1"[..])).collect();
        assert_eq!(parse_form(B, &form(&many)), Err("too many form parts"));

        let no_name = form(&[("image", Some("a"), PNG)]);
        let parts = parse_form(B, &no_name).unwrap();
        assert_eq!(upload_fields(&parts), Err("missing name field"));
        let no_image = form(&[("name", None, &b"ab"[..])]);
        let parts = parse_form(B, &no_image).unwrap();
        assert_eq!(upload_fields(&parts), Err("missing image field"));
        let dup = form(&[("name", None, &b"ab"[..]), ("name", None, &b"cd"[..])]);
        let parts = parse_form(B, &dup).unwrap();
        assert_eq!(upload_fields(&parts), Err("duplicate form field"));
    }

    #[test]
    fn create_checks_and_permissions() {
        let fx = Fx::new();
        let conn = fx.state.db.lock().unwrap();
        let dir = &fx.state.emoji_dir;
        let mode = std::fs::metadata(dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700, "emoji dir is private");

        let e = create(&conn, dir, "wave", "Alice", PNG).unwrap().unwrap();
        assert_eq!(e.mime, "image/png");
        assert_eq!(e.url, "/v1/emoji/wave/image");
        assert!(valid_id(&e.id));
        let mode = std::fs::metadata(dir.join(&e.id)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let r = |name: &str, bytes: &[u8]| create(&conn, dir, name, "bob", bytes).unwrap().unwrap_err();
        assert_eq!(r("wave", GIF), Refused::Taken);
        assert_eq!(r("Bad", GIF), Refused::BadName);
        assert_eq!(r("ok", b""), Refused::Empty);
        assert_eq!(r("ok", b"<svg onload=alert(1)>"), Refused::NotImage);
        assert_eq!(r("ok", b"%PDF-1.7"), Refused::NotImage);
        let mut big = PNG.to_vec();
        big.resize(MAX_EMOJI_BYTES + 1, 0);
        assert_eq!(r("ok", &big), Refused::TooLarge);
        big.truncate(MAX_EMOJI_BYTES);
        assert!(create(&conn, dir, "big", "bob", &big).unwrap().is_ok());
        // Refusals leave nothing on disk.
        assert_eq!(std::fs::read_dir(dir).unwrap().count(), 2);

        let names: Vec<_> = list(&conn).unwrap().into_iter().map(|e| e.name).collect();
        assert_eq!(names, ["big", "wave"]);
        remove(&conn, dir, &e).unwrap();
        assert!(get(&conn, "wave").unwrap().is_none());
        assert!(!dir.join(&e.id).exists());
        remove(&conn, dir, &e).unwrap();
    }

    #[tokio::test]
    async fn crud_over_http() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let bob = fx.login("bob").await;

        let (s, b) = fx.get("/v1/emoji", Some(&alice)).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(b["emoji"], json!([]));
        assert_eq!(fx.get("/v1/emoji", None).await.0, StatusCode::UNAUTHORIZED);

        let (s, e) = post(&fx, Some(&alice), &ct(), emoji_form("party_parrot", GIF)).await;
        assert_eq!(s, StatusCode::CREATED, "{e}");
        assert_eq!(e["name"], "party_parrot");
        assert_eq!(e["mime"], "image/gif");
        assert_eq!(e["uploader"], "alice");
        assert_eq!(e["url"], "/v1/emoji/party_parrot/image");
        assert!(e.get("id").is_none(), "storage id stays private");

        let (_, b) = fx.get("/v1/emoji", Some(&bob)).await;
        assert_eq!(b["emoji"][0]["name"], "party_parrot");

        // Anyone signed in fetches the image, with safe headers.
        let req = Request::builder()
            .uri("/v1/emoji/party_parrot/image")
            .header(AUTHORIZATION, format!("Bearer {bob}"))
            .body(Body::empty())
            .unwrap();
        let (s, h, bytes) = fx.raw(req).await;
        assert_eq!(s, StatusCode::OK);
        assert_eq!(bytes, GIF);
        assert_eq!(h[CONTENT_TYPE], "image/gif");
        assert_eq!(h[X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(h[CONTENT_SECURITY_POLICY], "sandbox");
        assert_eq!(h[CACHE_CONTROL], "private, no-store");
        let anon = fx.get("/v1/emoji/party_parrot/image", None).await.0;
        assert_eq!(anon, StatusCode::UNAUTHORIZED);
        for u in ["/v1/emoji/nope/image", "/v1/emoji/..%2Fx/image", "/v1/emoji/A/image"] {
            assert_eq!(fx.get(u, Some(&bob)).await.0, StatusCode::NOT_FOUND, "{u}");
        }

        // Upload refusals.
        let cases: Vec<(Vec<u8>, StatusCode)> = vec![
            (emoji_form("party_parrot", PNG), StatusCode::CONFLICT),
            (emoji_form("Nope", PNG), StatusCode::BAD_REQUEST),
            (emoji_form("x", PNG), StatusCode::BAD_REQUEST),
            (emoji_form("svg", b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>"), StatusCode::UNSUPPORTED_MEDIA_TYPE),
            (emoji_form("html", b"<!doctype html><script>x</script>"), StatusCode::UNSUPPORTED_MEDIA_TYPE),
            (emoji_form("empty", b""), StatusCode::BAD_REQUEST),
            (form(&[("name", None, &b"only"[..])]), StatusCode::BAD_REQUEST),
            (b"not multipart".to_vec(), StatusCode::BAD_REQUEST),
        ];
        for (body, want) in cases {
            assert_eq!(post(&fx, Some(&bob), &ct(), body).await.0, want);
        }
        let mut big = PNG.to_vec();
        big.resize(MAX_EMOJI_BYTES + 1, 0);
        let (s, _) = post(&fx, Some(&bob), &ct(), emoji_form("big", &big)).await;
        assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);
        let huge = vec![0u8; MAX_EMOJI_BYTES + FORM_OVERHEAD + 1];
        let (s, _) = post(&fx, Some(&bob), &ct(), huge).await;
        assert_eq!(s, StatusCode::PAYLOAD_TOO_LARGE);
        let (s, _) = post(&fx, Some(&bob), "application/octet-stream", PNG.to_vec()).await;
        assert_eq!(s, StatusCode::UNSUPPORTED_MEDIA_TYPE);
        let (s, _) = post(&fx, None, &ct(), emoji_form("anon", PNG)).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED);
        // Only the one good upload is on disk.
        assert_eq!(std::fs::read_dir(&fx.state.emoji_dir).unwrap().count(), 1);

        // Delete: uploader only.
        let del = "/v1/emoji/party_parrot";
        assert_eq!(fx.send("DELETE", del, Some(&bob), None).await.0, StatusCode::FORBIDDEN);
        assert_eq!(fx.send("DELETE", del, None, None).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(fx.send("DELETE", del, Some(&alice), None).await.0, StatusCode::NO_CONTENT);
        assert_eq!(fx.send("DELETE", del, Some(&alice), None).await.0, StatusCode::NOT_FOUND);
        assert_eq!(
            fx.get("/v1/emoji/party_parrot/image", Some(&bob)).await.0,
            StatusCode::NOT_FOUND
        );
        assert_eq!(std::fs::read_dir(&fx.state.emoji_dir).unwrap().count(), 0);
        let (_, b) = fx.get("/v1/emoji", Some(&bob)).await;
        assert_eq!(b["emoji"], json!([]));
    }

    #[tokio::test]
    async fn missing_or_tampered_file_is_404() {
        let fx = Fx::new();
        let alice = fx.login("alice").await;
        let (s, _) = post(&fx, Some(&alice), &ct(), emoji_form("gone", PNG)).await;
        assert_eq!(s, StatusCode::CREATED);
        let id = {
            let conn = fx.state.db.lock().unwrap();
            get(&conn, "gone").unwrap().unwrap().id
        };
        // Bytes replaced on disk by something that is not an image.
        std::fs::write(fx.state.emoji_dir.join(&id), b"<html>").unwrap();
        let u = "/v1/emoji/gone/image";
        assert_eq!(fx.get(u, Some(&alice)).await.0, StatusCode::NOT_FOUND);
        std::fs::remove_file(fx.state.emoji_dir.join(&id)).unwrap();
        assert_eq!(fx.get(u, Some(&alice)).await.0, StatusCode::NOT_FOUND);
    }
}
