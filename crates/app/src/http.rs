//! Small, bounded HTTP listener for the local mission and scenario runner.

use std::{
    fs::File,
    io::{self, BufReader, Read, Write},
    net::{IpAddr, SocketAddr, TcpListener, TcpStream},
    path::Path,
    sync::Arc,
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use drone_app::{
    SCHEMA_VERSION, ScenarioRequest,
    map_config::browser_config,
    mission::{MissionError, MissionService},
    presets, run_scenario, settings,
};
use serde::Serialize;
use serde_json::json;

const MAX_HEADERS: usize = 8 * 1024;
const MAX_BODY: usize = 64 * 1024;
const MAX_ASSET: usize = 2 * 1024 * 1024;
const MAX_CLIENTS: usize = 4;
const READ_BUDGET: Duration = Duration::from_secs(5);
const WRITE_BUDGET: Duration = Duration::from_secs(5);
const JSON: &str = "application/json; charset=utf-8";

pub(crate) fn serve(address: SocketAddr, static_dir: &Path) -> io::Result<()> {
    if !address.ip().is_loopback() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the server must bind to loopback",
        ));
    }
    let listener = TcpListener::bind(address)?;
    let missions = Arc::new(configure_missions());
    eprintln!(
        "Scenario dashboard available at http://{}",
        listener.local_addr()?
    );
    let mut clients: Vec<JoinHandle<()>> = Vec::with_capacity(MAX_CLIENTS);
    for connection in listener.incoming() {
        let mut stream = match connection {
            Ok(stream) => stream,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        };
        clients.retain(|worker| !worker.is_finished());
        if clients.len() >= MAX_CLIENTS {
            let _ =
                Response::from_error(HttpError::new(503, "All scenario workers are busy.")).send(
                    &mut DeadlineStream::new(&mut stream, Duration::from_millis(150)),
                );
            continue;
        }
        let static_dir = static_dir.to_owned();
        let missions = Arc::clone(&missions);
        clients.push(
            thread::Builder::new()
                .name("scenario-http".to_owned())
                .spawn(move || {
                    let _ = handle(&mut stream, &static_dir, &missions);
                })?,
        );
    }
    Ok(())
}

fn configure_missions() -> MissionService {
    if let Some(path) = settings::value("DRONE_SITE_MODEL").filter(|path| !path.is_empty()) {
        return MissionService::load_site_model(Path::new(&path)).unwrap_or_else(|error| {
            eprintln!("{error}");
            MissionService::unavailable("The configured site model could not be loaded.")
        });
    }
    if settings::value("DRONE_ALLOW_FREE_SPACE").is_some_and(|value| value == "1") {
        return MissionService::free_space();
    }
    MissionService::unavailable(
        "Planning is not configured for this site. Contact your administrator.",
    )
}

fn handle(stream: &mut TcpStream, static_dir: &Path, missions: &MissionService) -> io::Result<()> {
    let response = match read_request(DeadlineStream::new(stream, READ_BUDGET)) {
        Ok(request) => dispatch(request, static_dir, missions).unwrap_or_else(Response::from_error),
        Err(error) => Response::from_error(error),
    };
    response.send(&mut DeadlineStream::new(stream, WRITE_BUDGET))
}

struct DeadlineStream<'a> {
    stream: &'a mut TcpStream,
    deadline: Instant,
}

impl<'a> DeadlineStream<'a> {
    fn new(stream: &'a mut TcpStream, budget: Duration) -> Self {
        Self {
            stream,
            deadline: Instant::now() + budget,
        }
    }

    fn remaining(&self) -> io::Result<Duration> {
        let remaining = self.deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            Err(io::ErrorKind::TimedOut.into())
        } else {
            Ok(remaining)
        }
    }
}

impl Read for DeadlineStream<'_> {
    fn read(&mut self, target: &mut [u8]) -> io::Result<usize> {
        self.stream.set_read_timeout(Some(self.remaining()?))?;
        self.stream.read(target)
    }
}

impl Write for DeadlineStream<'_> {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.stream.set_write_timeout(Some(self.remaining()?))?;
        self.stream.write(data)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.stream.flush()
    }
}

struct Request {
    method: String,
    path: String,
    body: Vec<u8>,
}

#[derive(Debug)]
struct HttpError {
    status: u16,
    message: String,
}

impl HttpError {
    fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }

    fn read(error: io::Error) -> Self {
        if matches!(
            error.kind(),
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
        ) {
            Self::new(408, "Request timed out.")
        } else {
            Self::new(400, "Incomplete HTTP request.")
        }
    }

    fn mission(error: MissionError) -> Self {
        let status = match error {
            MissionError::Invalid(_) => 422,
            MissionError::Unavailable(_) => 503,
            MissionError::UnknownPlan => 404,
            MissionError::Failed(_) => 500,
        };
        Self::new(status, error.to_string())
    }
}

fn read_request(input: impl Read) -> Result<Request, HttpError> {
    let mut input = BufReader::new(input);
    let mut headers = Vec::with_capacity(1024);
    let mut byte = [0_u8];
    loop {
        if headers.len() == MAX_HEADERS {
            return Err(HttpError::new(431, "HTTP request headers exceed 8 KiB."));
        }
        input.read_exact(&mut byte).map_err(HttpError::read)?;
        headers.push(byte[0]);
        if headers.ends_with(b"\r\n\r\n") {
            break;
        }
    }

    let headers = std::str::from_utf8(&headers[..headers.len() - 4])
        .map_err(|_| HttpError::new(400, "Invalid HTTP headers."))?;
    let mut lines = headers.split("\r\n");
    let first = lines.next().unwrap_or_default();
    let mut parts = first.split(' ');
    let (Some(method), Some(path), Some(version), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(HttpError::new(400, "Malformed HTTP request line."));
    };
    if method.is_empty()
        || !method.bytes().all(|byte| byte.is_ascii_uppercase())
        || !path.starts_with('/')
        || !path.bytes().all(|byte| byte.is_ascii_graphic())
        || !matches!(version, "HTTP/1.1" | "HTTP/1.0")
    {
        return Err(HttpError::new(400, "Unsupported HTTP request line."));
    }

    let mut length = None;
    let mut host = None;
    let mut content_type = None;
    for line in lines {
        let (name, value) = line
            .split_once(':')
            .ok_or_else(|| HttpError::new(400, "Malformed HTTP header."))?;
        if name.is_empty()
            || !name
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            || value
                .bytes()
                .any(|byte| byte < b' ' && byte != b'\t' || byte == 127)
        {
            return Err(HttpError::new(400, "Invalid HTTP header."));
        }
        let value = value.trim();
        match name.to_ascii_lowercase().as_str() {
            "host" => set_header(&mut host, value)?,
            "content-type" => set_header(&mut content_type, value)?,
            "content-length" => {
                if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
                    return Err(HttpError::new(400, "Invalid Content-Length."));
                }
                set_header(&mut length, value)?;
            }
            "transfer-encoding" => {
                return Err(HttpError::new(400, "Send an explicit Content-Length."));
            }
            "expect" => return Err(HttpError::new(417, "HTTP expectations are unsupported.")),
            _ => {}
        }
    }

    if host.is_some_and(|value| !loopback_host(value)) || (host.is_none() && version == "HTTP/1.1")
    {
        return Err(HttpError::new(400, "A loopback Host is required."));
    }
    let length = match length {
        Some(value) => value
            .parse::<usize>()
            .map_err(|_| HttpError::new(413, "Request body exceeds 64 KiB."))?,
        None if method == "POST" => {
            return Err(HttpError::new(411, "Send an explicit Content-Length."));
        }
        None => 0,
    };
    if length > MAX_BODY {
        return Err(HttpError::new(413, "Request body exceeds 64 KiB."));
    }
    if method == "GET" && length != 0 {
        return Err(HttpError::new(400, "GET requests must have an empty body."));
    }
    if method == "POST"
        && matches!(
            path,
            "/api/run" | "/api/mission/plan" | "/api/mission/simulate"
        )
        && !content_type.is_some_and(|value| {
            value
                .split(';')
                .next()
                .is_some_and(|media| media.trim().eq_ignore_ascii_case("application/json"))
        })
    {
        return Err(HttpError::new(
            415,
            "Send a JSON body with Content-Type application/json.",
        ));
    }
    let mut body = vec![0; length];
    input.read_exact(&mut body).map_err(HttpError::read)?;
    Ok(Request {
        method: method.to_owned(),
        path: path.to_owned(),
        body,
    })
}

fn set_header<'a>(slot: &mut Option<&'a str>, value: &'a str) -> Result<(), HttpError> {
    if slot.replace(value).is_some() {
        Err(HttpError::new(400, "Duplicate HTTP header."))
    } else {
        Ok(())
    }
}

fn loopback_host(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    host == "localhost"
        || host
            .strip_prefix("localhost:")
            .is_some_and(|port| port.parse::<u16>().is_ok())
        || host
            .parse::<SocketAddr>()
            .is_ok_and(|address| address.ip().is_loopback())
        || host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<IpAddr>()
            .is_ok_and(|address| address.is_loopback())
}

fn dispatch(
    request: Request,
    static_dir: &Path,
    missions: &MissionService,
) -> Result<Response, HttpError> {
    match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/api/health") => Response::json(
            200,
            &json!({ "status": "ok", "schema_version": SCHEMA_VERSION }),
        ),
        ("GET", "/api/map-config") => Response::json(200, &browser_config()),
        ("GET", "/api/scenarios") => Response::json(200, &presets()),
        ("POST", "/api/run") => {
            let scenario: ScenarioRequest = serde_json::from_slice(&request.body)
                .map_err(|error| HttpError::new(400, format!("Invalid scenario JSON: {error}")))?;
            let run =
                run_scenario(scenario).map_err(|error| HttpError::new(422, error.to_string()))?;
            Response::json(200, &run)
        }
        ("POST", "/api/mission/plan") => {
            let input = serde_json::from_slice(&request.body)
                .map_err(|_| HttpError::new(400, "Send valid takeoff and landing coordinates."))?;
            let plan = missions.plan(input).map_err(HttpError::mission)?;
            Response::json(200, &plan)
        }
        ("POST", "/api/mission/simulate") => {
            let input = serde_json::from_slice(&request.body)
                .map_err(|_| HttpError::new(400, "Send the identifier of the plan to simulate."))?;
            let simulation = missions.simulate(input).map_err(HttpError::mission)?;
            Response::json(200, &simulation)
        }
        ("GET", "/" | "/index.html") => asset(static_dir, "index.html", "text/html; charset=utf-8"),
        ("GET", "/app.js") => asset(static_dir, "app.js", "text/javascript; charset=utf-8"),
        ("GET", "/app.css") => asset(static_dir, "app.css", "text/css; charset=utf-8"),
        (
            _,
            "/api/health"
            | "/api/map-config"
            | "/api/scenarios"
            | "/api/run"
            | "/api/mission/plan"
            | "/api/mission/simulate"
            | "/"
            | "/index.html"
            | "/app.js"
            | "/app.css",
        ) => Err(HttpError::new(
            405,
            "Method is unavailable for this endpoint.",
        )),
        _ => Err(HttpError::new(404, "Endpoint does not exist.")),
    }
}

fn asset(dir: &Path, name: &str, content_type: &'static str) -> Result<Response, HttpError> {
    let file = File::open(dir.join(name)).map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            HttpError::new(
                404,
                "Dashboard asset is missing. Build the frontend in its repository directory.",
            )
        } else {
            HttpError::new(500, "Could not open dashboard asset.")
        }
    })?;
    let mut body = Vec::new();
    file.take((MAX_ASSET + 1) as u64)
        .read_to_end(&mut body)
        .map_err(|_| HttpError::new(500, "Could not read dashboard asset."))?;
    if body.len() > MAX_ASSET {
        return Err(HttpError::new(500, "Dashboard asset is too large."));
    }
    Ok(Response {
        status: 200,
        content_type,
        body,
    })
}

struct Response {
    status: u16,
    content_type: &'static str,
    body: Vec<u8>,
}

impl Response {
    fn json(status: u16, value: &impl Serialize) -> Result<Self, HttpError> {
        let body = serde_json::to_vec(value)
            .map_err(|_| HttpError::new(500, "Could not serialize response."))?;
        Ok(Self {
            status,
            content_type: JSON,
            body,
        })
    }

    fn from_error(error: HttpError) -> Self {
        Self::json(error.status, &json!({ "error": error.message })).unwrap_or_else(|_| Self {
            status: 500,
            content_type: JSON,
            body: b"{\"error\":\"Could not serialize response.\"}".to_vec(),
        })
    }

    fn send(self, stream: &mut impl Write) -> io::Result<()> {
        let reason = match self.status {
            200 => "OK",
            400 => "Bad Request",
            404 => "Not Found",
            405 => "Method Not Allowed",
            408 => "Request Timeout",
            411 => "Length Required",
            413 => "Content Too Large",
            415 => "Unsupported Media Type",
            417 => "Expectation Failed",
            422 => "Unprocessable Content",
            431 => "Request Header Fields Too Large",
            503 => "Service Unavailable",
            _ => "Internal Server Error",
        };
        write!(
            stream,
            "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\nConnection: close\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n",
            self.status,
            reason,
            self.content_type,
            self.body.len()
        )?;
        if self.status == 405 {
            stream.write_all(b"Allow: GET, POST\r\n")?;
        }
        stream.write_all(b"\r\n")?;
        stream.write_all(&self.body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_buffered_json_body() -> Result<(), HttpError> {
        let request = read_request(
            b"POST /api/run HTTP/1.1\r\nHost: 127.0.0.1:8080\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: 2\r\n\r\n{}".as_slice()
        )?;
        assert_eq!(request.method, "POST");
        assert_eq!(request.body, b"{}");
        Ok(())
    }

    #[test]
    fn rejects_invalid_framing_and_non_loopback_host() {
        for (input, status) in [
            ("GET /api/health HTTP/1.1\r\n\r\n", 400),
            (
                "GET /api/health HTTP/1.1\r\nHost: example.test\r\n\r\n",
                400,
            ),
            (
                "POST /api/run HTTP/1.0\r\nTransfer-Encoding: chunked\r\n\r\n",
                400,
            ),
            (
                "POST /api/run HTTP/1.0\r\nContent-Length: 3\r\nContent-Length: 2\r\n\r\n{}",
                400,
            ),
            ("POST /api/run HTTP/1.0\r\n\r\n", 411),
            (
                "POST /api/run HTTP/1.0\r\nContent-Length: 65537\r\n\r\n",
                413,
            ),
            ("POST /api/run HTTP/1.0\r\nContent-Length: 2\r\n\r\n{}", 415),
            (
                "POST /api/mission/plan HTTP/1.0\r\nContent-Length: 2\r\n\r\n{}",
                415,
            ),
            (
                "POST /api/mission/simulate HTTP/1.0\r\nContent-Length: 2\r\n\r\n{}",
                415,
            ),
        ] {
            assert!(matches!(read_request(input.as_bytes()), Err(error) if error.status == status));
        }
        assert!(
            matches!(read_request(&vec![b'x'; MAX_HEADERS][..]), Err(error) if error.status == 431)
        );
    }

    #[test]
    fn rejects_paths_outside_exact_asset_names() {
        let request = Request {
            method: "GET".to_owned(),
            path: "/../Cargo.toml".to_owned(),
            body: Vec::new(),
        };
        let missions = MissionService::free_space();
        assert!(
            matches!(dispatch(request, Path::new("."), &missions), Err(error) if error.status == 404)
        );
    }

    #[test]
    fn api_dispatch_and_json_responses_work_in_memory() -> Result<(), Box<dyn std::error::Error>> {
        let missions = MissionService::free_space();
        let invoke = |method: &str,
                      path: &str,
                      body: &str|
         -> Result<(u16, serde_json::Value), Box<dyn std::error::Error>> {
            let request = Request {
                method: method.to_owned(),
                path: path.to_owned(),
                body: body.as_bytes().to_vec(),
            };
            let response =
                dispatch(request, Path::new("."), &missions).unwrap_or_else(Response::from_error);
            let status = response.status;
            let mut bytes = Vec::new();
            response.send(&mut bytes)?;
            let bytes = String::from_utf8(bytes)?;
            let (headers, json) = bytes
                .split_once("\r\n\r\n")
                .ok_or("missing response headers")?;
            assert!(headers.starts_with(&format!("HTTP/1.1 {status} ")));
            assert!(headers.contains(&format!("Content-Length: {}\r\n", json.len())));
            assert!(headers.contains("Content-Type: application/json; charset=utf-8\r\n"));
            Ok((status, serde_json::from_str(json)?))
        };
        assert_eq!(invoke("GET", "/api/health", "")?.1["status"], "ok");
        assert_eq!(invoke("GET", "/api/map-config", "")?.0, 200);
        assert_eq!(invoke("GET", "/api/scenarios", "")?.1[0]["id"], "clear");
        let (status, result) = invoke("POST", "/api/run", r#"{"goal":[2,3,3],"settling_time":0}"#)?;
        assert_eq!(status, 200);
        assert_eq!(result["trace"][0]["time"], 0.0);
        for (input, expected) in [(r#"{"unknown":0}"#, 400), (r#"{"timestep":0.001}"#, 422)] {
            let (status, message) = invoke("POST", "/api/run", input)?;
            assert_eq!(status, expected);
            assert!(message["error"].is_string());
        }
        let request = r#"{"takeoff":{"latitude":0,"longitude":0,"height":0},"landing":{"latitude":0,"longitude":0.00005,"height":0}}"#;
        let (status, plan) = invoke("POST", "/api/mission/plan", request)?;
        assert_eq!(status, 200);
        assert!(plan.get("trace").is_none());
        let (status, flight) = invoke(
            "POST",
            "/api/mission/simulate",
            &json!({ "plan_id": plan["plan_id"] }).to_string(),
        )?;
        assert_eq!(status, 200);
        assert_eq!(flight["plan_id"], plan["plan_id"]);
        assert!(
            flight["trace"]
                .as_array()
                .is_some_and(|trace| trace.len() > 1)
        );
        let (status, _) = invoke("POST", "/api/mission/simulate", r#"{"plan_id":"unknown"}"#)?;
        assert_eq!(status, 404);
        assert_eq!(invoke("GET", "/api/mission/plan", "")?.0, 405);
        let unavailable = MissionService::unavailable("No planning model configured.");
        let request = Request {
            method: "POST".to_owned(),
            path: "/api/mission/plan".to_owned(),
            body: request.as_bytes().to_vec(),
        };
        assert!(matches!(
            dispatch(request, Path::new("."), &unavailable),
            Err(error) if error.status == 503
        ));
        Ok(())
    }
}
