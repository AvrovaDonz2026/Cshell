use axum::{
    Router,
    body::{Body, to_bytes},
    extract::{Request, State},
    http::{Response, StatusCode, header},
    routing::any,
};
use cshell::{Config, router};
use serde_json::{Value, json};
use std::{net::SocketAddr, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::Mutex, task::JoinHandle};
use tokio_util::sync::CancellationToken;

async fn proxy(upstream: SocketAddr, dir: &str) -> (String, JoinHandle<()>) {
    let config = Config::from_lookup(|key| match key {
        "SUB2API_UPSTREAM" => Some(format!("http://{upstream}")),
        "CSHELL_STATIC_DIR" => Some(dir.into()),
        "CSHELL_CONNECT_TIMEOUT_SECS" => Some("1".into()),
        _ => None,
    })
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        axum::serve(
            listener,
            router(config, CancellationToken::new())
                .into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    (url, task)
}
type RelayCalls = Arc<Mutex<Vec<(String, Option<String>, Value)>>>;

async fn contract_backend(State(calls): State<RelayCalls>, request: Request) -> Response<Body> {
    let (parts, body) = request.into_parts();
    let path = parts.uri.path().to_owned();
    let authorization = parts
        .headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let bytes = to_bytes(body, 4096).await.unwrap();
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    calls
        .lock()
        .await
        .push((path.clone(), authorization.clone(), body));
    let (status, payload) = match path.as_str() {
        "/api/v1/user/profile" if authorization.as_deref() == Some("Bearer browser-session") => (
            StatusCode::OK,
            json!({"code": 0, "data": {"id": 77, "email": "verified@example.test"}}).to_string(),
        ),
        "/api/v1/user/profile" => (StatusCode::UNAUTHORIZED, "{}".to_owned()),
        "/v1/bindings/code"
            if authorization.as_deref() == Some("Bearer internal-relay-token-01234567890") =>
        {
            (
                StatusCode::CREATED,
                json!({"code": "012345", "expires_in": 600}).to_string(),
            )
        }
        "/v1/bindings/code" => (StatusCode::UNAUTHORIZED, "{}".to_owned()),
        _ => (StatusCode::NOT_FOUND, "{}".to_owned()),
    };
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(payload))
        .unwrap()
}

#[tokio::test]
async fn bot_relay_validates_chat_id_and_forwards_only_verified_identity() {
    let calls: RelayCalls = Arc::default();
    let backend = Router::new()
        .fallback(any(contract_backend))
        .with_state(calls.clone());
    let backend_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let backend_addr = backend_listener.local_addr().unwrap();
    let backend_task =
        tokio::spawn(async move { axum::serve(backend_listener, backend).await.unwrap() });

    let directory = tempfile::tempdir().unwrap();
    let static_dir = directory.path().to_str().unwrap().to_owned();
    let internal_token = "internal-relay-token-01234567890";
    let config = Config::from_lookup(|key| match key {
        "SUB2API_UPSTREAM" => Some(format!("http://{backend_addr}")),
        "CSHELL_STATIC_DIR" => Some(static_dir.clone()),
        "CSHELL_CONNECT_TIMEOUT_SECS" => Some("1".into()),
        "CSHELL_BOT_API_URL" => Some(format!("http://{backend_addr}")),
        "CSHELL_BOT_ALLOW_PRIVATE_HTTP" => Some("true".into()),
        "CSHELL_BOT_INTERNAL_TOKEN" => Some(internal_token.into()),
        _ => None,
    })
    .unwrap();
    let cshell_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cshell_url = format!("http://{}", cshell_listener.local_addr().unwrap());
    let cshell_task = tokio::spawn(async move {
        axum::serve(
            cshell_listener,
            router(config, CancellationToken::new())
                .into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap();
    });
    let client = reqwest::Client::new();
    for chat_id in ["0", "0123", "12345678901234567", "-1"] {
        let invalid = client.post(format!("{cshell_url}/bot/v1/bindings/code"))
            .bearer_auth("browser-session")
            .header(header::CONTENT_TYPE, "application/json")
            .body(json!({"email":"verified@example.test", "password":"one-time", "telegram_chat_id":chat_id}).to_string())
            .send().await.unwrap();
        assert_eq!(
            invalid.status(),
            StatusCode::BAD_REQUEST,
            "accepted invalid Telegram chat id {chat_id}"
        );
    }
    assert!(
        calls.lock().await.is_empty(),
        "invalid chat ids must not reach upstream or Bot"
    );
    let unauthenticated = client.post(format!("{cshell_url}/bot/v1/bindings/code"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(json!({"email":"verified@example.test", "password":"one-time", "telegram_chat_id":"123456"}).to_string())
        .send().await.unwrap();
    assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);
    assert!(
        calls.lock().await.is_empty(),
        "unauthenticated relay must not reach the backend"
    );

    let mismatch = client.post(format!("{cshell_url}/bot/v1/bindings/code"))
        .bearer_auth("browser-session")
        .header(header::CONTENT_TYPE, "application/json")
        .body(json!({"email":"attacker@example.test", "password":"one-time", "telegram_chat_id":"123456"}).to_string())
        .send().await.unwrap();
    assert_eq!(mismatch.status(), StatusCode::FORBIDDEN);
    let mut seen = calls.lock().await;
    assert_eq!(seen.len(), 1, "mismatched email must not reach Bot relay");
    assert_eq!(seen[0].0, "/api/v1/user/profile");
    assert_eq!(seen[0].1.as_deref(), Some("Bearer browser-session"));
    seen.clear();
    drop(seen);

    let response = client.post(format!("{cshell_url}/bot/v1/bindings/code"))
        .bearer_auth("browser-session")
        .header(header::CONTENT_TYPE, "application/json")
        .body(json!({"email":"verified@example.test", "password":"one-time", "telegram_chat_id":"123456", "sub2api_user_id":999999}).to_string())
        .send().await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
    let payload: Value = serde_json::from_str(&response.text().await.unwrap()).unwrap();
    assert_eq!(payload, json!({"code":"012345", "expires_in":600}));

    let calls = calls.lock().await;
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "/api/v1/user/profile");
    assert_eq!(calls[0].1.as_deref(), Some("Bearer browser-session"));
    assert_eq!(calls[1].0, "/v1/bindings/code");
    assert_eq!(
        calls[1].1.as_deref(),
        Some("Bearer internal-relay-token-01234567890")
    );
    assert_ne!(calls[1].1.as_deref(), Some("Bearer browser-session"));
    assert_eq!(
        calls[1].2,
        json!({
            "sub2api_user_id": 77,
            "email": "verified@example.test",
            "password": "one-time",
            "telegram_chat_id": "123456"
        })
    );
    cshell_task.abort();
    backend_task.abort();
}

#[tokio::test]
async fn upstream_fault_keeps_liveness_independent() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream = listener.local_addr().unwrap();
    drop(listener);
    let (url, task) = proxy(upstream, "/missing").await;
    let client = reqwest::Client::new();
    for (path, status) in [
        ("/_cshell/health", 200),
        ("/_cshell/ready", 503),
        ("/api/test", 502),
        ("/login", 503),
    ] {
        assert_eq!(
            client
                .get(format!("{url}{path}"))
                .send()
                .await
                .unwrap()
                .status(),
            status
        );
    }
    task.abort();
}

#[tokio::test]
async fn routing_methods_and_static_traversal_are_enforced() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new().fallback(any(|| async { (StatusCode::IM_A_TEAPOT, "upstream") })),
        )
        .await
        .unwrap();
    });
    let dir = tempfile::tempdir().unwrap();
    tokio::fs::write(dir.path().join("index.html"), "spa")
        .await
        .unwrap();
    let outside = tempfile::NamedTempFile::new().unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(outside.path(), dir.path().join("escape")).unwrap();
    let (url, task) = proxy(address, dir.path().to_str().unwrap()).await;
    let client = reqwest::Client::new();
    for path in [
        "/admin",
        "/admin/users",
        "/administrator",
        "/setup",
        "/unknown",
        "/api/test",
    ] {
        assert_eq!(
            client
                .get(format!("{url}{path}"))
                .send()
                .await
                .unwrap()
                .status(),
            418,
            "{path}"
        );
    }
    assert_eq!(
        client
            .post(format!("{url}/login"))
            .send()
            .await
            .unwrap()
            .status(),
        418
    );
    let head = client.head(format!("{url}/login")).send().await.unwrap();
    assert_eq!(head.status(), 200);
    assert!(head.bytes().await.unwrap().is_empty());
    let post = client
        .post(format!("{url}/_cshell/index.html"))
        .send()
        .await
        .unwrap();
    assert_eq!(post.status(), 405);
    assert_eq!(post.headers()[header::ALLOW], "GET, HEAD");
    for path in [
        "/_cshell/%2e%2e%2fsecret",
        "/_cshell/%5csecret",
        "/_cshell/escape",
    ] {
        assert_eq!(
            client
                .get(format!("{url}{path}"))
                .send()
                .await
                .unwrap()
                .status(),
            404
        );
    }
    task.abort();
    upstream.abort();
}

#[tokio::test]
async fn uploads_stream_before_completion_and_headers_have_no_request_timeout() {
    use http_body_util::BodyExt;
    let (seen_tx, mut seen_rx) = tokio::sync::mpsc::channel(1);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let upstream = tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new().fallback(any(move |request: Request| {
                let seen_tx = seen_tx.clone();
                async move {
                    let mut body = request.into_body();
                    let first = body.frame().await.unwrap().unwrap().into_data().unwrap();
                    seen_tx.send(first).await.unwrap();
                    let remaining = to_bytes(body, 1024).await.unwrap();
                    tokio::time::sleep(Duration::from_millis(1100)).await;
                    (StatusCode::CREATED, remaining)
                }
            })),
        )
        .await
        .unwrap();
    });
    let (url, task) = proxy(address, "/missing").await;
    let (finish_tx, finish_rx) = tokio::sync::oneshot::channel::<()>();
    let stream = async_stream::stream! {
        yield Ok::<_, std::io::Error>(bytes::Bytes::from_static(b"first"));
        finish_rx.await.unwrap();
        yield Ok(bytes::Bytes::from_static(b"last"));
    };
    let request = tokio::spawn(async move {
        reqwest::Client::new()
            .post(format!("{url}/upload"))
            .body(reqwest::Body::wrap_stream(stream))
            .send()
            .await
            .unwrap()
    });
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), seen_rx.recv())
            .await
            .unwrap()
            .unwrap(),
        "first"
    );
    finish_tx.send(()).unwrap();
    let response = request.await.unwrap();
    assert_eq!(response.status(), 201);
    assert_eq!(response.text().await.unwrap(), "last");
    task.abort();
    upstream.abort();
}
