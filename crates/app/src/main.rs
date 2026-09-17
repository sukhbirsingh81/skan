//! Command-line scenario runner and local playback server.

mod http;

use std::{
    env,
    error::Error,
    fs::File,
    io::{self, BufWriter, Write},
    net::{Ipv4Addr, SocketAddr},
    path::PathBuf,
    process::ExitCode,
};

use drone_app::{presets, run_scenario};

const USAGE: &str = "\
Usage:
  drone-app [--scenario clear|urban|wind|vehicle] [--controller nominal|tube|vehicle] [--output FILE]
  drone-app --serve PORT|LOOPBACK:PORT

The default scenario is urban. JSON is written to standard output unless --output is supplied.";

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), Box<dyn Error>> {
    let mut scenario = None;
    let mut controller = None;
    let mut output = None;
    let mut address = None;
    let mut args = env::args_os().skip(1);
    while let Some(flag) = args.next() {
        let slot = match flag.to_str() {
            Some("--help" | "-h") => {
                println!("{USAGE}");
                return Ok(());
            }
            Some("--scenario") => &mut scenario,
            Some("--controller") => &mut controller,
            Some("--output") => &mut output,
            Some("--serve") => &mut address,
            _ => {
                return Err(invalid(format!(
                    "Unknown argument {}. Use --help for usage.",
                    flag.to_string_lossy()
                ))
                .into());
            }
        };
        if slot.is_some() {
            return Err(invalid(format!("Repeated argument {}.", flag.to_string_lossy())).into());
        }
        *slot =
            Some(args.next().ok_or_else(|| {
                invalid(format!("Missing value for {}.", flag.to_string_lossy()))
            })?);
    }

    if let Some(address) = address {
        drone_app::settings::validate_local_file()?;
        if scenario.is_some() || controller.is_some() || output.is_some() {
            return Err(invalid("--serve must be used by itself.").into());
        }
        let address = address
            .to_str()
            .ok_or_else(|| invalid("Invalid server address."))?;
        let address = if let Ok(port) = address.parse::<u16>() {
            SocketAddr::from((Ipv4Addr::LOCALHOST, port))
        } else {
            address
                .parse::<SocketAddr>()
                .map_err(|_| invalid("Use a port or a loopback IP address and port."))?
        };
        let assets = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../frontend/dist");
        return Ok(http::serve(address, &assets)?);
    }

    let scenario_id = scenario
        .as_ref()
        .map_or_else(|| "urban".into(), |id| id.to_string_lossy());
    let preset = presets()
        .into_iter()
        .find(|preset| preset.id == scenario_id)
        .ok_or_else(|| {
            invalid(format!(
                "Unknown scenario {scenario_id}. Choose clear, urban, wind or vehicle."
            ))
        })?;
    let mut request = preset.request;
    if let Some(controller) = controller {
        request.controller = controller.to_string_lossy().into_owned();
    }
    let data = run_scenario(request)?;
    let mut output: Box<dyn Write> = match output {
        Some(path) => Box::new(BufWriter::new(File::create(path)?)),
        None => Box::new(BufWriter::new(io::stdout().lock())),
    };
    serde_json::to_writer_pretty(&mut output, &data)?;
    writeln!(output)?;
    output.flush()?;
    Ok(())
}

fn invalid(message: impl Into<String>) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message.into())
}
