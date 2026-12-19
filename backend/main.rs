use axum::{
    Router,
    body::{Body, Bytes},
    extract::{
        Request, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{
        HeaderMap, HeaderValue, Method, StatusCode,
        header::{CONTENT_TYPE, COOKIE, HOST, ORIGIN, SET_COOKIE, WWW_AUTHENTICATE},
    },
    response::{IntoResponse, Response},
    routing::{any, get, post},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    env,
    net::SocketAddr,
    path::Path,
    process,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime},
};
use tokio::sync::broadcast;

mod static_files;

use static_files::DIST_DIR;

const VERSION: &str = concat!(
    "v",
    env!("PKG_VERSION"),
    "-",
    env!("GIT_HASH"),
    " (",
    env!("BUILD_DATE"),
    ")",
);

const SWITCHBOT_API: &str = "https://api.switch-bot.com";
const JSON_CT: &str = "application/json";
const MAX_BODY_BYTES: usize = 1024 * 1024;
const DEFAULT_CACHE_TTL_SECS: u64 = 5;
/// Webhooks are unauthenticated, so a forged deviceMac must not grow the cache
/// without limit.
const MAX_CACHE_ENTRIES: usize = 512;
const SESSION_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// Doubled per consecutive failure. Attempts are serialized, so this is the real
/// cost of a guess.
const LOGIN_BASE_DELAY: Duration = Duration::from_millis(500);
const LOGIN_MAX_DELAY: Duration = Duration::from_secs(30);
/// Paths `WEBHOOK_URL` may not use, nested ones included; keep in step with `main`.
const RESERVED_PATHS: &[&str] = &["/api", "/auth", "/config", "/locales", "/ws"];
/// Also how long a cache slot's generation matters; see `make_room`.
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(30);

fn die(msg: impl std::fmt::Display) -> ! {
    eprintln!("Error: {msg}");
    process::exit(1);
}

/// None when unset or blank: `PORT=` means unset rather than empty.
fn env_opt(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// An unparsable value is fatal rather than silently defaulted.
fn env_parsed<T: std::str::FromStr>(name: &str, default: T) -> T {
    let Some(raw) = env_opt(name) else {
        return default;
    };
    raw.parse()
        .unwrap_or_else(|_| die(format!("{name} is not a valid value: {raw:?}")))
}

struct CacheEntry {
    fetched: Instant,
    body: Bytes,
}

/// `generation` counts invalidations and outlives the body, so a response fetched
/// before one is recognized as stale.
struct Slot {
    entry: Option<CacheEntry>,
    generation: u64,
    touched: Instant,
    /// Held across the upstream request, so concurrent readers cost a single call.
    gate: Arc<tokio::sync::Mutex<()>>,
}

impl Default for Slot {
    fn default() -> Self {
        Self {
            entry: None,
            generation: 0,
            touched: Instant::now(),
            gate: Arc::new(tokio::sync::Mutex::new(())),
        }
    }
}

/// Digest of an auth cookie, so nothing in memory can be replayed as one.
type SessionId = [u8; 32];

enum Session {
    /// Authentication is disabled.
    Open,
    Active(SessionId),
}

/// Live sessions and their expiry. In memory only, so a restart logs everyone out.
#[derive(Default)]
struct Sessions(Mutex<HashMap<SessionId, Instant>>);

impl Sessions {
    fn is_live(&self, id: &SessionId) -> bool {
        lock(&self.0)
            .get(id)
            .is_some_and(|expires| *expires > Instant::now())
    }

    /// Also drops expired sessions, which bounds the map.
    fn start(&self, id: SessionId) {
        let now = Instant::now();
        let mut sessions = lock(&self.0);
        sessions.retain(|_, expires| *expires > now);
        sessions.insert(id, now + SESSION_TTL);
    }

    fn revoke(&self, ids: impl Iterator<Item = SessionId>) {
        let mut sessions = lock(&self.0);
        for id in ids {
            sessions.remove(&id);
        }
    }
}

struct AppState {
    token: HeaderValue,
    secret: String,
    client: reqwest::Client,
    /// SHA-256 hash (base64url) of AUTH_TOKEN. None disables authentication.
    auth_hash: Option<String>,
    sessions: Sessions,
    /// Consecutive failures. An async mutex, so guesses cannot run in parallel.
    login_gate: tokio::sync::Mutex<u32>,
    realtime: bool,
    /// Webhook events for the WebSocket clients.
    events: broadcast::Sender<String>,
    /// Keyed by deviceId.
    status_cache: Mutex<HashMap<String, Slot>>,
    /// Zero disables caching.
    cache_ttl: Duration,
}

fn json_response(status: StatusCode, body: impl Into<Body>) -> Response {
    (status, [(CONTENT_TYPE, JSON_CT)], body.into()).into_response()
}

fn error_response(status: StatusCode) -> Response {
    let code = status.as_u16();
    json_response(
        status,
        format!(r#"{{"statusCode":{code},"message":"{status}"}}"#),
    )
}

fn hash_token(token: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(token.as_bytes()))
}

/// Compares digests to prevent timing attacks.
fn eq_hashed(a: &str, b: &str) -> bool {
    Sha256::digest(a.as_bytes()) == Sha256::digest(b.as_bytes())
}

fn session_id(cookie_value: &str) -> SessionId {
    Sha256::digest(cookie_value.as_bytes()).into()
}

fn auth_cookies(headers: &HeaderMap) -> impl Iterator<Item = &str> {
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|s| s.split(';'))
        .filter_map(|kv| kv.trim().strip_prefix("auth="))
}

/// None when authentication is enabled and no live session cookie was sent.
fn authorize(state: &AppState, headers: &HeaderMap) -> Option<Session> {
    if state.auth_hash.is_none() {
        return Some(Session::Open);
    }
    auth_cookies(headers)
        .map(session_id)
        .find(|id| state.sessions.is_live(id))
        .map(Session::Active)
}

/// Clearing (empty value, zero max-age) only works if the other attributes match.
fn auth_cookie(value: &str, max_age: u64, secure: bool) -> String {
    let secure = if secure { "; Secure" } else { "" };
    format!("auth={value}; Path=/; Max-Age={max_age}; HttpOnly; SameSite=Lax{secure}")
}

/// Origin wins when present: it is what the browser loaded the page over, and a
/// Secure cookie for an http page would never be sent back.
fn is_https(headers: &HeaderMap) -> bool {
    if let Some(origin) = headers.get(ORIGIN).and_then(|v| v.to_str().ok()) {
        return origin.starts_with("https://");
    }
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|proto| proto.split(',').next())
        .is_some_and(|proto| proto.trim().eq_ignore_ascii_case("https"))
}

/// None when the platform RNG fails, rather than a predictable session.
fn start_session(sessions: &Sessions, headers: &HeaderMap) -> Option<HeaderValue> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    let value = URL_SAFE_NO_PAD.encode(bytes);
    let cookie = auth_cookie(&value, SESSION_TTL.as_secs(), is_https(headers));
    let cookie = HeaderValue::from_str(&cookie).ok()?;

    sessions.start(session_id(&value));
    Some(cookie)
}

/// True without an `Origin`, or when its authority matches the host.
fn origin_matches_host(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(ORIGIN).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    headers
        .get(HOST)
        .and_then(|v| v.to_str().ok())
        .and_then(|host| origin.split_once("://").map(|(_, rest)| rest == host))
        .unwrap_or(false)
}

/// True unless a browser marked this request as cross-site. A page cannot forge
/// `Sec-Fetch-Site`; older browsers fall back to `Origin`. Clients sending neither
/// (curl, scripts) pass: they carry no ambient cookie to borrow.
fn same_origin(headers: &HeaderMap) -> bool {
    if let Some(site) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        return matches!(site, "same-origin" | "none");
    }
    origin_matches_host(headers)
}

/// CORS does not cover WebSockets, so check the Origin authority as well.
fn websocket_origin_allowed(headers: &HeaderMap) -> bool {
    same_origin(headers) && origin_matches_host(headers)
}

/// A layer, so a new route cannot forget the check. Reads pass: without CORS
/// headers their responses stay unreadable.
async fn reject_cross_site(req: Request<Body>, next: axum::middleware::Next) -> Response {
    if !matches!(*req.method(), Method::GET | Method::HEAD) && !same_origin(req.headers()) {
        return error_response(StatusCode::FORBIDDEN);
    }
    next.run(req).await
}

/// The cookie carries a random value, so it is revocable and never encodes the token.
async fn login(State(state): State<Arc<AppState>>, headers: HeaderMap, body: String) -> Response {
    let Some(expected) = &state.auth_hash else {
        return error_response(StatusCode::NOT_FOUND);
    };

    // The delay only costs an attacker if concurrent guesses queue behind it.
    let mut failures = state.login_gate.lock().await;
    if !eq_hashed(&hash_token(body.trim()), expected) {
        *failures = failures.saturating_add(1);
        let delay = LOGIN_BASE_DELAY
            .saturating_mul(1 << failures.saturating_sub(1).min(6))
            .min(LOGIN_MAX_DELAY);
        // Sleep while still holding the gate so the next attempt waits too.
        tokio::time::sleep(delay).await;
        return error_response(StatusCode::UNAUTHORIZED);
    }
    *failures = 0;
    drop(failures);

    let Some(cookie) = start_session(&state.sessions, &headers) else {
        return error_response(StatusCode::INTERNAL_SERVER_ERROR);
    };
    (StatusCode::NO_CONTENT, [(SET_COOKIE, cookie)]).into_response()
}

/// Also revokes the session server-side, so a copied cookie stops working.
async fn logout(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    state
        .sessions
        .revoke(auth_cookies(&headers).map(session_id));
    let cookie = auth_cookie("", 0, is_https(&headers));
    match HeaderValue::from_str(&cookie) {
        Ok(cookie) => (StatusCode::NO_CONTENT, [(SET_COOKIE, cookie)]).into_response(),
        // The session is revoked either way, so what the client keeps is inert.
        Err(_) => StatusCode::NO_CONTENT.into_response(),
    }
}

async fn config(State(state): State<Arc<AppState>>) -> Response {
    json_response(
        StatusCode::OK,
        format!(
            r#"{{"authEnabled":{},"realtime":{}}}"#,
            state.auth_hash.is_some(),
            state.realtime,
        ),
    )
}

/// Token plus HMAC-SHA256 signature. None when the credentials cannot form valid
/// headers.
fn auth_headers(state: &AppState) -> Option<HeaderMap> {
    // A pre-epoch clock yields t=0, which SwitchBot rejects.
    let t = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .to_string();
    let nonce = uuid::Uuid::new_v4().to_string();

    let mut mac = Hmac::<Sha256>::new_from_slice(state.secret.as_bytes()).ok()?;
    mac.update(format!("{}{}{}", state.token.to_str().ok()?, t, nonce).as_bytes());
    let sign = STANDARD.encode(mac.finalize().into_bytes());

    let mut headers = HeaderMap::with_capacity(5);
    headers.insert("Authorization", state.token.clone());
    headers.insert("sign", HeaderValue::from_str(&sign).ok()?);
    headers.insert("t", HeaderValue::from_str(&t).ok()?);
    headers.insert("nonce", HeaderValue::from_str(&nonce).ok()?);
    headers.insert(
        CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf8"),
    );
    Some(headers)
}

/// Short MAC-like strings only, so a forged webhook cannot choose arbitrary keys.
fn valid_device_key(key: &str) -> bool {
    !key.is_empty()
        && key.len() <= 32
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b':' || b == b'-')
}

/// The id in `/v1.1/devices/{id}{suffix}`, ignoring any query string.
fn device_route_key(method: &Method, path: &str, expected: Method, suffix: &str) -> Option<String> {
    if method != expected {
        return None;
    }
    let path = path.split_once('?').map_or(path, |(head, _)| head);
    path.strip_prefix("/v1.1/devices/")
        .and_then(|s| s.strip_suffix(suffix))
        .filter(|id| valid_device_key(id))
        .map(str::to_owned)
}

/// The device whose cached status can answer this request.
fn status_cache_key(method: &Method, path: &str) -> Option<String> {
    device_route_key(method, path, Method::GET, "/status")
}

/// The device whose cached status this request invalidates.
fn command_cache_key(method: &Method, path: &str) -> Option<String> {
    device_route_key(method, path, Method::POST, "/commands")
}

/// The `statusCode` field of a SwitchBot response body; 100 means success.
fn status_code(body: &[u8]) -> Option<u64> {
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()?
        .get("statusCode")?
        .as_u64()
}

/// A miss carries the generation a fresh response must still match to be stored.
enum CacheLookup {
    Hit(Bytes),
    Miss(u64),
}

/// Recover from poisoning: the guarded maps cannot be left half-updated.
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Whether the cache can take this key, dropping idle slots if full. No request
/// outlives `UPSTREAM_TIMEOUT`, so past it a slot's generation guards nothing.
fn make_room(cache: &mut HashMap<String, Slot>, key: &str) -> bool {
    if cache.len() < MAX_CACHE_ENTRIES || cache.contains_key(key) {
        return true;
    }
    cache.retain(|_, slot| slot.touched.elapsed() < UPSTREAM_TIMEOUT);
    cache.len() < MAX_CACHE_ENTRIES
}

/// None when the cache is full of live entries.
fn slot_mut<'a>(cache: &'a mut HashMap<String, Slot>, key: &str) -> Option<&'a mut Slot> {
    if !make_room(cache, key) {
        return None;
    }
    let slot = cache.entry(key.to_string()).or_default();
    slot.touched = Instant::now();
    Some(slot)
}

/// Bumping the generation makes `store_status` refuse responses in flight.
fn invalidate_status(state: &AppState, key: &str) {
    let mut cache = lock(&state.status_cache);
    if let Some(slot) = slot_mut(&mut cache, key) {
        slot.generation = slot.generation.wrapping_add(1);
        slot.entry = None;
    }
}

/// Serializes upstream fetches per device. None when the cache is full.
fn status_gate(state: &AppState, key: &str) -> Option<Arc<tokio::sync::Mutex<()>>> {
    let mut cache = lock(&state.status_cache);
    slot_mut(&mut cache, key).map(|slot| slot.gate.clone())
}

fn lookup_status(state: &AppState, key: &str, ttl: Duration) -> CacheLookup {
    let cache = lock(&state.status_cache);
    let Some(slot) = cache.get(key) else {
        return CacheLookup::Miss(0);
    };
    match &slot.entry {
        Some(entry) if entry.fetched.elapsed() < ttl => CacheLookup::Hit(entry.body.clone()),
        _ => CacheLookup::Miss(slot.generation),
    }
}

/// Refused if the device was invalidated while the request was in flight.
fn store_status(state: &AppState, key: &str, generation: u64, body: Bytes) {
    let mut cache = lock(&state.status_cache);
    if let Some(slot) = slot_mut(&mut cache, key)
        && slot.generation == generation
    {
        slot.entry = Some(CacheEntry {
            fetched: Instant::now(),
            body,
        });
    }
}

/// The gate rides along so it outlives `store_status`; released early, the next
/// reader would start a second call.
struct PendingFetch {
    key: String,
    generation: u64,
    _gate: Option<tokio::sync::OwnedMutexGuard<()>>,
}

enum StatusSource {
    Cached(Bytes),
    Upstream(PendingFetch),
}

/// Waits out any fetch already in flight for the device.
async fn resolve_status(state: &AppState, key: String) -> StatusSource {
    if let CacheLookup::Hit(body) = lookup_status(state, &key, state.cache_ttl) {
        return StatusSource::Cached(body);
    }
    let gate = match status_gate(state, &key) {
        Some(gate) => Some(gate.lock_owned().await),
        None => None,
    };
    // The fetch we queued behind may have answered this request too.
    match lookup_status(state, &key, state.cache_ttl) {
        CacheLookup::Hit(body) => StatusSource::Cached(body),
        CacheLookup::Miss(generation) => StatusSource::Upstream(PendingFetch {
            key,
            generation,
            _gate: gate,
        }),
    }
}

async fn api_proxy(State(state): State<Arc<AppState>>, req: Request<Body>) -> Response {
    let (parts, body) = req.into_parts();
    if authorize(&state, &parts.headers).is_none() {
        // Lets the frontend tell our rejection from an upstream 401.
        let mut resp = error_response(StatusCode::UNAUTHORIZED);
        resp.headers_mut()
            .insert(WWW_AUTHENTICATE, HeaderValue::from_static("Cookie"));
        return resp;
    }

    // `nest_service` already stripped the `/api` prefix.
    let upstream_path = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("/");
    let url = format!("{SWITCHBOT_API}{upstream_path}");

    let (cache_key, invalidate_key) = if state.cache_ttl.is_zero() {
        (None, None)
    } else {
        (
            status_cache_key(&parts.method, upstream_path),
            command_cache_key(&parts.method, upstream_path),
        )
    };

    // Read first: `pending` holds a gate that must not span a client upload.
    let body_bytes = match axum::body::to_bytes(body, MAX_BODY_BYTES).await {
        Ok(b) => b,
        Err(_) => return error_response(StatusCode::BAD_REQUEST),
    };

    let mut pending = None;
    if let Some(key) = cache_key {
        match resolve_status(&state, key).await {
            StatusSource::Cached(body) => return json_response(StatusCode::OK, body),
            StatusSource::Upstream(fetch) => pending = Some(fetch),
        }
    }

    let Some(headers) = auth_headers(&state) else {
        return error_response(StatusCode::INTERNAL_SERVER_ERROR);
    };
    let mut rb = state.client.request(parts.method, &url).headers(headers);
    if !body_bytes.is_empty() {
        rb = rb.body(body_bytes);
    }

    let resp = match rb.send().await {
        Ok(resp) => resp,
        Err(e) => {
            eprintln!("Proxy error: {e}");
            return error_response(StatusCode::BAD_GATEWAY);
        }
    };
    let status = resp.status();
    let Ok(bytes) = resp.bytes().await else {
        return error_response(StatusCode::BAD_GATEWAY);
    };
    // Errors and rate limits must neither be cached nor count as a change.
    if status == StatusCode::OK && status_code(&bytes) == Some(100) {
        if let Some(key) = invalidate_key {
            invalidate_status(&state, &key);
        }
        if let Some(fetch) = &pending {
            store_status(&state, &fetch.key, fetch.generation, bytes.clone());
        }
    }
    json_response(status, bytes)
}

async fn ws_handler(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    if !websocket_origin_allowed(&headers) {
        return error_response(StatusCode::FORBIDDEN);
    }
    let Some(session) = authorize(&state, &headers) else {
        return error_response(StatusCode::UNAUTHORIZED);
    };
    ws.on_upgrade(move |socket| handle_socket(socket, state, session))
}

async fn handle_socket(mut socket: WebSocket, state: Arc<AppState>, session: Session) {
    let mut rx = state.events.subscribe();
    let mut ping_interval = tokio::time::interval(Duration::from_secs(30));
    ping_interval.tick().await; // consume the immediate first tick
    loop {
        tokio::select! {
            event = rx.recv() => match event {
                Ok(text) => {
                    if socket.send(Message::Text(text.into())).await.is_err() {
                        break;
                    }
                }
                // Reconnecting makes the browser refresh every status.
                Err(_) => break,
            },
            client = socket.recv() => match client {
                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
            _ = ping_interval.tick() => {
                // A logout ends this stream too.
                let revoked = match &session {
                    Session::Open => false,
                    Session::Active(id) => !state.sessions.is_live(id),
                };
                if revoked {
                    break;
                }
                if socket.send(Message::Ping(Bytes::new())).await.is_err() {
                    break;
                }
            },
        }
    }
}

/// Webhooks are unsigned, so anything without a plausible device identifier is
/// dropped before it reaches the cache or a browser.
async fn webhook(State(state): State<Arc<AppState>>, body: Bytes) -> StatusCode {
    let Ok(payload) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return StatusCode::BAD_REQUEST;
    };
    let Some(context) = payload.get("context") else {
        return StatusCode::NO_CONTENT;
    };
    let Some(mac) = context.get("deviceMac").and_then(|v| v.as_str()) else {
        return StatusCode::NO_CONTENT;
    };
    if !valid_device_key(mac) {
        return StatusCode::BAD_REQUEST;
    }
    invalidate_status(&state, mac);
    if let Ok(text) = serde_json::to_string(context) {
        // Fails only when no client is connected.
        let _ = state.events.send(text);
    }
    StatusCode::OK
}

/// The canonical URL to register and the local path it maps to.
fn webhook_config(input: &str, dist: &Path) -> Result<(String, String), String> {
    let mut url = reqwest::Url::parse(input).map_err(|e| format!("invalid WEBHOOK_URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("WEBHOOK_URL must use http or https".to_string());
    }
    if url.fragment().is_some() {
        return Err("WEBHOOK_URL must not contain a fragment".to_string());
    }

    let path = url.path().trim_end_matches('/');
    let path = if path.is_empty() { "/webhook" } else { path };
    let reserved = RESERVED_PATHS.iter().any(|r| {
        path == *r
            || path
                .strip_prefix(r)
                .is_some_and(|rest| rest.starts_with('/'))
    });
    if reserved {
        return Err(format!(
            "WEBHOOK_URL path {path} conflicts with an application route"
        ));
    }
    // A POST-only route would answer GETs for a built asset with 405.
    if dist.join(path.trim_start_matches('/')).exists() {
        return Err(format!(
            "WEBHOOK_URL path {path} conflicts with a static asset"
        ));
    }
    let path = path.to_string();
    url.set_path(&path);
    Ok((url.to_string(), path))
}

/// Returns the response's `statusCode`.
async fn post_switchbot(state: &AppState, path: &str, body: serde_json::Value) -> Option<u64> {
    let url = format!("{SWITCHBOT_API}{path}");
    let body = serde_json::to_vec(&body).ok()?;
    let resp = state
        .client
        .post(&url)
        .headers(auth_headers(state)?)
        .body(body)
        .send()
        .await
        .ok()?;
    status_code(&resp.bytes().await.ok()?)
}

/// Best-effort: failures are only logged.
async fn register_webhook(state: &AppState, url: &str) {
    let setup = serde_json::json!({
        "action": "setupWebhook",
        "url": url,
        "deviceList": "ALL",
    });
    match post_switchbot(state, "/v1.1/webhook/setupWebhook", setup).await {
        Some(100) => {
            println!("Webhook registered: {url}");
            return;
        }
        Some(code) => {
            // Likely already configured; overwrite it with ours.
            eprintln!("setupWebhook returned statusCode {code}; trying updateWebhook");
        }
        None => {
            eprintln!("Webhook registration request failed");
            return;
        }
    }
    let update = serde_json::json!({
        "action": "updateWebhook",
        "config": { "url": url, "enable": true },
    });
    match post_switchbot(state, "/v1.1/webhook/updateWebhook", update).await {
        Some(100) => println!("Webhook updated: {url}"),
        Some(code) => eprintln!("updateWebhook returned statusCode {code}"),
        None => eprintln!("Webhook update request failed"),
    }
}

/// Best-effort: failures are only logged.
async fn unregister_webhook(state: &AppState, url: &str) {
    let body = serde_json::json!({ "action": "deleteWebhook", "url": url });
    match post_switchbot(state, "/v1.1/webhook/deleteWebhook", body).await {
        Some(100) => println!("Webhook unregistered: {url}"),
        Some(code) => eprintln!("deleteWebhook returned statusCode {code}"),
        None => eprintln!("Webhook unregistration request failed"),
    }
}

struct Settings {
    token: HeaderValue,
    secret: String,
    port: u16,
    /// SHA-256 hash (base64url) of AUTH_TOKEN. None disables authentication.
    auth_hash: Option<String>,
    cache_ttl: Duration,
    /// See `webhook_config`. None disables realtime.
    webhook: Option<(String, String)>,
}

impl Settings {
    fn from_env() -> Self {
        let token =
            env_opt("SWITCHBOT_TOKEN").unwrap_or_else(|| die("SWITCHBOT_TOKEN must be set"));
        Self {
            token: HeaderValue::from_str(&token)
                .unwrap_or_else(|_| die("SWITCHBOT_TOKEN contains invalid characters")),
            secret: env_opt("SWITCHBOT_SECRET")
                .unwrap_or_else(|| die("SWITCHBOT_SECRET must be set")),
            port: env_parsed("PORT", 3000),
            // The login handler trims the submitted token to match.
            auth_hash: env_opt("AUTH_TOKEN").map(|t| hash_token(&t)),
            cache_ttl: Duration::from_secs(env_parsed("STATUS_CACHE_TTL", DEFAULT_CACHE_TTL_SECS)),
            webhook: env_opt("WEBHOOK_URL")
                .map(|url| webhook_config(&url, Path::new(DIST_DIR)).unwrap_or_else(|e| die(e))),
        }
    }
}

#[tokio::main]
async fn main() {
    let dotenv_loaded = dotenvy::dotenv().is_ok();
    let Settings {
        token,
        secret,
        port,
        auth_hash,
        cache_ttl,
        webhook: webhook_settings,
    } = Settings::from_env();
    let auth_enabled = auth_hash.is_some();

    let client = reqwest::Client::builder()
        .timeout(UPSTREAM_TIMEOUT)
        .build()
        .unwrap_or_else(|e| die(format!("failed to build HTTP client: {e}")));

    let (events, _) = broadcast::channel::<String>(64);
    let state = Arc::new(AppState {
        token,
        secret,
        client,
        auth_hash,
        sessions: Sessions::default(),
        login_gate: tokio::sync::Mutex::new(0),
        realtime: webhook_settings.is_some(),
        events,
        status_cache: Mutex::new(HashMap::new()),
        cache_ttl,
    });

    // The webhook is added after the layer: SwitchBot calls it cross-origin.
    let mut app = Router::new()
        .route("/auth/login", post(login))
        .route("/auth/logout", post(logout))
        .route("/config", get(config))
        .route("/ws", get(ws_handler))
        .with_state(state.clone())
        .nest_service("/api/", any(api_proxy).with_state(state.clone()))
        .layer(axum::middleware::from_fn(reject_cross_site));
    if let Some((_, path)) = &webhook_settings {
        app = app.route(path, post(webhook).with_state(state.clone()));
    }
    let app = app.merge(static_files::router());

    println!("══════════════════════════════════════════");
    println!("  SwitchBot WebUI {VERSION}");
    if dotenv_loaded {
        println!("  Config   → loaded .env");
    }
    println!("  Web UI   → http://localhost:{port}");
    if auth_enabled {
        println!("  Auth     → AUTH_TOKEN is set");
    } else {
        println!("  Auth     → disabled (set AUTH_TOKEN to enable)");
    }
    if cache_ttl.is_zero() {
        println!("  Cache    → disabled");
    } else {
        println!("  Cache    → status cached for {}s", cache_ttl.as_secs());
    }
    match &webhook_settings {
        Some((_, path)) => println!("  Realtime → webhook {path} → WebSocket"),
        None => println!("  Realtime → disabled (set WEBHOOK_URL to enable)"),
    }
    println!("══════════════════════════════════════════");

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .unwrap_or_else(|e| die(format!("failed to bind {addr}: {e}")));
    println!("Listening on {addr}");

    // Register only once listening, so SwitchBot cannot call too early.
    if let Some((url, _)) = &webhook_settings {
        let state = state.clone();
        let url = url.clone();
        tokio::spawn(async move { register_webhook(&state, &url).await });
    }

    let shutdown = async {
        let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .unwrap_or_else(|e| die(format!("failed to listen for SIGTERM: {e}")));
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
        println!("\nShutting down...");
    };
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown)
        .await
        .unwrap_or_else(|e| die(format!("server error: {e}")));

    if let Some((url, _)) = &webhook_settings {
        unregister_webhook(&state, url).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_only_device_status_gets() {
        assert_eq!(
            status_cache_key(&Method::GET, "/v1.1/devices/device-1/status?x=1"),
            Some("device-1".to_string())
        );
        assert_eq!(
            status_cache_key(&Method::POST, "/v1.1/devices/device-1/status"),
            None
        );
        assert_eq!(
            status_cache_key(&Method::GET, "/v1.1/devices/a/b/status"),
            None
        );
    }

    #[test]
    fn recognizes_only_device_command_posts() {
        assert_eq!(
            command_cache_key(&Method::POST, "/v1.1/devices/device-1/commands"),
            Some("device-1".to_string())
        );
        assert_eq!(
            command_cache_key(&Method::GET, "/v1.1/devices/device-1/commands"),
            None
        );
    }

    #[test]
    fn tracks_session_lifecycle() {
        let sessions = Sessions::default();
        let id = session_id("cookie-value");
        assert!(!sessions.is_live(&id));

        sessions.start(id);
        assert!(sessions.is_live(&id));
        // A different cookie must not ride along on someone else's session.
        assert!(!sessions.is_live(&session_id("other-value")));

        sessions.revoke([id].into_iter());
        assert!(!sessions.is_live(&id));
    }

    #[test]
    fn expires_sessions_and_reaps_them_on_the_next_login() {
        let sessions = Sessions::default();
        let stale = session_id("stale");
        // Expired the instant it was recorded.
        lock(&sessions.0).insert(stale, Instant::now());
        assert!(!sessions.is_live(&stale));
        assert_eq!(lock(&sessions.0).len(), 1, "reading must not mutate");

        sessions.start(session_id("fresh"));
        assert_eq!(
            lock(&sessions.0).len(),
            1,
            "a login should have dropped the expired entry"
        );
    }

    /// A cache filled to the cap with slots written `age` ago.
    fn full_cache(age: Duration) -> HashMap<String, Slot> {
        let touched = Instant::now().checked_sub(age).unwrap_or_else(Instant::now);
        (0..MAX_CACHE_ENTRIES)
            .map(|i| {
                let slot = Slot {
                    touched,
                    ..Slot::default()
                };
                (format!("device-{i}"), slot)
            })
            .collect()
    }

    #[test]
    fn caps_the_status_cache_without_locking_out_known_devices() {
        let mut cache = full_cache(Duration::ZERO);
        // Full of slots that a request could still be racing: a device that is
        // already tracked gets through, a new one (which a forged webhook could
        // name) does not.
        assert!(make_room(&mut cache, "device-0"));
        assert!(!make_room(&mut cache, "device-new"));

        cache.remove("device-0");
        assert!(make_room(&mut cache, "device-new"));
    }

    #[test]
    fn reclaims_cache_slots_no_request_can_still_be_racing() {
        // Nothing has touched these since before the upstream timeout, so no
        // response is still in flight against their generations.
        let mut cache = full_cache(UPSTREAM_TIMEOUT + Duration::from_secs(1));
        assert!(make_room(&mut cache, "device-new"));
        assert!(cache.is_empty(), "idle slots should have been reclaimed");
    }

    #[test]
    fn shares_one_fetch_gate_per_device() {
        let mut cache = HashMap::new();
        let first = slot_mut(&mut cache, "device-1").map(|slot| slot.gate.clone());
        let second = slot_mut(&mut cache, "device-1").map(|slot| slot.gate.clone());
        let other = slot_mut(&mut cache, "device-2").map(|slot| slot.gate.clone());

        let (first, second, other) = (first.unwrap(), second.unwrap(), other.unwrap());
        assert!(
            Arc::ptr_eq(&first, &second),
            "both readers must queue behind the same fetch"
        );
        assert!(
            !Arc::ptr_eq(&first, &other),
            "devices must not block each other"
        );
    }

    #[test]
    fn clears_the_cookie_with_the_attributes_it_set() {
        let attributes = |cookie: String| {
            cookie
                .split("; ")
                .skip(1)
                .filter(|a| !a.starts_with("Max-Age="))
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            attributes(auth_cookie("value", SESSION_TTL.as_secs(), true)),
            attributes(auth_cookie("", 0, true)),
            "a clear with mismatched attributes is ignored"
        );
        assert!(auth_cookie("value", 1, true).ends_with("; Secure"));
        assert!(!auth_cookie("value", 1, false).contains("Secure"));
    }

    #[test]
    fn marks_the_session_cookie_secure_only_over_tls() {
        assert!(is_https(&headers(&[("origin", "https://app.example")])));
        assert!(!is_https(&headers(&[("origin", "http://localhost:3000")])));
        // Origin wins over a proxy header that disagrees with it.
        assert!(!is_https(&headers(&[
            ("origin", "http://localhost:3000"),
            ("x-forwarded-proto", "https"),
        ])));
        assert!(is_https(&headers(&[("x-forwarded-proto", "https")])));
        // A chained proxy appends, so the client's own hop comes first.
        assert!(is_https(&headers(&[("x-forwarded-proto", "https, http")])));
        assert!(!is_https(&headers(&[("x-forwarded-proto", "http")])));
        assert!(!is_https(&headers(&[("host", "localhost:3000")])));
    }

    #[test]
    fn rejects_implausible_device_keys() {
        assert!(valid_device_key("C1:2A:3B:4C:5D:6E"));
        assert!(valid_device_key("device-1"));
        assert!(!valid_device_key(""));
        assert!(!valid_device_key("a/b"));
        assert!(!valid_device_key("../../etc"));
        assert!(!valid_device_key(&"a".repeat(33)));
    }

    fn headers(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            let name = axum::http::HeaderName::from_bytes(name.as_bytes())
                .unwrap_or_else(|e| panic!("test header name {name:?} is invalid: {e}"));
            let value = HeaderValue::from_str(value)
                .unwrap_or_else(|e| panic!("test header value {value:?} is invalid: {e}"));
            headers.insert(name, value);
        }
        headers
    }

    #[test]
    fn accepts_only_same_origin_state_changes() {
        // Modern browsers: Sec-Fetch-Site decides on its own.
        assert!(same_origin(&headers(&[("sec-fetch-site", "same-origin")])));
        assert!(same_origin(&headers(&[("sec-fetch-site", "none")])));
        assert!(!same_origin(&headers(&[("sec-fetch-site", "cross-site")])));
        assert!(!same_origin(&headers(&[("sec-fetch-site", "same-site")])));
        // A cross-site request cannot hide its Origin by dropping the fetch
        // metadata header, because Origin alone still has to match Host.
        assert!(!same_origin(&headers(&[
            ("origin", "https://evil.example"),
            ("host", "localhost:3000"),
        ])));
        assert!(same_origin(&headers(&[
            ("origin", "http://localhost:3000"),
            ("host", "localhost:3000"),
        ])));
        // Non-browser clients send neither header and carry no ambient cookie.
        assert!(same_origin(&headers(&[("host", "localhost:3000")])));
    }

    #[test]
    fn accepts_websockets_only_from_the_requested_origin() {
        assert!(websocket_origin_allowed(&headers(&[
            ("sec-fetch-site", "same-origin"),
            ("origin", "https://app.example"),
            ("host", "app.example"),
        ])));
        assert!(!websocket_origin_allowed(&headers(&[
            ("sec-fetch-site", "cross-site"),
            ("origin", "https://evil.example"),
            ("host", "app.example"),
        ])));
        // Do not trust internally inconsistent fetch metadata either.
        assert!(!websocket_origin_allowed(&headers(&[
            ("sec-fetch-site", "same-origin"),
            ("origin", "https://evil.example"),
            ("host", "app.example"),
        ])));
        assert!(websocket_origin_allowed(&headers(&[(
            "host",
            "app.example",
        )])));
    }

    /// A directory that is guaranteed not to contain any static asset, so the
    /// route checks are exercised without depending on a frontend build.
    fn no_dist() -> &'static Path {
        Path::new("target/webhook-config-test-missing-dist")
    }

    #[test]
    fn canonicalizes_webhook_url_and_path_together() {
        assert_eq!(
            webhook_config("https://example.com", no_dist()),
            Ok((
                "https://example.com/webhook".to_string(),
                "/webhook".to_string()
            ))
        );
        assert_eq!(
            webhook_config("https://example.com/events/", no_dist()),
            Ok((
                "https://example.com/events".to_string(),
                "/events".to_string()
            ))
        );
        assert!(webhook_config("https://example.com/api/events", no_dist()).is_err());
        assert!(webhook_config("https://example.com/locales", no_dist()).is_err());
    }

    #[test]
    fn rejects_webhook_paths_that_shadow_static_assets() {
        let dist = env::temp_dir().join(format!("switchbot-webui-dist-{}", process::id()));
        std::fs::create_dir_all(dist.join("assets")).expect("failed to create test dist");
        std::fs::write(dist.join("index.html"), "").expect("failed to write test asset");

        assert!(webhook_config("https://example.com/index.html", &dist).is_err());
        assert!(webhook_config("https://example.com/assets", &dist).is_err());
        assert!(webhook_config("https://example.com/webhook", &dist).is_ok());

        std::fs::remove_dir_all(&dist).ok();
    }
}
