//! Command-line scenario planner. The HTTP services are the Python packages
//! `drone_traj.planner_service` and `drone_traj.bff`.

use std::{
    env,
    error::Error,
    fs::File,
    io::{self, BufWriter, Write},
    process::ExitCode,
};

use drone_app::{presets, run_scenario};

const USAGE: &str = "\
Usage:
  drone-app [--scenario clear|urban|wind] [--output FILE]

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
    let mut output = None;
    let mut args = env::args_os().skip(1);
    while let Some(flag) = args.next() {
        let slot = match flag.to_str() {
            Some("--help" | "-h") => {
                println!("{USAGE}");
                return Ok(());
            }
            Some("--scenario") => &mut scenario,
            Some("--output") => &mut output,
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

    let scenario_id = scenario
        .as_ref()
        .map_or_else(|| "urban".into(), |id| id.to_string_lossy());
    let preset = presets()
        .into_iter()
        .find(|preset| preset.id == scenario_id)
        .ok_or_else(|| {
            invalid(format!(
                "Unknown scenario {scenario_id}. Choose clear, urban or wind."
            ))
        })?;
    let data = run_scenario(preset.request)?;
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
