mod config;
mod headers;
mod ui;

pub use config::{Config, ConfigError};

use std::{
    net::SocketAddr,
    time::{Duration, Instant},
};

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::{ConnectInfo, Request, State},
    http::{Method, Response, StatusCode, Uri, Version, header},
    response::IntoResponse,
};
use hyper::upgrade::OnUpgrade;
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioIo, TokioTimer},
};
use tokio::io::copy_bidirectional;
use tokio_util::sync::CancellationToken;

use headers::{has_token, set_forwarding, set_websocket, strip_hop};

type BoxError = Box<dyn std::error::Error + Send + Sync>;

#[derive(Clone)]
struct TimedConnector {
    inner: HttpsConnector<HttpConnector>,
    timeout: Duration,
}

impl tower::Service<Uri> for TimedConnector {
    type Response = <HttpsConnector<HttpConnector> as tower::Service<Uri>>::Response;
    type Error = BoxError;
    type Future = std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<Self::Response, Self::Error>> + Send>,
    >;

    fn poll_ready(
        &mut self,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, uri: Uri) -> Self::Future {
        let connect = self.inner.call(uri);
        let timeout = self.timeout;
        Box::pin(async move {
            tokio::time::timeout(timeout, connect)
                .await
                .map_err(|_| -> BoxError {
                    std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "upstream connection timed out",
                    )
                    .into()
                })?
        })
    }
}

type ProxyClient = Client<TimedConnector, Body>;

#[derive(Clone)]
struct App {
    config: Config,
    client: ProxyClient,
    shutdown: CancellationToken,
}

pub fn router(config: Config, shutdown: CancellationToken) -> Router {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut tcp = HttpConnector::new();
    tcp.enforce_http(false);
    let https = HttpsConnectorBuilder::new()
        .with_webpki_roots()
        .https_or_http()
        .enable_http1()
        .wrap_connector(tcp);
    let client = Client::builder(TokioExecutor::new())
        .pool_timer(TokioTimer::new())
        .pool_max_idle_per_host(32)
        .retry_canceled_requests(false)
        .build(TimedConnector {
            inner: https,
            timeout: config.connect_timeout,
        });
    Router::new().fallback(dispatch).with_state(App {
        config,
        client,
        shutdown,
    })
}

async fn dispatch(
    State(app): State<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response<Body> {
    let started = Instant::now();
    let path = request.uri().path();
    let read_method = matches!(*request.method(), Method::GET | Method::HEAD);
    let ws = websocket_requested(&request);
    let (route, response) = match path {
        "/_cshell/health" if read_method => ("live", (StatusCode::OK, "ok\n").into_response()),
        "/_cshell/ready" if read_method => ("ready", readiness(&app).await),
        "/_cshell" | "/_cshell/" => ("static", StatusCode::NOT_FOUND.into_response()),
        path if path.starts_with("/_cshell/") => {
            let file = path["/_cshell/".len()..].to_owned();
            let response = if read_method {
                ui::serve(&app.config.static_dir, request, &file, false).await
            } else {
                (
                    StatusCode::METHOD_NOT_ALLOWED,
                    [(header::ALLOW, "GET, HEAD")],
                )
                    .into_response()
            };
            ("static", response)
        }
        path if read_method && !ws && ui::is_spa(path) => (
            "spa",
            ui::serve(&app.config.static_dir, request, "index.html", true).await,
        ),
        path if path.starts_with("/bot/") => ("bot", bot_route(&app, request).await),
        _ => ("proxy", proxy(&app, peer, request, ws).await),
    };
    tracing::info!(
        route,
        status = response.status().as_u16(),
        elapsed_ms = started.elapsed().as_millis() as u64,
        "response headers"
    );
    response
}

async fn bot_route(app: &App, request: Request) -> Response<Body> {
    let Some(bot_origin) = &app.config.bot_api else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if request.method() != Method::POST || request.uri().path() != "/bot/v1/bindings/code" {
        return StatusCode::NOT_FOUND.into_response();
    }
    let (parts, request_body) = request.into_parts();
    let authorization = parts.headers.get(header::AUTHORIZATION).cloned();
    let body_bytes = match to_bytes(request_body, 4096).await {
        Ok(bytes) => bytes,
        Err(_) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
    };
    let Ok(browser_body) = serde_json::from_slice::<serde_json::Value>(&body_bytes) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let (Some(email), Some(password), Some(telegram_chat_id)) = (
        browser_body.get("email").and_then(|v| v.as_str()),
        browser_body.get("password").and_then(|v| v.as_str()),
        browser_body
            .get("telegram_chat_id")
            .and_then(|v| v.as_str()),
    ) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if email.len() > 320
        || password.is_empty()
        || password.len() > 1024
        || !valid_telegram_chat_id(telegram_chat_id)
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Some(auth) = authorization
        .as_ref()
        .and_then(|h| h.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
    else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if auth.is_empty() || auth.len() > 8192 {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let profile_uri = match upstream_uri(app, "/api/v1/user/profile") {
        Ok(uri) => uri,
        Err(_) => return bad_gateway(),
    };
    let mut profile_request = Request::get(profile_uri);
    profile_request.headers_mut().unwrap().insert(
        header::AUTHORIZATION,
        format!("Bearer {auth}").parse().unwrap(),
    );
    let Ok(profile_response) = app
        .client
        .request(profile_request.body(Body::empty()).unwrap())
        .await
    else {
        return bad_gateway();
    };
    if profile_response.status() == StatusCode::UNAUTHORIZED
        || profile_response.status() == StatusCode::FORBIDDEN
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if !profile_response.status().is_success() {
        return StatusCode::BAD_GATEWAY.into_response();
    }
    let Ok(bytes) = to_bytes(Body::new(profile_response.into_body()), 64 * 1024).await else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let Ok(envelope) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    if envelope.get("code").and_then(|v| v.as_i64()) != Some(0) {
        return StatusCode::BAD_GATEWAY.into_response();
    }
    let Some(user) = envelope.get("data") else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let Some(id) = user.get("id").and_then(|v| v.as_i64()) else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let Some(verified_email) = user.get("email").and_then(|v| v.as_str()) else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    if !verified_email.eq_ignore_ascii_case(email) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let body = serde_json::json!({"sub2api_user_id": id, "email": verified_email, "password": password, "telegram_chat_id": telegram_chat_id}).to_string();
    let path = "/v1/bindings/code";
    let uri = match Uri::builder()
        .scheme(bot_origin.scheme.clone())
        .authority(bot_origin.authority.clone())
        .path_and_query(path)
        .build()
    {
        Ok(uri) => uri,
        Err(_) => return bad_gateway(),
    };
    let mut forwarded = Request::post(uri);
    forwarded
        .headers_mut()
        .unwrap()
        .insert(header::CONTENT_TYPE, "application/json".parse().unwrap());
    if let Some(token) = &app.config.bot_internal_token {
        forwarded.headers_mut().unwrap().insert(
            header::AUTHORIZATION,
            format!("Bearer {token}").parse().unwrap(),
        );
    }
    let relay_request = forwarded.body(Body::from(body)).unwrap();
    match app.client.request(relay_request).await {
        Ok(mut response) => {
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
            response.headers_mut().remove(header::SET_COOKIE);
            response.map(Body::new)
        }
        Err(_) => bad_gateway(),
    }
}

fn valid_telegram_chat_id(value: &str) -> bool {
    (1..=16).contains(&value.len())
        && !value.starts_with('0')
        && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn upstream_uri(app: &App, path_and_query: &str) -> Result<Uri, axum::http::Error> {
    Uri::builder()
        .scheme(app.config.upstream.scheme.clone())
        .authority(app.config.upstream.authority.clone())
        .path_and_query(path_and_query)
        .build()
}

async fn readiness(app: &App) -> Response<Body> {
    let probe = Request::get(upstream_uri(app, "/health").expect("valid health URI"))
        .body(Body::empty())
        .expect("valid probe");
    if tokio::time::timeout(
        Duration::from_secs(2).min(app.config.connect_timeout),
        app.client.request(probe),
    )
    .await
    .is_ok_and(|result| result.is_ok_and(|response| response.status().is_success()))
    {
        (StatusCode::OK, "ready\n").into_response()
    } else {
        (StatusCode::SERVICE_UNAVAILABLE, "upstream unavailable\n").into_response()
    }
}

fn websocket_requested(request: &Request) -> bool {
    request.version() == Version::HTTP_11
        && request.method() == Method::GET
        && has_token(request.headers(), header::CONNECTION, "upgrade")
        && has_token(request.headers(), header::UPGRADE, "websocket")
}

async fn proxy(
    app: &App,
    peer: SocketAddr,
    mut request: Request,
    websocket: bool,
) -> Response<Body> {
    let uri = request.uri().clone();
    let Some(target) = uri
        .path_and_query()
        .map(|pq| pq.as_str())
        .filter(|pq| pq.starts_with('/') || *pq == "*")
    else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    // A CONNECT tunnel has a different target form and is not a reverse-proxied HTTP request.
    if request.method() == Method::CONNECT {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let Ok(destination) = upstream_uri(app, target) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let client_upgrade = if websocket {
        Some(hyper::upgrade::on(&mut request))
    } else {
        None
    };
    let headers = request.headers_mut();
    strip_hop(headers);
    set_forwarding(
        headers,
        &uri,
        peer,
        &app.config.trusted_proxies,
        app.config.public.as_ref(),
    );
    headers.remove(header::HOST);
    if websocket {
        set_websocket(headers);
    }
    *request.uri_mut() = destination;
    *request.version_mut() = Version::HTTP_11;
    let mut response = match app.client.request(request).await {
        Ok(response) => response,
        Err(_) => {
            tracing::warn!("upstream request failed");
            return bad_gateway();
        }
    };
    let upgrade = if response.status() == StatusCode::SWITCHING_PROTOCOLS {
        let Some(client_upgrade) = client_upgrade.filter(|_| {
            has_token(response.headers(), header::CONNECTION, "upgrade")
                && has_token(response.headers(), header::UPGRADE, "websocket")
        }) else {
            return bad_gateway();
        };
        let server_upgrade = hyper::upgrade::on(&mut response);
        let shutdown = app.shutdown.clone();
        tokio::spawn(tunnel(client_upgrade, server_upgrade, shutdown));
        true
    } else {
        false
    };
    strip_hop(response.headers_mut());
    if upgrade {
        set_websocket(response.headers_mut());
    }
    if let Some(public) = &app.config.public {
        headers::rewrite_response(response.headers_mut(), &app.config.upstream, public);
    }
    response.map(Body::new)
}

fn bad_gateway() -> Response<Body> {
    (StatusCode::BAD_GATEWAY, "upstream unavailable\n").into_response()
}

async fn tunnel(client: OnUpgrade, upstream: OnUpgrade, shutdown: CancellationToken) {
    tokio::select! {
        _ = shutdown.cancelled() => {},
        result = async {
            let (client, upstream) = tokio::try_join!(client, upstream)?;
            if copy_bidirectional(&mut TokioIo::new(client), &mut TokioIo::new(upstream)).await.is_err() {
                tracing::debug!("websocket tunnel closed with an I/O error");
            }
            Ok::<(), hyper::Error>(())
        } => {
            if result.is_err() { tracing::debug!("websocket upgrade did not complete"); }
        },
    }
}
