//! Lets the page play a message's video while it downloads: `stream://localhost/<message id>`
//! (`http://stream.localhost/…` on Windows) passes each stretch the player asks for on to the
//! sidecar, which fetches and decrypts it.

use std::time::Duration;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use tauri::http::{Request, Response, StatusCode, header};
use tauri::{AppHandle, Manager, UriSchemeContext, UriSchemeResponder, Wry};

use crate::sidecar::Sidecar;

pub const SCHEME: &str = "stream";

/// Usually well under a second, but a video that cannot be read in parts is downloaded whole first.
const LIMIT: Duration = Duration::from_secs(900);

pub fn answer(ctx: UriSchemeContext<'_, Wry>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = ctx.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let response = respond(&app, &request).await.unwrap_or_else(|(status, reason)| {
            eprintln!("[stream] {status}: {reason}");
            plain(status)
        });
        responder.respond(response);
    });
}

fn plain(status: StatusCode) -> Response<Vec<u8>> {
    let mut response = Response::new(Vec::new());
    *response.status_mut() = status;
    response
}

/// `bytes=<start>-<last>`, the last byte included; players leave it out to get everything.
fn parse_range(range: &str) -> Option<(u64, Option<u64>)> {
    let (start, last) = range.strip_prefix("bytes=")?.split_once('-')?;
    let last = if last.is_empty() { None } else { Some(last.parse().ok()?) };
    let start = start.parse().ok()?;
    last.is_none_or(|last| last >= start).then_some((start, last))
}

async fn respond(app: &AppHandle, request: &Request<Vec<u8>>) -> Result<Response<Vec<u8>>, (StatusCode, String)> {
    let id = request.uri().path().trim_matches('/');
    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) {
        return Err((StatusCode::NOT_FOUND, "not a message id".into()));
    }
    let (start, last) = match request.headers().get(header::RANGE) {
        None => (0, None),
        Some(range) => range
            .to_str()
            .ok()
            .and_then(parse_range)
            .ok_or((StatusCode::RANGE_NOT_SATISFIABLE, "unreadable range".to_string()))?,
    };
    let params = json!({ "messageId": id, "start": start, "end": last.map(|last| last.saturating_add(1)) });
    let part = app
        .state::<Sidecar>()
        .request(app, "media.read", params, LIMIT)
        .await
        .map_err(|reason| (StatusCode::BAD_GATEWAY, reason))?;
    let size = part.get("size").and_then(Value::as_u64).unwrap_or(0);
    let bytes = part
        .get("data")
        .and_then(Value::as_str)
        .and_then(|data| STANDARD.decode(data).ok())
        .ok_or((StatusCode::BAD_GATEWAY, "unreadable answer".to_string()))?;
    if bytes.is_empty() {
        return Err((StatusCode::RANGE_NOT_SATISFIABLE, format!("{start} of {size}")));
    }
    // Shorter than asked for: the player then asks for the rest.
    Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_TYPE, "video/mp4")
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, bytes.len())
        .header(header::CONTENT_RANGE, format!("bytes {start}-{}/{size}", start + bytes.len() as u64 - 1))
        .header(header::CACHE_CONTROL, "no-store")
        .body(bytes)
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::parse_range;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-"), Some((0, None)));
        assert_eq!(parse_range("bytes=5-9"), Some((5, Some(9))));
        assert_eq!(parse_range("bytes=9-5"), None);
        assert_eq!(parse_range("bytes=-32"), None);
        assert_eq!(parse_range("0-1"), None);
    }
}
